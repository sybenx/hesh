// Bookmarks (contract 0.9.13): a rider marks a moment (the map's Bookmark
// button, the Recording notification's Bookmark, a lock screen control). It
// is an event with only a time; where it was comes from the rider's track.
// Inside the Android or iPhone app the tap goes through the tracker's own event
// queue (CorduroyApp.bookmark), so it lands later when there is no signal; in a
// browser the page sends it itself and keeps trying.
import maplibregl from 'maplibre-gl';
import { sendJson, uuid, type Event } from './api';
import { featureAt, segmentAt } from './derive';
import { follow } from './map/follow';
import { map } from './map/map';
import { trackAt } from './replay';
import { keepTrying } from './retry';
import { changed, serverNow, state, toast, update, viewT } from './store';
import { PlainMarker } from './map/pin';

interface NativeBookmark { bookmark?(): string }

/** The shown day's bookmarks, oldest first; one rider's when `riderId` is given. */
export function bookmarksOf(riderId?: string | null): Event[] {
  const out: Event[] = [];
  for (const [id, list] of state.events) {
    if (riderId && id !== riderId) continue;
    for (const e of list) if ((e.type as string) === 'bookmark') out.push(e);
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Where a bookmark was: the rider's track at its time. */
export function bookmarkPos(e: Event): { lon: number; lat: number } | null {
  const tr = state.tracks.get(e.rider_id);
  const at = tr ? trackAt(tr, e.t) : null;
  return at ? { lon: at.lon, lat: at.lat } : null;
}

/** "Whiskey Jack", "Juniper Express": the run or lift at the time, else nothing. */
export function bookmarkPlace(e: Event): string | null {
  const g = segmentAt(e.rider_id, e.t, 30_000);
  if (g && (g.type === 'run' || g.type === 'lift') && g.name) return g.name;
  const pos = bookmarkPos(e);
  return pos && map ? featureAt(pos.lon, pos.lat)?.name ?? null : null;
}

function addLocal(ev: Event) {
  const list = state.events.get(ev.rider_id) ?? [];
  if (!list.some((x) => x.id === ev.id)) list.push(ev);
  list.sort((a, b) => a.t - b.t);
  state.events.set(ev.rider_id, list);
  justDropped = ev.id;
  changed();
  toast('Bookmarked', 2000);
}

/** The one just dropped: its pin falls in. */
let justDropped: string | null = null;

/** Bookmark this moment, on my dot. */
export function addBookmark(): boolean {
  const me = state.me?.rider.id;
  if (!me) return false;
  const native = (window as unknown as { CorduroyApp?: NativeBookmark }).CorduroyApp;
  if (native?.bookmark) {
    try {
      const out = native.bookmark();
      const got = out ? (JSON.parse(out) as { id?: string; t?: number }) : null;
      if (got?.id && typeof got.t === 'number') {
        addLocal({ id: got.id, rider_id: me, t: got.t, type: 'bookmark' as Event['type'] });
        return true;
      }
    } catch { /* fall back to sending it from the page */ }
  }
  const ev = { id: uuid(), t: Math.round(serverNow()), type: 'bookmark', ...(state.trip ? { resort_id: state.trip.resort.id } : {}) };
  addLocal({ id: ev.id, rider_id: me, t: ev.t, type: 'bookmark' as Event['type'] });
  void keepTrying(() => sendJson('POST', '/api/events', { events: [ev] }, { auth: true }), {
    label: 'bookmark',
    onGiveUp: () => toast("That bookmark didn't save. Try again."),
  });
  return true;
}

/** Replay from a bookmark: the map at that moment, following whoever made it. */
export function replayBookmark(e: Event) {
  update({ viewTime: e.t, playing: false, selected: null, panel: null, trail: null, highlights: null });
  follow([e.rider_id]);
}

// ---------------------------------------------------------------- pins on the map

interface Pin { marker: maplibregl.Marker; el: HTMLButtonElement; key: string }
const pins = new Map<string, Pin>();

/** Everyone's bookmarks as pins in their color; in replay, once the time passes them. */
export function drawBookmarks() {
  if (!map) return;
  const T = viewT();
  const keep = new Set<string>();
  for (const e of bookmarksOf()) {
    if (e.t > T + 1000) continue;
    const pos = bookmarkPos(e);
    const r = state.riders.get(e.rider_id);
    if (!pos || !r) continue;
    keep.add(e.id);
    let pin = pins.get(e.id);
    if (!pin) {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = `bpin${justDropped === e.id ? ' is-new' : ''}`;
      el.innerHTML = '<span><svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5h12v17l-6-4.2-6 4.2z"/></svg></span><i></i>';
      el.addEventListener('click', (ev) => { ev.stopPropagation(); replayBookmark(e); });
      // Raised by half a rider's dot (styles.css .rdot, 34 px), so a pin stands
      // just above the dot of whoever is still there instead of covering it.
      const marker = new PlainMarker({ element: el, anchor: 'bottom', offset: [0, -15] }).setLngLat([pos.lon, pos.lat]).addTo(map);
      marker.getElement().style.zIndex = '1';
      pin = { marker, el, key: '' };
      pins.set(e.id, pin);
    }
    const key = `${r.color}|${pos.lon.toFixed(6)},${pos.lat.toFixed(6)}|${r.name}`;
    if (pin.key !== key) {
      pin.key = key;
      pin.marker.setLngLat([pos.lon, pos.lat]);
      pin.el.style.setProperty('--c', r.color);
      const who = e.rider_id === state.me?.rider.id ? 'Your' : `${r.name}'s`;
      pin.el.setAttribute('aria-label', `${who} bookmark. Replay it`);
    }
  }
  for (const [id, pin] of pins) if (!keep.has(id)) { pin.marker.remove(); pins.delete(id); }
}
