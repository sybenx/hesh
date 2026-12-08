// Things the screens show that the contract does not send (yet), worked out
// here from what it does send: who is moving and how fast, where a rider is
// (the run or lift), and a short clock. Contract 0.8 is expected to carry
// live speed and the current run or lift; then these read those first.
import type maplibregl from 'maplibre-gl';
import type { Segment } from './api';
import { map } from './map/map';
import { riderNow, speedAround, type RiderNow } from './replay';
import { isLive, state, viewT } from './store';

/** Speeds under this count as standing still (the server's own movement speed when known). */
export function movingMps(): number {
  return state.tunables?.move_speed_mps ?? 1.5;
}

/** Showing the right-hand end of today. */
export const showingLive = () => isLive() && !!state.date && state.date === state.today;

/** Moving right now (or at the replay time): riding, not stale, faster than walking. */
export function isMoving(now: RiderNow): boolean {
  return now.look === 'riding' && now.spd != null && now.spd >= movingMps();
}

/** Once a dot shows a speed, it keeps it until the rider is below this share of the moving speed. */
const KEEP_SHOWING = 0.6;
/** How far back a replayed dot looks for whether its speed was showing, and in what steps. */
const LOOK_BACK_MS = 60_000;
const LOOK_STEP_MS = 1000;
/** Live: whether each dot showed a speed last time. */
const liveShowing = new Map<string, boolean>();

/**
 * The speed a dot's label shows (m/s), or null to show where the rider is
 * instead. Steadier than isMoving: in replay it is the average over a few
 * seconds of track (speedAround), and a rider hovering around the moving
 * speed doesn't make it blink. The speed shows once they pass the moving
 * speed and stays until they drop under KEEP_SHOWING of it. In replay that
 * is worked out from the track before the shown moment, so dragging back and
 * forth shows the same thing at the same moment.
 */
export function shownSpeed(id: string, now: RiderNow): number | null {
  if (now.look !== 'riding') return null;
  const on = movingMps(), off = on * KEEP_SHOWING;
  if (showingLive()) {
    const v = now.spd;
    const was = liveShowing.get(id) ?? false;
    const is = v != null && (v >= on || (was && v >= off));
    if (is !== was) liveShowing.set(id, is);
    return is ? v : null;
  }
  const tr = state.tracks.get(id);
  const T = viewT();
  // From the track only: past the end of their day, or in a gap with no points, there is
  // no speed to show (the last point's speed would linger on a dot standing still).
  const v = tr ? speedAround(tr, T) : now.spd;
  if (v == null || v < off) return null;
  if (v >= on) return v;
  if (!tr) return null;
  // In between: showing if the last time they were outside the band, they were above it.
  for (let t = T - LOOK_STEP_MS; t >= T - LOOK_BACK_MS; t -= LOOK_STEP_MS) {
    const s = speedAround(tr, t);
    if (s == null || s < off) return null;
    if (s >= on) return v;
  }
  return null;
}

/** The segment (run or lift) a rider was on at time t, if any. */
export function segmentAt(riderId: string, t: number, slackMs = 90_000): Segment | null {
  const segs = state.segments.get(riderId);
  if (!segs) return null;
  for (let i = segs.length - 1; i >= 0; i--) {
    const s = segs[i];
    if (s.type !== 'run' && s.type !== 'lift') continue;
    if (s.start - slackMs <= t && t <= s.end + slackMs) return s;
    if (s.end + slackMs < t) break;
  }
  return null;
}

/** The run or lift under a point on the map, from what is drawn there. */
export function featureAt(lon: number, lat: number, px = 10): { kind: 'run' | 'lift'; name: string } | null {
  if (!map || !map.getLayer('runs')) return null;
  const p = map.project([lon, lat]);
  const layers = ['lifts', 'lifts-closed', 'runs', 'runs-freeride', 'runs-area'].filter((l) => map.getLayer(l));
  let hits: maplibregl.MapGeoJSONFeature[] = [];
  try { hits = map.queryRenderedFeatures([[p.x - px, p.y - px], [p.x + px, p.y + px]], { layers }); } catch { return null; }
  for (const f of hits) {
    const name = f.properties?.name;
    if (typeof name !== 'string' || !name) continue;
    return { kind: f.source === 'lifts' ? 'lift' : 'run', name };
  }
  return null;
}

/** Walking or hopping across the flats at time t (from the day's segments), else null. */
export function onFootAt(riderId: string, t: number): 'walk' | 'hop' | null {
  for (const s of state.segments.get(riderId) ?? []) {
    if ((s.type === 'walk' || s.type === 'hop') && s.start <= t && t <= s.end) return s.type;
  }
  return null;
}

/** "Walking" or "Hopping across the flats", for a rider on foot or hopping at the time shown. */
export function onFootWord(k: 'walk' | 'hop' | null): string | null {
  return k === 'walk' ? 'Walking' : k === 'hop' ? 'Hopping across the flats' : null;
}

/** "Riva Ridge" or "Chair 11": where a rider is, live or at the replay time. */
export function placeOf(riderId: string, now: RiderNow = riderNow(riderId)): { kind: 'run' | 'lift'; name: string } | null {
  if (!now.pos || now.look === 'stale' || now.look === 'none') return null;
  // Live: what the server says they are on (0.8).
  const act = now.ls?.activity;
  if (act?.name && showingLive()) return { kind: act.type, name: act.name };
  const t = now.t ?? 0;
  // Walking or hopping: not on the run under them.
  if (onFootAt(riderId, t)) return null;
  const seg = segmentAt(riderId, t);
  if (seg?.name) return { kind: seg.type === 'lift' ? 'lift' : 'run', name: seg.name };
  // Segments come a little after the riding; the map knows the run under the dot.
  return featureAt(now.pos.lon, now.pos.lat);
}

/** Riders who were on a run or lift today: how many times and when last. */
export function groupOn(osmId: string | null, name: string, kind: 'run' | 'lift') {
  const out: { riderId: string; times: number; last: number }[] = [];
  for (const [id, segs] of state.segments) {
    let times = 0, last = 0;
    for (const s of segs) {
      if (s.type !== kind) continue;
      const same = osmId && s.osm_id ? s.osm_id === osmId : !!s.name && s.name === name;
      if (!same) continue;
      times++;
      last = Math.max(last, s.start);
    }
    if (times) out.push({ riderId: id, times, last });
  }
  return out.sort((a, b) => b.last - a.last);
}

/** The highest point on a rider's drawn track for the shown day, in meters. */
export function highestOf(riderId: string): number | null {
  const tr = state.tracks.get(riderId);
  if (!tr) return null;
  let hi = -Infinity;
  for (const a of tr.alt) if (a != null && a > hi) hi = a;
  return Number.isFinite(hi) ? hi : null;
}
