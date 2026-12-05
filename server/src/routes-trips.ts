// The resorts this server has maps for. Trips build themselves from the
// data (see filing.ts); there is nothing to create or edit.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Ctx } from './app.js';
import { packageDir } from './packages.js';
import type { Helpers } from './routes-media-chat.js';
import { isOrganizer } from './routes-organizer.js';
import { ApiError } from './errors.js';
import { resortFeatures } from './packages.js';
import { StatusStore, type ResortStatusIn } from './status.js';
import { validTime } from './filing.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function registerTripRoutes(app: FastifyInstance, ctx: Ctx, h: Helpers): Promise<void> {
  const { store } = ctx;
  const statuses = new StatusStore(ctx.db);
  /** A resort this caller may see: hidden ones only for organizers. */
  const visibleResort = (id: string, req: Parameters<Helpers['optionalAuth']>[0]) => {
    const r = UUID.test(id) ? store.getResort(id.toLowerCase()) : undefined;
    if (!r || (r.hidden && !isOrganizer(h.optionalAuth(req)))) throw new ApiError(404, 'not_found', 'No such resort.');
    return r;
  };
  await app.register(async (api) => {
    // Run and lift status, shared by riders from the resort's own page.
    api.get('/api/resorts/:id/status', async (req) => {
      const r = visibleResort((req.params as { id: string }).id, req);
      const status = statuses.get(r.id, resortFeatures(ctx.cfg.packagesDir, r));
      if (!status) throw new ApiError(404, 'not_found', 'Nobody has shared run and lift status for this resort yet.');
      return status;
    });

    api.post('/api/resorts/:id/status', async (req) => {
      const a = h.auth(req);
      const r = visibleResort((req.params as { id: string }).id, req);
      const body = h.check<ResortStatusIn>('ResortStatusIn', req.body);
      if (!validTime(body.source_time)) throw new ApiError(422, 'invalid', 'The page time is not a real time.', { source_time: 'after 2020 and no more than a day ahead' });
      const { status, stored } = statuses.put(r.id, body, a.rider.id, resortFeatures(ctx.cfg.packagesDir, r));
      if (stored) {
        req.log.info({ resort: r.id, lifts: status.lifts.length, runs: status.runs.length }, 'resort status shared');
        ctx.hub.broadcastAll({ type: 'resort_status', resort_id: r.id });
      }
      return status;
    });

    // Hidden resorts (test areas) only for organizers, marked hidden.
    api.get('/api/resorts', async (req) => {
      const org = isOrganizer(h.optionalAuth(req));
      return {
        resorts: store.listResorts()
          .filter((r) => existsSync(join(packageDir(ctx.cfg.packagesDir, r.id), 'boundary.geojson')))
          .filter((r) => org || !r.hidden)
          .map((r) => store.resortSummary(r)),
      };
    });
  });
}
