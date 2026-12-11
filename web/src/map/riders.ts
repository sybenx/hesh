// Rider dots: plain DOM markers, so avatars and labels stay crisp. Live they
// sit at the last ping; in replay, on the track. Riders close together on
// screen merge into one bubble whose tag shows each face's own speed;
// tapping it makes the map follow them.
import maplibregl from 'maplibre-gl';
import type { Rider } from '../api';
import { onFootAt, onFootWord, placeOf, shownSpeed, showingLive } from '../derive';
import { spotWord } from '../spots';
import { isOld, riderNow, type RiderNow } from '../replay';
import { avatarOf, state, update, viewT } from '../store';
import { fmt, initials, onColor } from '../ui/format';
import { follow } from './follow';
import { onCable } from './cables';
import { raisedOffset, riderHeights, type RiderHeight } from './heights';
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
  /** In 3D, drawn up off the ground: inside a building, or on a lift's cable. */
  up?: Up | null;
  /** Moved aside on screen (px) so it doesn't sit on another dot whose height shows. */
  nudge?: [number, number];
  /** A line down to the ground while raised (in a building; a cable has its own towers). */
  stem?: boolean;
}
/**
 * How high a dot is drawn in 3D: `m` meters above the ground under `base`
 * (inside a building, map/heights.ts), or at elevation `z` (on a lift's
 * cable, map/cables.ts).
 */
type Up = { m: number; base: [number, number] } | { z: number };

/** Where a dot raised by `up` sits on screen, relative to its spot on the ground. */
function upOffset(lngLat: [number, number], up: Up): [number, number] | null {
  if ('z' in up) return raisedOffset(lngLat, up.z);
  const ground = map.queryTerrainElevation(up.base);
  return ground == null ? null : raisedOffset(lngLat, ground + up.m);
}

/** The lift (osm_id) a rider is riding at the shown time, if any. */
function liftRidden(id: string, now: RiderNow, live: boolean): string | null {
  if (now.look !== 'riding') return null;
  if (live) {
    const a = now.ls?.activity;
    return a?.type === 'lift' ? a.osm_id : null;
  }
  const t = viewT();
  for (const g of state.segments.get(id) ?? []) if (g.type === 'lift' && g.start <= t && t < g.end) return g.osm_id ?? null;
  return null;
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

/**
 * The word under a single dot: how much higher or lower than you inside a
 * building, else speed while moving, else where they are, battery when low,
 * or how long ago they were there, once the position is old.
 */
function subOf(id: string, now: RiderNow, spd: number | null, live: boolean, height: string | null): { text: string; low: boolean } {
  // The TV puts names on the dots and nothing else: no speeds side by side, no "2 h ago".
  if (state.tv) return { text: '', low: false };
  const ls = now.ls;
  if (live && (now.look === 'stale' || isOld(now))) return { text: now.t ? fmt.agoShort(now.t) : '', low: false };
  if (live && ls?.spot && spd == null) return { text: spotWord(ls.spot).replace(/^./, (c) => c.toLowerCase()), low: false };
  if (now.look === 'stale') return { text: now.t ? `at ${fmt.clock(now.t)}` : '', low: false };
  if (height && live) return { text: height, low: false };
  const lowAt = state.tunables?.battery_low_pct ?? 20;
  if (live && ls?.batt != null && ls.batt <= lowAt && !(isMe(id) && state.tracker?.charging)) return { text: `${ls.batt}%`, low: true };
  // On the road the map itself says where.
  if (now.look === 'away') return { text: ls?.place ? '' : 'Off the slopes', low: false };
  if (spd != null) return { text: fmt.speed(spd), low: false };
  return { text: placeName(id, now), low: false };
}

function buildDot(r: Rider): { outer: HTMLDivElement; el: HTMLDivElement } {
  const outer = document.createElement('div');
  const el = document.createElement('div');
  outer.appendChild(el);
  el.className = 'rdot';
  el.innerHTML = `<div class="rdot-stem"></div><div class="rdot-pulse"></div><div class="rdot-av"></div><div class="rdot-badge"></div><div class="rdot-label"><b></b><i></i></div>`;
  el.addEventListener('click', (e) => {
    e.stopPropagation();
    update({ selected: state.selected === r.id ? null : r.id, panel: state.panel === 'trail' || state.panel === 'chat' ? null : state.panel, trail: null });
  });
  return { outer, el };
}

/**
 * `spd`: the speed its label shows (shownSpeed), null for none. `h`: how high,
 * inside a building; `off`, how far up that is on screen; `nudge`, moved aside.
 */
interface Item {
  id: string; r: Rider; now: RiderNow; spd: number | null; x: number; y: number; rank: number; h: RiderHeight | undefined;
  /** Where the dot stands: on the lift line while on a cable, else where they are. */
  ll: [number, number];
  up: Up | null; off: [number, number] | null; nudge: [number, number];
  /** On a lift's cable (3D). */
  cable: boolean;
}

export function drawRiders() {
  if (!map) return;
  const live = showingLive();
  const here: Array<{ id: string; r: Rider; now: RiderNow }> = [];
  // The TV's show: only the people the beat is about.
  const only = state.reel?.dots ?? null;
  for (const [id, r] of state.riders) {
    if (only && !only.includes(id)) continue;
    const now = riderNow(id);
    if (now.pos) here.push({ id, r, now });
  }
  // Inside a building: how much higher or lower than you, and in 3D how high to draw them.
  const heights = live ? riderHeights(here) : new Map<string, RiderHeight>();
  const items: Item[] = [];
  for (const { id, r, now } of here) {
    const h = heights.get(id);
    // Riding a chair or gondola in 3D: up on its cable, not on the slope under it.
    const c = h?.lift ? null : onCable(liftRidden(id, now, live), now.pos!.lon, now.pos!.lat);
    const ll: [number, number] = c ? c.lngLat : [now.pos!.lon, now.pos!.lat];
    const up: Up | null = c ? { z: c.z } : h?.lift ?? null;
    const off = up ? upOffset(ll, up) : null;
    const p = map.project(ll);
    const spd = state.tv ? null : shownSpeed(id, now);
    const rank = (state.selected === id ? 100 : 0) + (h?.words ? 20 : 0) + (spd != null ? 10 : 0) + (now.look === 'riding' ? 5 : now.look === 'stale' ? 0 : 2);
    items.push({ id, r, now, spd, x: p.x + (off?.[0] ?? 0), y: p.y + (off?.[1] ?? 0), rank, h, ll, up: off ? up : null, off, nudge: [0, 0], cable: !!c && !!off });
  }
  spreadHeights(items);
  // Merge dots that sit on top of each other. Stale riders, the open rider
  // card's rider, and anyone whose height inside a building shows stay on
  // their own.
  items.sort((a, b) => b.rank - a.rank);
  const clusters: Item[][] = [];
  for (const it of items) {
    // People in a building stay apart; people on a cable merge only with others on it (sharing a chair).
    const raised = !!it.off && !it.cable;
    const solo = it.now.look === 'stale' || it.id === state.selected || !!it.h?.words || raised;
    const c = solo ? undefined : clusters.find((g) => {
      const h = g[0];
      return h.now.look !== 'stale' && h.id !== state.selected && !h.h?.words && !(h.off && !h.cable) && h.cable === it.cable && (!live || isOld(h.now) === isOld(it.now)) && Math.hypot(h.x - it.x, h.y - it.y) < MERGE_PX;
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
      // A tag saying how high someone is in a building may also go beside its dot (dots crowd indoors).
      placed.push({ e: dots.get(c[0].id)!, x: c[0].x, y: c[0].y, w: 34, keep: c[0].id === state.selected, group: false, side: !!c[0].h?.words });
    } else {
      const k = drawGroup(c, live); seenGroups.add(k);
      let x = 0, y = 0;
      for (const m of c) { x += m.x; y += m.y; }
      const faces = Math.min(c.length, MAX_FACES) + (c.length > MAX_FACES ? 1 : 0);
      placed.push({ e: groups.get(k)!, x: x / c.length, y: y / c.length, w: 34 + FACE_STEP * (faces - 1), keep: false, group: true, side: false });
    }
  }
  placeTags(placed);
  for (const [id, e] of dots) if (!seenDots.has(id)) { e.marker.remove(); dots.delete(id); }
  for (const [k, e] of groups) if (!seenGroups.has(k)) { e.marker.remove(); groups.delete(k); }
  for (const k of groupOrder.keys()) if (!seenGroups.has(k)) groupOrder.delete(k);
}

interface Placed { e: Entry; x: number; y: number; w: number; keep: boolean; group: boolean; side: boolean }
type Box = [number, number, number, number];
const hits = (a: Box, b: Box) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
/** A tag's height on screen, and the gap between it and its dot. */
const TAG_H = 20;
const TAG_GAP = 4;

/**
 * Name tags never sit on top of each other or on another face. In order of
 * importance (the open card's rider, then whoever is moving), each tag goes
 * under its dot, else over it, else (a height in a building) beside it, else
 * it waits (the face still shows); the open card's rider always keeps theirs.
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
    const right: Box = [p.x + 17 + TAG_GAP, p.y - TAG_H / 2, p.x + 17 + TAG_GAP + w, p.y + TAG_H / 2];
    const left: Box = [p.x - 17 - TAG_GAP - w, p.y - TAG_H / 2, p.x - 17 - TAG_GAP, p.y + TAG_H / 2];
    const spots: Array<['below' | 'above' | 'right' | 'left', Box]> = [['below', below], ['above', above]];
    if (p.side) spots.push(['right', right], ['left', left]);
    const free = p.keep ? spots[0] : spots.find(([, box]) => !others.some((b) => hits(box, b)));
    const at = free?.[0] ?? 'off';
    p.e.el.classList.toggle('tag-up', at === 'above');
    p.e.el.classList.toggle('tag-right', at === 'right');
    p.e.el.classList.toggle('tag-left', at === 'left');
    p.e.el.classList.toggle('tag-off', at === 'off');
    if (free) taken.push(free[1]);
  });
}

function drawDot(it: Item, live: boolean) {
  const { id, r, now } = it;
  let e = dots.get(id);
  if (!e) {
    const { outer, el } = buildDot(r);
    const marker = new PlainMarker({ element: outer, anchor: 'center' }).setLngLat(it.ll).addTo(map);
    e = { marker, el, key: '' };
    dots.set(id, e);
  }
  e.marker.setLngLat(it.ll);
  // In 3D, up in a building or on a cable (kept up to date as the map moves, watchCamera).
  e.up = it.up;
  e.nudge = it.nudge;
  e.stem = !it.cable;
  placeLifted(e, it.off);
  const look = now.look;
  const sub = subOf(id, now, it.spd, live, it.h?.words ?? null);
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
  for (const m of members) { lon += m.ll[0]; lat += m.ll[1]; }
  lon /= members.length; lat /= members.length;
  // Sharing a chair: the bubble rides the cable too, at their average height.
  let z = 0;
  for (const m of members) z += m.up && 'z' in m.up ? m.up.z : 0;
  const up: Up | null = members.every((m) => m.cable) ? { z: z / members.length } : null;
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
  e.up = up;
  e.stem = false;
  placeLifted(e, up ? upOffset([lon, lat], up) : null);
  const shown = members.slice(0, MAX_FACES);
  const more = members.length - shown.length;
  const speeds = members.filter((m) => m.spd != null);
  const riding = members.some((m) => m.now.look === 'riding');
  // Together in an old spot (lunch indoors): how long ago the oldest of them was there.
  const ago = live && !state.tv && members.every((m) => isOld(m.now)) ? fmt.agoShort(Math.min(...members.map((m) => m.now.t!))) : '';
  // All at one of the group's places: which. "Near" when that is all that's sure of one of them.
  const spot = (members.find((m) => m.now.ls?.spot?.near) ?? members[0]).now.ls?.spot;
  const at = live && !state.tv && !ago && spot && members.every((m) => m.now.ls?.spot?.id === spot.id) ? spotWord(spot).replace(/^./, (x) => x.toLowerCase()) : '';
  const key = [live, riding, !!state.tv, ago, at, ...members.map((m) => `${m.r.color}|${avatarOf(m.r)}|${m.r.name}|${m.spd != null ? fmt.speedParts(m.spd).n : ''}`)].join(';');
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
    : `<span class="rgroup-names">${esc(listNames(members.map((m) => nameOf(m.r))))}</span>${ago || at ? `<i>${esc(ago || at)}</i>` : ''}`;
  el.innerHTML = `<div class="rgroup-pulse"></div><div class="rgroup-bg"></div>${shown.map(face).join('')}${more > 0 ? `<span class="rgroup-face more" style="left:${shown.length * FACE_STEP}px;z-index:0">+${more}</span>` : ''}<div class="rdot-label rgroup-tag">${tag}</div>`;
  return k;
}

/** "Maya and Sam", "Maya, Sam and Rae" */
export function listNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** Least distance (px) between two dots whose height shows, so neither hides the other. */
const SPREAD_PX = 36;

/**
 * Dots whose height shows (inside a building) never merge, so two of them can
 * land on the same spot (phones indoors are 10 to 20 m off). Those, and any
 * dot on top of one, are moved apart on screen just enough to see both.
 */
function spreadHeights(items: Item[]) {
  const shown = (it: Item) => !!it.h?.words || (!!it.off && !it.cable);
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i], b = items[j];
      if (!shown(a) && !shown(b)) continue;
      let dx = b.x - a.x, dy = b.y - a.y;
      const d = Math.hypot(dx, dy);
      if (d >= SPREAD_PX) continue;
      if (d < 0.5) { dx = 1; dy = 0; } else { dx /= d; dy /= d; }
      const push = (SPREAD_PX - d) / 2;
      a.x -= dx * push; a.y -= dy * push; a.nudge = [a.nudge[0] - dx * push, a.nudge[1] - dy * push];
      b.x += dx * push; b.y += dy * push; b.nudge = [b.nudge[0] + dx * push, b.nudge[1] + dy * push];
    }
  }
}

/** A dot's place on screen: up at its height in a building or on a cable, plus any nudge, with a line down to where it stands in a building. */
function placeLifted(e: Entry, off: [number, number] | null) {
  const n = e.nudge ?? [0, 0];
  const x = (off?.[0] ?? 0) + n[0], y = (off?.[1] ?? 0) + n[1];
  const was = e.marker.getOffset();
  if (Math.abs(was.x - x) > 0.25 || Math.abs(was.y - y) > 0.25) e.marker.setOffset([x, y]);
  // The line from the dot down to the ground under them, only while up in a building.
  const stem = e.el.querySelector('.rdot-stem') as HTMLElement | null;
  if (!stem) return;
  const len = Math.hypot(x, y);
  if (!off || len < 6 || e.stem === false) { if (stem.style.display !== 'none') stem.style.display = 'none'; return; }
  stem.style.display = 'block';
  stem.style.height = `${len.toFixed(1)}px`;
  stem.style.transform = `rotate(${Math.atan2(x, -y).toFixed(4)}rad)`;
}

/** Merging depends on the zoom: redraw after the camera settles. */
export function watchCamera() {
  let raf = 0;
  const again = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; drawRiders(); }); };
  map.on('zoomend', again);
  map.on('rotateend', again);
  map.on('pitchend', again);
  // The 3D ground and buildings come and go with the tilt: heights too.
  map.on('terrain', again);
  // Dots up in a building or on a cable: how far up on screen changes with every move.
  map.on('move', () => {
    for (const e of [...dots.values(), ...groups.values()]) {
      if (!e.up) continue;
      const ll = e.marker.getLngLat();
      const off = upOffset([ll.lng, ll.lat], e.up);
      if (off) placeLifted(e, off);
    }
  });
}
