// The group's own named places (contract 0.9.25): the condo, the clubhouse.
// A pin with its name on the map; riders there say "At the condo". Hold a
// finger on the map to add one (or Add a place in the map menu); tap a pin to
// change it. Only the group has them, and a TV never shows them.
import type maplibregl from 'maplibre-gl';
import { api, uuid, type Spot } from './api';
import { showingLive } from './derive';
import { map } from './map/map';
import { PlainMarker } from './map/pin';
import { changed, state, toast, update } from './store';

/** Places people call "the": "At the condo", not "At Condo". Anything else is said as it was typed. */
const PLAIN = /^(condo|clubhouse|club house|house|cabin|hotel|motel|lodge|chalet|apartment|airbnb|hut|yurt|car|truck|van|parking|parking lot|garage|lot|office|ski school|rental shop|ski shop|shop|bar|restaurant|cafe|coffee shop|gym|pool|hot tub|bus stop|airport|hospital|clinic|base|base lodge|gondola)$/i;

/** "the condo", "Grandma's", "home". */
export function spotName(name: string): string {
  if (/^home$/i.test(name)) return 'home';
  return PLAIN.test(name) ? `the ${name.toLowerCase()}` : name;
}

/** "At the condo", "Near the condo". */
export function spotWord(at: { name: string; near?: boolean }): string {
  return `${at.near ? 'Near' : 'At'} ${spotName(at.name)}`;
}

/** Adding (no name yet) or changing a place: its card is open and its pin can be moved. */
export function openSpot(s: Spot | { lat: number; lon: number }) {
  if (!state.me) return;
  update({ spotEdit: 'id' in s ? { ...s, isNew: false } : { id: uuid(), name: '', ...s, isNew: true }, panel: 'spot', selected: null, trail: null });
  requestAnimationFrame(keepPinInSight);
}

/** The card, and the keyboard under it, cover the lower half: the pin stays in sight above them. */
export function keepPinInSight() {
  const s = state.spotEdit;
  if (!s) return;
  const limit = (document.querySelector('.spot-card')?.getBoundingClientRect().top ?? Infinity) - 40;
  const p = map.project([s.lon, s.lat]);
  if (p.y > limit) map.panBy([0, p.y - limit + 60], { duration: 250 });
}

export function moveSpot(lon: number, lat: number) {
  if (state.spotEdit) update({ spotEdit: { ...state.spotEdit, lon, lat } });
}

export function setSpots(list: Spot[]) {
  state.spots = list;
  changed();
}

export async function saveSpot(name: string): Promise<void> {
  const e = state.spotEdit;
  if (!e) return;
  const s = await api.putSpot({ id: e.id, name, lat: +e.lat.toFixed(6), lon: +e.lon.toFixed(6) });
  state.spots = [...state.spots.filter((x) => x.id !== s.id), s];
  update({ panel: null, spotEdit: null });
}

export async function deleteSpot(): Promise<void> {
  const e = state.spotEdit;
  if (!e) return;
  await api.removeSpot(e.id);
  state.spots = state.spots.filter((x) => x.id !== e.id);
  update({ panel: null, spotEdit: null });
  toast(`${e.name} deleted`);
}

// ---------------------------------------------------------------- pins

interface Pin { marker: maplibregl.Marker; el: HTMLButtonElement; key: string }
const pins = new Map<string, Pin>();

export function drawSpots() {
  if (!map) return;
  const edit = state.panel === 'spot' ? state.spotEdit : null;
  // Placing a pin: people, photos and other pins let the tap through to the map.
  map.getContainer().classList.toggle('is-placing', !!edit);
  const list: Spot[] = state.tv ? [] : edit ? [...state.spots.filter((s) => s.id !== edit.id), edit] : state.spots;
  const keep = new Set<string>();
  for (const s of list) {
    keep.add(s.id);
    let pin = pins.get(s.id);
    if (!pin) {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'spin';
      el.innerHTML = '<b></b><i></i>';
      el.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const now = state.spots.find((x) => x.id === s.id);
        if (now && state.spotEdit?.id !== s.id) openSpot(now);
      });
      const marker = new PlainMarker({ element: el, anchor: 'bottom' }).setLngLat([s.lon, s.lat]).addTo(map);
      marker.on('dragend', () => { const at = marker.getLngLat(); moveSpot(at.lng, at.lat); });
      pin = { marker, el, key: '' };
      pins.set(s.id, pin);
    }
    const on = edit?.id === s.id;
    // Someone there: the name stands above their faces instead of under them.
    const up = !on && showingLive() && [...state.lastSeen.values()].some((ls) => ls.spot?.id === s.id);
    const key = `${s.name}|${s.lon}|${s.lat}|${on}|${up}`;
    if (pin.key === key) continue;
    pin.key = key;
    pin.marker.setLngLat([s.lon, s.lat]);
    pin.marker.setOffset([0, up ? -19 : 0]);
    pin.marker.setDraggable(on);
    pin.el.classList.toggle('is-edit', on);
    pin.marker.getElement().style.zIndex = on ? '30' : '0';
    (pin.el.querySelector('b') as HTMLElement).textContent = s.name || 'New place';
    pin.el.setAttribute('aria-label', s.name || 'New place');
  }
  for (const [id, pin] of pins) if (!keep.has(id)) { pin.marker.remove(); pins.delete(id); }
}

// ---------------------------------------------------------------- holding a finger on the map

const HOLD_MS = 550;
const HOLD_MOVE_PX = 4;
/** A busy phone hears about the finger moving late: the hold counts only once it has caught up. */
const HOLD_SURE_MS = 80;
/** A held finger that then moves this far was dragging the map all along. */
const UNHOLD_PX = 16;

/** Hold a finger on the map (or right-click) to add a place there. */
export function installHold(): () => void {
  const el = map.getCanvasContainer();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let from: [number, number] | null = null;
  /** Where the finger that opened the card is, while it is still down. */
  let held: [number, number] | null = null;
  const stop = () => { clearTimeout(timer); timer = undefined; from = null; };
  const add = (x: number, y: number) => {
    if (!state.me || state.tv || state.panel === 'spot') return false;
    const box = el.getBoundingClientRect();
    const at = map.unproject([x - box.left, y - box.top]);
    openSpot({ lat: at.lat, lon: at.lng });
    return true;
  };
  /** Held for long enough, checked twice: a finger that moved while the phone was frozen is heard in between. */
  const due = (ms: number, sure: boolean) => {
    timer = setTimeout(() => requestAnimationFrame(() => {
      if (!from) return;
      if (!sure) { due(HOLD_SURE_MS, true); return; }
      const f = from;
      stop();
      if (!add(f[0], f[1])) return;
      held = f;
      navigator.vibrate?.(15);
    }), ms);
  };
  const start = (e: TouchEvent) => {
    stop();
    held = null;
    if (e.touches.length !== 1 || e.target !== map.getCanvas()) return;
    from = [e.touches[0].clientX, e.touches[0].clientY];
    due(HOLD_MS, false);
  };
  const move = (e: TouchEvent) => {
    // Still going: a drag that began slowly, not a hold. The card goes again.
    if (held && (e.touches.length !== 1 || Math.hypot(e.touches[0].clientX - held[0], e.touches[0].clientY - held[1]) > UNHOLD_PX)) {
      held = null;
      if (state.spotEdit?.isNew) update({ panel: null, spotEdit: null });
    }
    if (from && (e.touches.length !== 1 || Math.hypot(e.touches[0].clientX - from[0], e.touches[0].clientY - from[1]) > HOLD_MOVE_PX)) stop();
  };
  const end = (e: TouchEvent) => {
    stop();
    if (!held) return;
    held = null;
    // No tap follows: it would move the new pin, and take the keyboard away.
    e.preventDefault();
    document.querySelector<HTMLInputElement>('.spot-card input')?.focus();
  };
  // A right click with a mouse. (Android sends this for a held finger as well; the timer has that.)
  const menu = (e: MouseEvent) => {
    if (e.target !== map.getCanvas() || (e as PointerEvent).pointerType === 'touch' || from) return;
    add(e.clientX, e.clientY);
  };
  el.addEventListener('touchstart', start, { passive: true });
  el.addEventListener('touchmove', move, { passive: true });
  el.addEventListener('touchend', end, { passive: false });
  el.addEventListener('touchcancel', stop);
  el.addEventListener('contextmenu', menu);
  return () => {
    stop();
    el.removeEventListener('touchstart', start);
    el.removeEventListener('touchmove', move);
    el.removeEventListener('touchend', end);
    el.removeEventListener('touchcancel', stop);
    el.removeEventListener('contextmenu', menu);
  };
}
