// Around town (contract 0.9.24): how far from the mountain an `away`
// position is, and which town it is in, from each resort's town map.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { NearPlace } from './contract.js';
import type { Filing, ResortGeo } from './filing.js';
import { distanceToEdge, haversine, inside } from './geo.js';
import { packageDir } from './packages.js';
import { placesInTown, type TownPlace } from './town.js';
import { townAt, type TownAt } from './towns.js';

export interface Where {
  resortId: string;
  /** Meters past that resort's boundary plus buffer (0 inside). */
  resortM: number;
  place?: TownAt;
}

export class AroundPlaces {
  private cache = new Map<string, { version: string; places: TownPlace[] }>();

  constructor(
    private packagesDir: string,
    private filing: Pick<Filing, 'resorts'>,
    private load: (path: string) => TownPlace[] = placesInTown,
    private town: typeof townAt = townAt,
  ) {}

  private placesOf(id: string, version: string): TownPlace[] {
    const hit = this.cache.get(id);
    if (hit && hit.version === version) return hit.places;
    let places: TownPlace[] = [];
    try {
      const path = join(packageDir(this.packagesDir, id), 'town.pmtiles');
      if (existsSync(path)) places = this.load(path);
    } catch {
      places = [];
    }
    this.cache.set(id, { version, places });
    return places;
  }

  /** Meters past this resort's boundary plus buffer, 0 inside. */
  private pastEdge(r: ResortGeo, lon: number, lat: number): number {
    if (inside(lon, lat, r.boundary)) return 0;
    return Math.max(0, distanceToEdge(lon, lat, r.boundary) - r.row.buffer_m);
  }

  /** Meters from here to this resort, 0 there; null when it is gone. */
  to(resortId: string, lon: number, lat: number): number | null {
    const r = this.filing.resorts().find((x) => x.row.id === resortId);
    return r ? this.pastEdge(r, lon, lat) : null;
  }

  /** The nearest resort and, within [placeM], the nearest named place outside every resort. Null with no resorts. */
  where(lon: number, lat: number, placeM: number): Where | null {
    // Hidden resorts are test areas: nobody is "10 mi from" one.
    const resorts = this.filing.resorts().filter((r) => !r.row.hidden);
    let best: Where | null = null;
    for (const r of resorts) {
      const m = this.pastEdge(r, lon, lat);
      if (!best || m < best.resortM) best = { resortId: r.row.id, resortM: m };
    }
    if (!best) return null;
    // Inside a town's limits is that town, whatever is named nearby (0.9.25).
    let near = this.town(lon, lat, placeM);
    if (near?.inside) { best.place = near; return best; }
    for (const r of resorts) {
      for (const p of this.placesOf(r.row.id, r.row.package_version)) {
        const m = haversine(lat, lon, p.lat, p.lon);
        if (m > placeM || (near && m >= near.m)) continue;
        // Named bowls and camps on the mountain are not towns.
        if (resorts.some((o) => this.pastEdge(o, p.lon, p.lat) === 0)) continue;
        near = { name: p.name, m };
      }
    }
    if (near) best.place = near;
    return best;
  }
}

/** The `LastSeen.place` for a position at [t]. */
export function nearPlace(w: Where, t: number): NearPlace {
  const out: NearPlace = { t, resort_id: w.resortId, resort_m: Math.round(w.resortM) };
  if (w.place) {
    out.name = w.place.name;
    out.name_m = Math.round(w.place.m);
    if (w.place.inside !== undefined) out.inside = w.place.inside;
  }
  return out;
}
