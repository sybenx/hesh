// Group settings for organizers (contract 0.6.0): rename the group, change
// its code, make organizers, remove riders and trips, hide test resorts.
import type { FastifyInstance } from 'fastify';
import { join } from 'node:path';
import { removeRider, removeTrip } from './admin.js';
import type { Ctx } from './app.js';
import { ApiError } from './errors.js';
import { validator, type RiderLevel } from './contract.js';
import type { Helpers } from './routes-media-chat.js';
import type { Auth } from './store.js';

/** An https link (status pages open in the app's browser). */
export function isHttpsUrl(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 2000) return false;
  try {
    const u = new URL(v.trim());
    return u.protocol === 'https:' && !!u.hostname;
  } catch {
    return false;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An organizer of this group (or of the token's group when none is given). */
export function isOrganizer(a: Auth | undefined, groupId?: string): boolean {
  return !!a && !!a.rider.organizer && (!groupId || a.group.id === groupId);
}

function organizerOnly(a: Auth): void {
  if (!a.rider.organizer) throw new ApiError(403, 'forbidden', 'Only an organizer can change this.');
}

export async function registerOrganizerRoutes(app: FastifyInstance, ctx: Ctx, h: Helpers): Promise<void> {
  const { store, db, hub } = ctx;

  await app.register(async (api) => {
    api.patch('/api/group', async (req) => {
      const a = h.auth(req);
      organizerOnly(a);
      const body = req.body as { name?: unknown; code?: unknown } | undefined;
      const details: Record<string, string> = {};
      if (!body || typeof body !== 'object' || (body.name === undefined && body.code === undefined)) details.body = 'send name or code';
      const name = typeof body?.name === 'string' ? body.name.trim() : undefined;
      if (body?.name !== undefined && (!name || name.length > 48)) details.name = 'must be 1 to 48 characters';
      const code = typeof body?.code === 'string' ? body.code.trim() : undefined;
      if (body?.code !== undefined && (!code || code.length < 4 || code.length > 64)) details.code = 'must be 4 to 64 characters';
      if (Object.keys(details).length) throw new ApiError(422, 'invalid', 'Send a new name or code.', details);
      if (name) store.renameGroup(a.group.id, name);
      // A new code is for people joining from now on; joined phones keep working.
      if (code) store.setGroupCode(a.group.id, code);
      return store.groupView(store.getGroup(a.group.id)!);
    });

    api.get('/api/group/phones', async (req) => {
      // Anyone in the group (0.9.32): whoever sets a ski day sees whose drive won't show.
      const a = h.auth(req);
      return { phones: store.groupPhones(a.group.id) };
    });

    // Organizers make others organizers; anyone in the group sets how much a
    // rider has skied (0.9.20), so a parent can set it for a child.
    api.patch('/api/riders/:id', async (req) => {
      const a = h.auth(req);
      const { id } = req.params as { id: string };
      const r = UUID.test(id) ? store.getRider(id.toLowerCase()) : undefined;
      if (!r || r.group_id !== a.group.id) throw new ApiError(404, 'not_found', 'No such rider.');
      const body = req.body as { organizer?: unknown; level?: unknown } | undefined;
      const details: Record<string, string> = {};
      if (!body || typeof body !== 'object' || (body.organizer === undefined && body.level === undefined)) details.body = 'send organizer or level';
      if (body?.organizer !== undefined && typeof body.organizer !== 'boolean') details.organizer = 'must be a boolean';
      if (body?.level !== undefined && !validator('RiderLevel')(body.level)) details.level = 'must be first_time, a_few_times, lots or null';
      if (Object.keys(details).length) throw new ApiError(422, 'invalid', 'Send organizer (true or false) or level.', details);
      const organizer = body!.organizer as boolean | undefined;
      const level = body!.level as RiderLevel | undefined;
      if (organizer !== undefined) {
        organizerOnly(a);
        if (!organizer && r.organizer && store.organizerCount(a.group.id) <= 1) {
          throw new ApiError(422, 'last_organizer', 'The group needs at least one organizer. Make someone else an organizer first.');
        }
      }
      let row = r;
      db.transaction(() => {
        if (organizer !== undefined) row = store.setOrganizer(r.id, organizer);
        if (level !== undefined) row = store.updateRider(r.id, { level });
      })();
      const view = store.riderView(row);
      hub.broadcast(a.group.id, { type: 'rider', rider: view });
      return view;
    });

    api.delete('/api/riders/:id', async (req, reply) => {
      const a = h.auth(req);
      const { id } = req.params as { id: string };
      const r = UUID.test(id) ? store.getRider(id.toLowerCase()) : undefined;
      if (!r || r.group_id !== a.group.id) throw new ApiError(404, 'not_found', 'No such rider.');
      if (r.id !== a.rider.id) organizerOnly(a);
      if (r.organizer && store.organizerCount(a.group.id) <= 1) {
        throw new ApiError(422, 'last_organizer', 'The group needs at least one organizer. Make someone else an organizer first.');
      }
      const removed = removeRider(db, ctx.cfg.dataDir, r.id);
      req.log.info({ rider: r.id, by: a.rider.id, counts: removed.counts, trips: removed.trips }, 'rider removed');
      for (const m of removed.media) hub.broadcast(a.group.id, { type: 'media_removed', media_id: m });
      for (const d of removed.days) hub.broadcast(a.group.id, { type: 'day_updated', trip_id: d.tripId, date: d.day, rider_id: r.id });
      return reply.code(204).send();
    });

    api.delete('/api/trips/:id', async (req, reply) => {
      const a = h.auth(req);
      organizerOnly(a);
      const { id } = req.params as { id: string };
      const trip = UUID.test(id) ? store.getTrip(id.toLowerCase()) : undefined;
      if (!trip || trip.group_id !== a.group.id) throw new ApiError(404, 'not_found', 'No such trip.');
      const days = store.tripDays(trip.id);
      const media = (db.prepare('SELECT id FROM media WHERE trip_id = ? AND deleted = 0').all(trip.id) as Array<{ id: string }>).map((m) => m.id);
      const counts = removeTrip(db, join(ctx.cfg.dataDir, 'media'), trip.id);
      req.log.info({ trip: trip.id, by: a.rider.id, counts }, 'trip removed');
      for (const m of media) hub.broadcast(a.group.id, { type: 'media_removed', media_id: m });
      // Open maps refetch the trip list on a day update.
      for (const day of days.length ? days : [trip.end_date]) hub.broadcast(a.group.id, { type: 'day_updated', trip_id: trip.id, date: day, rider_id: a.rider.id });
      return reply.code(204).send();
    });

    api.patch('/api/resorts/:id', async (req) => {
      const a = h.auth(req);
      organizerOnly(a);
      const { id } = req.params as { id: string };
      const r = UUID.test(id) ? store.getResort(id.toLowerCase()) : undefined;
      if (!r) throw new ApiError(404, 'not_found', 'No such resort.');
      const body = req.body as { hidden?: unknown; status_url?: unknown } | undefined;
      const details: Record<string, string> = {};
      if (!body || typeof body !== 'object' || (body.hidden === undefined && body.status_url === undefined)) details.body = 'send hidden or status_url';
      if (body?.hidden !== undefined && typeof body.hidden !== 'boolean') details.hidden = 'must be a boolean';
      const url = body?.status_url;
      if (url !== undefined && url !== null && !isHttpsUrl(url)) details.status_url = 'must be an https link, or null to clear';
      if (Object.keys(details).length) throw new ApiError(422, 'invalid', 'Send hidden (true or false) or status_url (an https link, or null).', details);
      let row = r;
      if (typeof body!.hidden === 'boolean') row = store.setResortHidden(r.id, body!.hidden);
      if (url !== undefined) row = store.setStatusUrl(r.id, url === null ? null : String(url).trim());
      return store.resortSummary(row);
    });
  });
}
