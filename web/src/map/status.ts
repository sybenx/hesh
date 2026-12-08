// Run and lift status on the map (contract 0.7, 0.9.1): closed runs and lifts faded,
// groomed runs with a corduroy texture, lifts on hold or scheduled with a
// word at their label. The fading and texture always show, whatever time or
// day is on screen; the words (and cards' Open or Closed) only on today, live. The package's GeoJSON is kept as loaded and redrawn
// with status properties whenever a new status arrives.
import type { GeoJSONSource, Map as MLMap } from 'maplibre-gl';
import type { components } from '../generated/api';

export type ResortStatus = components['schemas']['ResortStatus'];

let baseRuns: GeoJSON.FeatureCollection | null = null;
let baseLifts: GeoJSON.FeatureCollection | null = null;
let baseResort: string | null = null;
let current: { resortId: string; status: ResortStatus | null } | null = null;
/** "Hide closed runs" in the map menu: closed runs are left off the map. */
let hideClosed = false;
/** Today, live: lifts on the map say "on hold" or "opens later", and cards say Open or Closed. */
let showStatus = true;

/** Called whenever the lifts are drawn again with new status (the 3D cables follow). */
let liftsRedrawn: (() => void) | null = null;
export function onLiftsRedrawn(fn: () => void) { liftsRedrawn = fn; }

/** Hide or show closed runs (the runs as last decorated are redrawn). */
export function setHideClosed(map: MLMap, on: boolean) {
  if (hideClosed === on) return;
  hideClosed = on;
  if (current && baseResort === current.resortId) applyStatus(map, current.resortId, current.status);
}

/** Today's words on the map (and cards) only while today is shown live; the fading always shows. */
export function setStatusShown(map: MLMap, on: boolean) {
  if (showStatus === on) return;
  showStatus = on;
  if (current && baseResort === current.resortId) applyStatus(map, current.resortId, current.status);
}

/** The package's run or lift with this OSM id, as loaded. */
export function baseFeature(kind: 'run' | 'lift', osmId: string): GeoJSON.Feature | null {
  const fc = kind === 'run' ? baseRuns : baseLifts;
  return fc?.features.find((f) => String(f.properties?.osm_id ?? '') === osmId) ?? null;
}

/** Every run of the shown resort, as loaded. */
export function baseRunFeatures(): GeoJSON.Feature[] {
  return baseRuns?.features ?? [];
}

/** Every lift of the shown resort, as loaded. */
export function baseLiftFeatures(): GeoJSON.Feature[] {
  return baseLifts?.features ?? [];
}

// A lift named by several entries takes the most open of their statuses.
const LIFT_OPENNESS: Record<string, number> = { open: 4, hold: 3, scheduled: 2, closed: 1 };

/**
 * Each OSM id's run and lift status. When several entries name the same
 * feature it is open if any of them is open (contract 0.9.1), so the map
 * and a run's card always agree. Features in `area_closed` are closed.
 */
export function statusByFeature(status: ResortStatus): { runs: Map<string, { open: boolean; groomed: boolean }>; lifts: Map<string, string> } {
  const runs = new Map<string, { open: boolean; groomed: boolean }>();
  const lifts = new Map<string, string>();
  for (const r of status.runs) {
    for (const id of r.osm_ids) {
      // Open beats closed; among entries that agree, groomed if any is.
      const was = runs.get(id);
      if (!was || (r.open && !was.open)) runs.set(id, { open: r.open, groomed: !!r.groomed });
      else if (r.open === was.open && r.groomed) was.groomed = true;
    }
  }
  for (const l of status.lifts) {
    for (const id of l.osm_ids) {
      const was = lifts.get(id);
      if (was === undefined || (LIFT_OPENNESS[l.status] ?? 0) > (LIFT_OPENNESS[was] ?? 0)) lifts.set(id, l.status);
    }
  }
  // 0.9.18: runs and lifts the page leaves out, where everything around them is shut.
  for (const id of status.area_closed?.runs ?? []) if (!runs.has(id)) runs.set(id, { open: false, groomed: false });
  for (const id of status.area_closed?.lifts ?? []) if (!lifts.has(id)) lifts.set(id, 'closed');
  return { runs, lifts };
}

let byFeature: { status: ResortStatus; map: ReturnType<typeof statusByFeature> } | null = null;
function currentByFeature() {
  const st = current?.status;
  if (!st) return null;
  if (byFeature?.status !== st) byFeature = { status: st, map: statusByFeature(st) };
  return byFeature.map;
}

/** Run status (open, groomed) and lift status for one OSM id, from the last shared status. */
export function runStatusOf(osmId: string | null): { open: boolean; groomed: boolean } | null {
  return (showStatus && osmId && currentByFeature()?.runs.get(osmId)) || null;
}
export function liftStatusOf(osmId: string | null): string | null {
  return (showStatus && osmId && currentByFeature()?.lifts.get(osmId)) || null;
}
/** The lift is closed in the last shared status, whatever time or day is on screen (it draws faded). */
export function liftClosed(osmId: string | null): boolean {
  return !!osmId && currentByFeature()?.lifts.get(osmId) === 'closed';
}

/** A resort's runs and lifts as loaded, returned with any status that came first (one setData each). */
export function setBase(resortId: string, runs: GeoJSON.FeatureCollection, lifts: GeoJSON.FeatureCollection) {
  baseRuns = runs;
  baseLifts = lifts;
  baseResort = resortId;
  if (current?.resortId !== resortId) current = null;
  return decorate(current?.status ?? null);
}

/** Draw the runs and lifts again as they are now (turned downhill, say), with the status they have. */
export function redrawBase(map: MLMap, resortId: string) {
  if (!baseRuns || !baseLifts || resortId !== baseResort) return;
  const { runs, lifts } = decorate(current?.resortId === resortId ? current.status : null);
  (map.getSource('runs') as GeoJSONSource | undefined)?.setData(runs);
  (map.getSource('lifts') as GeoJSONSource | undefined)?.setData(lifts);
  liftsRedrawn?.();
}

export function clearBase() {
  baseRuns = null;
  baseLifts = null;
  baseResort = null;
}

/** Draw a resort's status (or none) onto its runs and lifts; kept for later if its map is not up yet. */
export function applyStatus(map: MLMap, resortId: string, status: ResortStatus | null) {
  current = { resortId, status };
  if (!baseRuns || !baseLifts || resortId !== baseResort) return;
  const { runs, lifts } = decorate(status);
  (map.getSource('runs') as GeoJSONSource | undefined)?.setData(runs);
  (map.getSource('lifts') as GeoJSONSource | undefined)?.setData(lifts);
  liftsRedrawn?.();
}

function decorate(status: ResortStatus | null): { runs: GeoJSON.FeatureCollection; lifts: GeoJSON.FeatureCollection } {
  const empty: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };
  if (!baseRuns || !baseLifts) return { runs: empty, lifts: empty };
  if (!status) return { runs: baseRuns, lifts: baseLifts };
  const keep = (f: { properties?: { closed?: boolean } | null }) => !(hideClosed && f.properties?.closed);
  const { runs: runState, lifts: liftState } = statusByFeature(status);
  return {
    runs: {
      type: 'FeatureCollection',
      features: baseRuns.features.map((f) => {
        const st = runState.get(String(f.properties?.osm_id ?? ''));
        return st ? { ...f, properties: { ...f.properties, closed: !st.open, groomed: st.open && st.groomed } } : f;
      }).filter(keep).concat(linkFeatures(status)),
    },
    lifts: {
      type: 'FeatureCollection',
      features: baseLifts.features.map((f) => {
        const st = liftState.get(String(f.properties?.osm_id ?? ''));
        // Away from today live, only "closed" (faded); "on hold" and "opens later" are about now.
        const shown = showStatus || st === 'closed' ? st : undefined;
        return shown ? { ...f, properties: { ...f.properties, lstatus: shown } } : f;
      }),
    },
  };
}

/**
 * The short stretches of closed runs that join one open run to the next
 * (contract 0.9.21), drawn open in their run's colour over the closed run.
 * No name, so the closed run's label is not repeated. `to` is the open run
 * it leads into (else the one it comes from): a tap opens that run's card,
 * so a green line never opens a "Closed" card.
 */
function linkFeatures(status: ResortStatus): GeoJSON.Feature[] {
  const out: GeoJSON.Feature[] = [];
  const { runs: state } = statusByFeature(status);
  const open = (baseRuns?.features ?? []).filter((f) => state.get(String(f.properties?.osm_id ?? ''))?.open && f.geometry?.type === 'LineString');
  for (const l of status.links ?? []) {
    const base = baseFeature('run', l.osm_id);
    if (!base || l.coordinates.length < 2) continue;
    const { name: _, ...props } = base.properties ?? {};
    const to = nearestRun(open, l.coordinates[l.coordinates.length - 1]) ?? nearestRun(open, l.coordinates[0]);
    out.push({ type: 'Feature', properties: { ...props, closed: false, groomed: false, link: true, to }, geometry: { type: 'LineString', coordinates: l.coordinates } });
  }
  return out;
}

/** The osm_id of the run among `runs` that passes within 40 m of a point, nearest first. */
function nearestRun(runs: GeoJSON.Feature[], p: number[]): string | null {
  const k = Math.cos((p[1] * Math.PI) / 180) * 111_320;
  let best: string | null = null, bestD = 40;
  for (const f of runs) {
    const cs = (f.geometry as GeoJSON.LineString).coordinates;
    for (let i = 1; i < cs.length; i++) {
      const ax = (cs[i - 1][0] - p[0]) * k, ay = (cs[i - 1][1] - p[1]) * 111_320;
      const dx = (cs[i][0] - cs[i - 1][0]) * k, dy = (cs[i][1] - cs[i - 1][1]) * 111_320;
      const len = dx * dx + dy * dy;
      const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
      const d = Math.hypot(ax + t * dx, ay + t * dy);
      if (d < bestD) { bestD = d; best = String(f.properties?.osm_id); }
    }
  }
  return best;
}
