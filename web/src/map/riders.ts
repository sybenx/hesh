// Rider dots: plain DOM markers, so avatars and labels stay crisp. Live they
// sit at the last ping; in replay, on the track. Riders close together on
// screen merge into one bubble whose tag shows each face's own speed;
// tapping it makes the map follow them.
import maplibregl from 'maplibre-gl';
import type { Rider } from '../api';
import { onFootAt, onFootWord, placeOf, shownSpeed, showingLive } from '../derive';
import { riderNow, type RiderNow } from '../replay';
import { avatarOf, state, update } from '../store';
import { fmt, initials, onColor } from '../ui/format';
import { follow } from './follow';
import { map } from './map';
import { PlainMarker } from './pin';

/** Dots closer than this on screen (px) merge into one bubble. */
const MERGE_PX = 30;
/** Faces drawn in a bubble; more show as "+2". */
const MAX_FACES = 4;
const FACE_STEP = 22;

interface Entry {
  marker: maplibregl.Marker;
  /** our inner element; the outer one belongs to MapLibre */
  el: HTMLDivElement;
  key: string;
  /** The tag's width on screen, measured once per key. */
  tagW?: number;
  tagKey?: string;
}
const dots = new Map<string, Entry>();
const groups = new Map<string, Entry>();

/** Where a rider is drawn right now, for camera moves. */
export function riderPosition(id: string): { lon: number; lat: number } | null {
  return riderNow(id).pos;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

function faceHtml(r: Rider): string {
  const src = avatarOf(r);
  return src
    ? `<img src="${esc(src)}" alt="" draggable="false">`
    : `<span style="color:${onColor(r.color)}">${esc(initials(r))}</span>`;
}

const isMe = (id: string) => state.me?.rider.id === id;
// On a TV the room is watching, so everyone goes by name.
const nameOf = (r: Rider) => (isMe(r.id) && !state.tv ? 'You' : r.name);

// The run under a dot, kept per rider while the dot stays put (map queries are not free).
const placeCache = new Map<string, { k: string; v: string }>();
function placeName(id: string, now: RiderNow): string {
  if (!now.pos) return '';
  const k = `${now.pos.lon.toFixed(4)},${now.pos.lat.toFixed(4)},${state.segments.get(id)?.length ?? 0},${Math.round(map.getZoom())}`;
  const c = placeCache.get(id);
  if (c && c.k === k) return c.v;
  const p = placeOf(id, now);
  const foot = showingLive() ? null : onFootWord(onFootAt(id, now.t ?? 0));
  // After the name: "Jun on Sunday Stroll" (a bare run name read like a nickname).
  const v = foot ?? (p ? `on ${p.name}` : '');
  placeCache.set(id, { k, v });
  return v;
}

/** The word under a single dot: speed while moving, else where they are, battery when low, or how long since a stale one was seen. */
function subOf(id: string, now: RiderNow, spd: number | null, live: boolean): { text: string; low: boolean } {
  const ls = now.ls;
  if (now.look === 'stale') return { text: live && ls ? fmt.agoShort(ls.t) : now.t ? `at ${fmt.clock(now.t)}` : '', low: false };
  const lowAt = state.tunables?.battery_low_pct ?? 20;
  if (live && ls?.batt != null && ls.batt <= lowAt && !(isMe(id) && state.tracker?.charging)) return { text: `${ls.batt}%`, low: true };
  if (now.look === 'away') return { text: 'Off the slopes', low: false };
  if (spd != null) return { text: fmt.speed(spd), low: false };
  return { text: placeName(id, now), low: false };
}

function buildDot(r: Rider): { outer: HTMLDivElement; el: HTMLDivElement } {
  const outer = document.createElement('div');
  const el = document.createElement('div');
  outer.appendChild(el);
  el.className = 'rdot';
  el.innerHTML = `<div class="rdot-pulse"></div><div class="rdot-av"></div><div class="rdot-badge"></div><div class="rdot-label"><b></b><i></i></div>`;
  el.addEventListener('click', (e) => {
    e.stopPropagation();
    update({ selected: state.selected === r.id ? null : r.id, panel: state.panel === 'trail' || state.panel === 'chat' ? null : state.panel, trail: null });
  });
  return { outer, el };
}

/** `spd`: the speed its label shows (shownSpeed), null for none. */
interface Item { id: string; r: Rider; now: RiderNow; spd: number | null; x: number; y: number; rank: number }

export function drawRiders() {
  if (!map) return;
  const live = showingLive();
  const items: Item[] = [];
  for (const [id, r] of state.riders) {
    const now = riderNow(id);
    if (!now.pos) continue;
    const p = map.project([now.pos.lon, now.pos.lat]);
    const spd = shownSpeed(id, now);
    const rank = (state.selected === id ? 100 : 0) + (spd != null ? 10 : 0) + (now.look === 'riding' ? 5 : now.look === 'stale' ? 0 : 2);
    items.push({ id, r, now, spd, x: p.x, y: p.y, rank });
  }
  // Merge dots that sit on top of each other. Stale riders and the open
  // rider card's rider stay on their own.
  items.sort((a, b) => b.rank - a.rank);
  const clusters: Item[][] = [];
  for (const it of items) {
    const solo = it.now.look === 'stale' || it.id === state.selected;
    const c = solo ? undefined : clusters.find((g) => {
      const h = g[0];
      return h.now.look !== 'stale' && h.id !== state.selected && Math.hypot(h.x - it.x, h.y - it.y) < MERGE_PX;
    });
    if (c) c.push(it);
    else clusters.push([it]);
  }

  const seenDots = new Set<string>();
  const seenGroups = new Set<string>();
  const placed: Placed[] = [];
  for (const c of clusters) {
    if (c.length === 1) {
      drawDot(c[0], live); seenDots.add(c[0].id);
      placed.push({ e: dots.get(c[0].id)!, x: c[0].x, y: c[0].y, w: 34, keep: c[0].id === state.selected, group: false });
    } else {
      const k = drawGroup(c, live); seenGroups.add(k);
      let x = 0, y = 0;
      for (const m of c) { x += m.x; y += m.y; }
      const faces = Math.min(c.length, MAX_FACES) + (c.length > MAX_FACES ? 1 : 0);
      placed.push({ e: groups.get(k)!, x: x / c.length, y: y / c.length, w: 34 + FACE_STEP * (faces - 1), keep: false, group: true });
    }
  }
  placeTags(placed);
  for (const [id, e] of dots) if (!seenDots.has(id)) { e.marker.remove(); dots.delete(id); }
  for (const [k, e] of groups) if (!seenGroups.has(k)) { e.marker.remove(); groups.delete(k); }
  for (const k of groupOrder.keys()) if (!seenGroups.has(k)) groupOrder.delete(k);
}

interface Placed { e: Entry; x: number; y: number; w: number; keep: boolean; group: boolean }
type Box = [number, number, number, number];
const hits = (a: Box, b: Box) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
/** A tag's height on screen, and the gap between it and its dot. */
const TAG_H = 20;
const TAG_GAP = 4;

/**
 * Name tags never sit on top of each other or on another face. In order of
 * importance (the open card's rider, then whoever is moving), each tag goes
 * under its dot, else over it, else it waits (the face still shows); the open
 * card's rider always keeps theirs.
 */
function placeTags(list: Placed[]) {
  const taken: Box[] = list.map((p) => [p.x - p.w / 2, p.y - 17, p.x + p.w / 2, p.y + 17]);
  list.forEach((p, i) => {
    const tag = p.e.el.querySelector('.rdot-label') as HTMLElement | null;
    if (!tag) return;
    if (p.e.tagKey !== p.e.key) { p.e.tagW = tag.offsetWidth; p.e.tagKey = p.e.key; }
    const w = p.e.tagW ?? 80;
    const others = taken.filter((_, j) => j !== i);
    const below: Box = [p.x - w / 2, p.y + 17 + TAG_GAP, p.x + w / 2, p.y + 17 + TAG_GAP + TAG_H];
    const above: Box = [p.x - w / 2, p.y - 17 - TAG_GAP - TAG_H, p.x + w / 2, p.y - 17 - TAG_GAP];
    let at: 'below' | 'above' | 'off' = 'below';
    if (!p.keep && others.some((b) => hits(below, b))) at = others.some((b) => hits(above, b)) ? 'off' : 'above';
    p.e.el.classList.toggle('tag-up', at === 'above');
    p.e.el.classList.toggle('tag-off', at === 'off');
    if (at !== 'off') taken.push(at === 'below' ? below : above);
  });
}

function drawDot(it: Item, live: boolean) {
  const { id, r, now } = it;
  let e = dots.get(id);
  if (!e) {
    const { outer, el } = buildDot(r);
    const marker = new PlainMarker({ element: outer, anchor: 'center' }).setLngLat([now.pos!.lon, now.pos!.lat]).addTo(map);
    e = { marker, el, key: '' };
    dots.set(id, e);
  }
  e.marker.setLngLat([now.pos!.lon, now.pos!.lat]);
  const look = now.look;
  const sub = subOf(id, now, it.spd, live);
  const selected = state.selected === id;
  const dim = !!state.selected && !selected;
  const key = [nameOf(r), r.color, avatarOf(r), look, sub.text, sub.low, selected, dim].join('|');
  if (key === e.key) return;
  e.key = key;
  const el = e.el;
  el.className = `rdot is-${look}${selected ? ' is-selected' : ''}${dim ? ' is-dim' : ''}${sub.low ? ' is-low' : ''}`;
  el.style.setProperty('--c', r.color);
  e.marker.getElement().style.zIndex = selected ? '20' : look === 'riding' ? '10' : look === 'stale' ? '1' : '5';
  el.setAttribute('role', 'button');
  el.setAttribute('aria-label', r.name);
  const av = el.querySelector('.rdot-av') as HTMLDivElement;
  const avKey = `${avatarOf(r)}|${r.name}|${r.color}`;
  if (av.dataset.k !== avKey) { av.innerHTML = faceHtml(r); av.dataset.k = avKey; }
  (el.querySelector('.rdot-label b') as HTMLElement).textContent = nameOf(r);
  const i = el.querySelector('.rdot-label i') as HTMLElement;
  i.textContent = sub.text;
  i.style.display = sub.text ? '' : 'none';
}

/**
 * Each drawn bubble's order of riders, by who is in it. A bubble keeps its
 * order while the same riders are in it, so faces and speeds never swap
 * places when two of them ride at about the same speed. A new bubble starts
 * fastest first; one that grew or shrank keeps the order of the bubble most
 * of them came from, with newcomers at the end. Only bubbles on the map are
 * kept (drawRiders drops the rest).
 */
const groupOrder = new Map<string, string[]>();

const bySpeed = (a: Item, b: Item) => (b.spd ?? -1) - (a.spd ?? -1) || a.r.name.localeCompare(b.r.name);

function orderOf(k: string, c: Item[]): string[] {
  const had = groupOrder.get(k);
  if (had) return had;
  const inC = (id: string) => c.some((m) => m.id === id);
  let from: string[] | undefined, most = 0;
  for (const o of groupOrder.values()) {
    let n = 0;
    for (const id of o) if (inC(id)) n++;
    if (n > most) { most = n; from = o; }
  }
  const fresh = [...c].sort(bySpeed).map((m) => m.id);
  const order = from ? [...from.filter(inC), ...fresh.filter((id) => !from!.includes(id))] : fresh;
  groupOrder.set(k, order);
  return order;
}

function drawGroup(c: Item[], live: boolean): string {
  const k = c.map((m) => m.id).sort().join(',');
  // In the bubble's own steady order; the speeds in the tag follow it.
  const members = orderOf(k, c).map((id) => c.find((m) => m.id === id)!);
  let lon = 0, lat = 0;
  for (const m of members) { lon += m.now.pos!.lon; lat += m.now.pos!.lat; }
  lon /= members.length; lat /= members.length;
  let e = groups.get(k);
  if (!e) {
    const outer = document.createElement('div');
    const el = document.createElement('div');
    outer.appendChild(el);
    el.className = 'rgroup';
    el.setAttribute('role', 'button');
    el.addEventListener('click', (ev) => {
      ev.stopPropagation();
      follow(k.split(','));
    });
    const marker = new PlainMarker({ element: outer, anchor: 'center' }).setLngLat([lon, lat]).addTo(map);
    e = { marker, el, key: '' };
    groups.set(k, e);
  }
  e.marker.setLngLat([lon, lat]);
  const shown = members.slice(0, MAX_FACES);
  const more = members.length - shown.length;
  const speeds = members.filter((m) => m.spd != null);
  const riding = members.some((m) => m.now.look === 'riding');
  const key = [live, riding, !!state.tv, ...members.map((m) => `${m.r.color}|${avatarOf(m.r)}|${m.r.name}|${m.spd != null ? fmt.speedParts(m.spd).n : ''}`)].join(';');
  e.marker.getElement().style.zIndex = '12';
  if (key === e.key) return k;
  e.key = key;
  const el = e.el;
  const faces = shown.length + (more > 0 ? 1 : 0);
  el.className = `rgroup${riding ? ' is-riding' : ''}`;
  el.style.width = `${34 + FACE_STEP * (faces - 1)}px`;
  el.setAttribute('aria-label', `Follow ${listNames(members.map((m) => nameOf(m.r)))}`);
  const face = (m: Item, n: number) => `<span class="rgroup-face" style="left:${n * FACE_STEP}px;z-index:${faces - n};background:${m.r.color}">${faceHtml(m.r)}</span>`;
  // One of them moving: their name and speed, then the others ("Theo 20 mph · Jun"). More: a color dot and speed each.
  const still = members.filter((m) => m !== speeds[0]).map((m) => nameOf(m.r));
  const tag = speeds.length === 1
    ? `<b>${esc(nameOf(speeds[0].r))}</b><i>${esc(fmt.speed(speeds[0].spd))}</i><b>· ${esc(still.length > 2 ? `${still[0]} +${still.length - 1}` : listNames(still))}</b>`
    : speeds.length
    ? `<span class="rgroup-speeds">${speeds.map((m) => `<span><i style="background:${m.r.color}"></i><b>${fmt.speedParts(m.spd).n}</b></span>`).join('')}</span><i class="u">${fmt.speedParts(0).unit}</i>`
    : `<span class="rgroup-names">${esc(listNames(members.map((m) => nameOf(m.r))))}</span>`;
  el.innerHTML = `<div class="rgroup-pulse"></div><div class="rgroup-bg"></div>${shown.map(face).join('')}${more > 0 ? `<span class="rgroup-face more" style="left:${shown.length * FACE_STEP}px;z-index:0">+${more}</span>` : ''}<div class="rdot-label rgroup-tag">${tag}</div>`;
  return k;
}

/** "Maya and Sam", "Maya, Sam and Rae" */
export function listNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** Merging depends on the zoom: redraw after the camera settles. */
export function watchCamera() {
  let raf = 0;
  const again = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; drawRiders(); }); };
  map.on('zoomend', again);
  map.on('rotateend', again);
  map.on('pitchend', again);
}
