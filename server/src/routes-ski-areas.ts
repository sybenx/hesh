// "At <ski area>?" (contract 0.9.0): the ski area a phone is in, and a
// resort made from it for everyone, tracking right away from its boundary
// while the full map builds on the host (see mapbuilds.ts).
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import tzLookup from '@photostructure/tz-lookup';
import type { Ctx } from './app.js';
import type { GeoJsonPolygon } from './contract.js';
import { ApiError } from './errors.js';
import { areaShare, insideWithBuffer } from './geo.js';
import type { MapBuilds } from './mapbuilds.js';
import { createResort, packageDir } from './packages.js';
import type { Helpers } from './routes-media-chat.js';
import { circle, NEAR_M, type SkiAreaEntry, type SkiAreaIndex } from './skiareas.js';
import type { ResortRow } from './store.js';

export const DEFAULT_LIFTS_CLOSE = '16:00';
export const DEFAULT_BUFFER_M = 500;

export async function registerSkiAreaRoutes(app: FastifyInstance, ctx: Ctx, h: Helpers, index: SkiAreaIndex, builds: MapBuilds): Promise<void> {
  const { store } = ctx;
  const mapped = () => store.listResorts().filter((r) => !r.hidden && existsSync(join(packageDir(ctx.cfg.packagesDir, r.id), 'boundary.geojson')));
  // The resort this ski area already is (0.9.2): at least half of one's area
  // inside the other's boundary. A resort from the map pipeline (Vail) has no
  // ski area linked, so without this "At Vail?" made a second Vail.
  const sameAs = (a: SkiAreaEntry): ResortRow | undefined => {
    const g = a.geometry ?? circle(a.center[0], a.center[1], NEAR_M);
    let best: ResortRow | undefined, bestShare = 0;
    for (const r of mapped()) {
      let share = 0;
      try {
        const b = JSON.parse(r.boundary) as GeoJsonPolygon;
        share = Math.max(areaShare(g, b), areaShare(b, g));
      } catch { continue; }
      if (share >= 0.5 && share > bestShare) { best = r; bestShare = share; }
    }
    return best;
  };
  const trackerResort = (id: string) => {
    const r = store.getResort(id)!;
    return { resort: store.resortSummary(r), boundary: JSON.parse(r.boundary) as GeoJsonPolygon };
  };

  await app.register(async (api) => {
    api.get('/api/ski-areas/here', async (req) => {
      const auth = h.auth(req);
      const q = req.query as { lat?: string; lon?: string };
      const lat = Number(q.lat), lon = Number(q.lon);
      if (!(q.lat && q.lon && Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) {
        throw new ApiError(422, 'invalid', 'Give lat and lon.', { lat: 'number from -90 to 90', lon: 'number from -180 to 180' });
      }
      const resort = mapped().find((r) => {
        try { return insideWithBuffer(lon, lat, JSON.parse(r.boundary) as GeoJsonPolygon, r.buffer_m); } catch { return false; }
      });
      // Wherever a resort made from it would auto start: the base, the ticket booth, the lots.
      const a = index.at(lat, lon, DEFAULT_BUFFER_M + Number(store.tunables(auth.group).auto_start_margin_m ?? 0));
      return { ski_area: a ? { id: a.id, name: a.name } : null, resort_id: resort?.id ?? (a && sameAs(a)?.id) ?? null, near_m: NEAR_M };
    });

    api.post('/api/ski-areas/:id/resort', async (req, reply) => {
      const auth = h.auth(req);
      const id = (req.params as { id: string }).id;
      const existing = store.resortForSkiArea(id);
      if (existing) return reply.code(200).send(trackerResort(existing.id));
      const a = index.get(id);
      if (!a) throw new ApiError(404, 'not_found', 'No such ski area.');
      const same = sameAs(a);
      if (same) {
        if (!same.ski_area_id) store.setSkiArea(same.id, a.id, same.map_building === 1);
        req.log.info({ resort: same.id, ski_area: a.id, name: a.name, rider: auth.rider.id }, 'ski area is a resort already');
        return reply.code(200).send(trackerResort(same.id));
      }
      const boundary = a.geometry ?? circle(a.center[0], a.center[1], NEAR_M);
      let timezone: string;
      try { timezone = tzLookup(a.center[1], a.center[0]); } catch { throw new ApiError(422, 'invalid', "Can't tell this ski area's time zone."); }
      const r = createResort(store, ctx.cfg.packagesDir, { name: a.name, timezone, liftsClose: DEFAULT_LIFTS_CLOSE, bufferM: DEFAULT_BUFFER_M }, boundary);
      store.setSkiArea(r.id, a.id, true);
      builds.request(store.getResort(r.id)!, boundary);
      req.log.info({ resort: r.id, ski_area: a.id, name: a.name, rider: auth.rider.id }, 'resort added from a ski area');
      ctx.hub.broadcastAll({ type: 'resort', resort_id: r.id });
      return reply.code(201).send(trackerResort(r.id));
    });
  });
}
