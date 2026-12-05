// Full maps for resorts made from a ski area (contract 0.9.0). The server
// can't run the map pipeline itself (GDAL, osmium and gigabytes of downloads
// belong on the host), so it leaves a request in the data folder and the
// host's `pipeline/build-requests.sh` (cron) builds it and writes a result
// beside it. The server picks finished builds up here and imports them.
//
//   <data>/map-builds/requests/<resort id>.json           pipeline config (written here)
//   <data>/map-builds/requests/<resort id>.boundary.geojson
//   <data>/map-builds/requests/<resort id>.result.json    {"ok": true, "slug": "..."} or {"ok": false, "error": "..."} (host)
//   <data>/map-builds/out/<slug>/                         the built package (host)
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import type { GeoJsonPolygon } from './contract.js';
import type { Hub } from './hub.js';
import { importPackage } from './packages.js';
import type { ResortRow, Store } from './store.js';
import { bbox } from './geo.js';

/** Terrain (USGS 3DEP) and photos (NAIP) cover the United States only. */
function inUS(b: [number, number, number, number]): boolean {
  const lon = (b[0] + b[2]) / 2, lat = (b[1] + b[3]) / 2;
  const lower48 = lat > 24 && lat < 50 && lon > -125 && lon < -66;
  const alaska = lat > 51 && lat < 72 && lon > -170 && lon < -129;
  return lower48 || alaska;
}

export function slugFor(name: string, id: string): string {
  const s = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'resort';
  return `${s}-${id.slice(0, 8)}`;
}

export class MapBuilds {
  readonly requests: string;
  readonly out: string;
  private timer: NodeJS.Timeout | null = null;

  constructor(dataDir: string, private store: Store, private packagesDir: string, private hub: Hub, private log?: FastifyBaseLogger) {
    this.requests = join(dataDir, 'map-builds', 'requests');
    this.out = join(dataDir, 'map-builds', 'out');
  }

  /** Asks the host for a full map of [r], drawn from [boundary]. */
  request(r: ResortRow, boundary: GeoJsonPolygon): void {
    mkdirSync(this.requests, { recursive: true });
    const us = inUS(bbox(boundary));
    writeFileSync(join(this.requests, `${r.id}.boundary.geojson`), JSON.stringify({
      type: 'FeatureCollection', features: [{ type: 'Feature', properties: { name: r.name }, geometry: boundary }],
    }));
    const cfg = {
      id: r.id,
      slug: slugFor(r.name, r.id),
      name: r.name,
      timezone: r.timezone,
      lifts_close: r.lifts_close,
      buffer_m: r.buffer_m,
      boundary: { file: `${r.id}.boundary.geojson` },
      geofabrik_region: 'auto',
      terrain: { enabled: us },
      imagery: { enabled: us },
    };
    writeFileSync(join(this.requests, `${r.id}.json`), JSON.stringify(cfg, null, 2) + '\n');
    this.log?.info({ resort: r.id, name: r.name }, 'map build requested');
  }

  /** Looks for finished builds every minute. */
  start(): void {
    this.poll();
    this.timer = setInterval(() => this.poll(), 60_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Imports every finished build; a failed one leaves the boundary-only map in place. */
  poll(): void {
    if (!existsSync(this.requests)) return;
    for (const f of readdirSync(this.requests)) {
      if (!f.endsWith('.result.json')) continue;
      const id = f.slice(0, -'.result.json'.length);
      const r = this.store.getResort(id);
      let result: { ok?: boolean; slug?: string; error?: string } = {};
      try { result = JSON.parse(readFileSync(join(this.requests, f), 'utf8')); } catch { /* treated as failed */ }
      try {
        if (r && result.ok && result.slug && /^[a-z0-9-]+$/.test(result.slug)) {
          const dir = join(this.out, result.slug);
          importPackage(this.store, this.packagesDir, dir, { id: r.id, name: r.name, timezone: r.timezone, liftsClose: r.lifts_close, bufferM: r.buffer_m });
          rmSync(dir, { recursive: true, force: true });
          this.log?.info({ resort: id }, 'map build imported');
        } else if (r) {
          this.log?.warn({ resort: id, error: result.error ?? 'no result' }, 'map build failed; keeping the boundary-only map');
        }
      } catch (err) {
        this.log?.error({ err, resort: id }, 'map build import failed; keeping the boundary-only map');
      }
      if (r) {
        this.store.setMapBuilding(id, false);
        this.hub.broadcastAll({ type: 'resort', resort_id: id });
      }
      for (const ext of ['.json', '.boundary.geojson', '.result.json']) rmSync(join(this.requests, id + ext), { force: true });
    }
  }
}
