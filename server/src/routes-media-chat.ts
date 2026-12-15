// Media, avatars, chat, push targets and FIT import.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import yazl from 'yazl';
import type { Ctx } from './app.js';
import { removeAvatar, saveAvatar } from './avatar.js';
import { ApiError } from './errors.js';
import { FitError, importFit } from './fit.js';
import { MediaError, type MediaCreate, type MediaRow, type Variant, type Viewer } from './media.js';
import type { MessageIn } from './messages.js';
import type { Auth, GroupRow } from './store.js';
import { isDate } from './time.js';
import { loadVapid } from './push.js';
import { DEVICE_LOG_MAX_BYTES, saveDeviceLog, saveFrameReport } from './device-log.js';
import type { MotionFileCreate } from './motion.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Upload chunks are at most max_chunk_bytes (8 MiB); this leaves room for retuning. */
const CHUNK_BODY_LIMIT = 16 * 1024 * 1024;
const AVATAR_BODY_LIMIT = 15 * 1024 * 1024;
/** A full day on a watch is a few MB. */
const FIT_BODY_LIMIT = 16 * 1024 * 1024;
/** Media served inline only for these types; anything else downloads. */
const INLINE_MIME = /^(image\/(jpeg|png|webp|gif|heic|heif|avif)|video\/[\w.+-]+)$/i;

export interface Helpers {
  auth: (req: FastifyRequest) => Auth;
  optionalAuth: (req: FastifyRequest) => Auth | undefined;
  groupParam: (q: unknown) => GroupRow;
  check: <T>(schema: string, body: unknown) => T;
}

function apiError(err: unknown): never {
  if (err instanceof MediaError) {
    const headers = err.offset !== undefined ? { 'Upload-Offset': String(err.offset) } : undefined;
    throw new ApiError(err.status, err.code, err.message, undefined, headers);
  }
  if (err instanceof FitError) throw new ApiError(422, 'invalid', err.message);
  throw err;
}

function variantParam(v: string): Variant {
  if (v !== 'preview' && v !== 'original') throw new ApiError(404, 'not_found', 'No such variant.');
  return v;
}

function safeName(s: string): string {
  return s.replace(/[\u0000-\u001f"\\/:*?<>|]+/g, '_').slice(0, 120) || 'file';
}

/** Plain ASCII `filename` for old clients, the real name in `filename*`. */
export function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const utf8 = encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

const EXT: Record<string, string> = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/heic': '.heic', 'video/mp4': '.mp4', 'video/quicktime': '.mov' };

export async function registerMediaChatRoutes(app: FastifyInstance, ctx: Ctx, h: Helpers): Promise<void> {
  const { store, media, db, hub } = ctx;

  /** A media item the caller may see: public, signed URL, or a token from its group. */
  const readable = (req: FastifyRequest, m: MediaRow | undefined, v: Variant): MediaRow => {
    if (!m || m.deleted || !media.complete(m, v)) throw new ApiError(404, 'not_found', 'No such media.');
    if (media.isPublic(m)) return m;
    const sig = (req.query as { sig?: string }).sig;
    if (media.checkSig(`media|${m.id}|${v}`, sig)) return m;
    const a = h.optionalAuth(req);
    if (a && a.group.id === media.groupOf(m)) return m;
    throw new ApiError(404, 'not_found', 'No such media.');
  };

  // ---------------------------------------------------------------- JSON routes

  await app.register(async (api) => {
    api.post('/api/media', async (req) => {
      const a = h.auth(req);
      const body = h.check<MediaCreate>('MediaCreate', req.body);
      try {
        return media.create(a.rider.id, a.group.id, body);
      } catch (err) {
        if (err instanceof MediaError && err.status === 507) req.log.warn({ rider: a.rider.id }, err.message);
        apiError(err);
      }
    });

    api.patch('/api/media/:id', async (req) => {
      const a = h.auth(req);
      const { id } = req.params as { id: string };
      const m = UUID.test(id) ? media.get(id.toLowerCase()) : undefined;
      if (!m || m.deleted) throw new ApiError(404, 'not_found', 'No such media.');
      if (m.rider_id !== a.rider.id) throw new ApiError(403, 'forbidden', 'Only the rider who took it can change it.');
      const body = req.body as { public?: unknown } | undefined;
      if (!body || typeof body.public !== 'boolean') throw new ApiError(422, 'invalid', 'Send { "public": true or false }.', { public: 'must be a boolean' });
      return media.view(media.setPublic(m, body.public));
    });

    api.delete('/api/media/:id', async (req, reply) => {
      const a = h.auth(req);
      const { id } = req.params as { id: string };
      const m = UUID.test(id) ? media.get(id.toLowerCase()) : undefined;
      if (!m || m.deleted) throw new ApiError(404, 'not_found', 'No such media.');
      if (m.rider_id !== a.rider.id) throw new ApiError(403, 'forbidden', 'Only the rider who took it can delete it.');
      media.remove(m);
      return reply.code(204).send();
    });

    // Offset for resuming. Owner only.
    api.head('/api/media/:id/:variant', async (req, reply) => {
      const a = h.auth(req);
      const { id, variant } = req.params as { id: string; variant: string };
      const v = variantParam(variant);
      let m: MediaRow;
      try { m = media.owned(id, a.rider.id); } catch (err) { apiError(err); }
      if (!media.spec(m, v)) throw new ApiError(404, 'not_found', 'This variant has not been declared yet.');
      reply.header('Upload-Offset', String(media.offset(m, v)));
      reply.header('Cache-Control', 'no-store');
      return reply.code(200).send();
    });

    api.get('/api/media/:id/:variant', { exposeHeadRoute: false }, async (req, reply) => {
      const { id, variant } = req.params as { id: string; variant: string };
      const v = variantParam(variant);
      const m = readable(req, UUID.test(id) ? media.get(id.toLowerCase()) : undefined, v);
      const file = media.fileStat(m, v);
      if (!file) throw new ApiError(404, 'not_found', 'No such media.');
      const spec = media.spec(m, v)!;
      const inline = INLINE_MIME.test(spec.mime);
      const download = ['1', 'true'].includes(String((req.query as { download?: string }).download ?? ''));
      reply.header('Content-Type', inline ? spec.mime : 'application/octet-stream');
      reply.header('Accept-Ranges', 'bytes');
      reply.header('ETag', `"${spec.sha256}"`);
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Content-Security-Policy', "default-src 'none'; sandbox");
      reply.header('Cache-Control', media.isPublic(m) ? 'public, max-age=86400' : 'private, max-age=86400');
      if (download || !inline) {
        const name = v === 'original' && m.file_name ? safeName(m.file_name) : `${m.id}-${v}${EXT[spec.mime] ?? ''}`;
        reply.header('Content-Disposition', contentDisposition(name));
      }
      if (req.headers['if-none-match'] === `"${spec.sha256}"`) return reply.code(304).send();
      return sendRange(req, reply, file.path, file.size);
    });

    /** Streams the originals as one zip named `file`; `empty` when none is on disk. */
    const sendZip = (req: FastifyRequest, reply: FastifyReply, tz: string, items: MediaRow[], file: string, empty: string) => {
      const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
      const stamp = (t: number) => {
        const p = Object.fromEntries(fmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
        return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}-${p.minute}-${p.second}` };
      };
      const days = new Set(items.map((m) => stamp(m.taken_at).date));
      const zip = new yazl.ZipFile();
      // A broken file ends this download only, never the server.
      zip.on('error', (err: Error) => {
        req.log.error({ err, file }, 'media zip failed');
        (zip.outputStream as unknown as import('node:stream').Readable).destroy(err);
      });
      const used = new Set<string>();
      let added = 0;
      for (const m of items) {
        const path = media.path(m.id, 'original');
        if (!existsSync(path)) {
          req.log.warn({ media: m.id }, 'original missing on disk; left out of the zip');
          continue;
        }
        const spec = media.spec(m, 'original')!;
        const who = store.getRider(m.rider_id)?.name ?? 'rider';
        const base = m.file_name ? safeName(m.file_name) : `${m.id}${EXT[spec.mime] ?? ''}`;
        const s = stamp(m.taken_at);
        // One day: the time alone, as before. Several: the date first, so they sort.
        let name = safeName(`${days.size > 1 ? `${s.date} ` : ''}${s.time} ${who} ${base}`);
        for (let i = 2; used.has(name); i++) name = `${i} ${name}`;
        used.add(name);
        // addFile opens each file only when its turn comes, so an aborted
        // download leaves no open files behind.
        zip.addFile(path, name, { compress: false, mtime: new Date(m.taken_at) });
        added++;
      }
      if (!added) throw new ApiError(404, 'not_found', empty);
      zip.end();
      reply.header('Content-Type', 'application/zip');
      reply.header('Content-Disposition', contentDisposition(file));
      reply.header('Cache-Control', 'no-store');
      return reply.send(zip.outputStream);
    };

    api.get('/api/trips/:id/days/:date/media.zip', async (req, reply) => {
      const { id, date } = req.params as { id: string; date: string };
      const trip = UUID.test(id) ? store.getTrip(id.toLowerCase()) : undefined;
      if (!trip || !isDate(date)) throw new ApiError(404, 'not_found', 'No such day.');
      const sig = (req.query as { sig?: string }).sig;
      const a = h.optionalAuth(req);
      if (store.getResort(trip.resort_id)?.hidden && !(a && a.rider.organizer && a.group.id === trip.group_id)) throw new ApiError(404, 'not_found', 'No such day.');
      const member = media.checkSig(`zip|${trip.id}|${date}`, sig) || (a && a.group.id === trip.group_id);
      const viewer: Viewer = { groupId: member ? trip.group_id : null };
      const items = media.zipItems(trip.id, date, viewer);
      if (!items.length) throw new ApiError(404, 'not_found', 'No photos or videos for this day.');
      return sendZip(req, reply, store.getResort(trip.resort_id)!.timezone, items, `corduroy-${date}.zip`, 'No photos or videos for this day.');
    });

    // A trip's photos and videos, maybe one rider's, for their card (0.9.28).
    const tripFor = (req: FastifyRequest) => {
      const { id } = req.params as { id: string };
      const q = req.query as { rider?: string };
      const trip = UUID.test(id) ? store.getTrip(id.toLowerCase()) : undefined;
      const a = h.optionalAuth(req);
      if (!trip || (store.getResort(trip.resort_id)?.hidden && !(a && a.rider.organizer && a.group.id === trip.group_id))) throw new ApiError(404, 'not_found', 'No such trip.');
      const rider = q.rider && UUID.test(q.rider) ? q.rider.toLowerCase() : null;
      return { trip, a, rider };
    };

    api.get('/api/trips/:id/media', async (req) => {
      const { trip, a, rider } = tripFor(req);
      const viewer: Viewer = { groupId: a && a.group.id === trip.group_id ? trip.group_id : null };
      return media.forTrip(trip.id, viewer, rider);
    });

    api.get('/api/trips/:id/media.zip', async (req, reply) => {
      const { trip, a, rider } = tripFor(req);
      const sig = (req.query as { sig?: string }).sig;
      const member = media.checkSig(`tripzip|${trip.id}|${rider ?? ''}`, sig) || (a && a.group.id === trip.group_id);
      const viewer: Viewer = { groupId: member ? trip.group_id : null };
      const items = media.tripZipItems(trip.id, viewer, rider);
      const empty = 'No photos or videos to save.';
      if (!items.length) throw new ApiError(404, 'not_found', empty);
      const who = rider ? store.getRider(rider)?.name : null;
      const name = safeName(`Hesh ${who ? `${who} ` : ''}${store.getResort(trip.resort_id)?.name ?? ''}`.trim()) + '.zip';
      return sendZip(req, reply, store.getResort(trip.resort_id)!.timezone, items, name, empty);
    });

    // ---------------------------------------------------------- avatar

    api.get('/api/riders/:id/avatar', async (req, reply) => {
      const { id } = req.params as { id: string };
      const r = UUID.test(id) ? store.getRider(id.toLowerCase()) : undefined;
      if (!r?.avatar_path || !existsSync(r.avatar_path)) throw new ApiError(404, 'not_found', 'No picture.');
      reply.header('Content-Type', 'image/jpeg');
      reply.header('Cache-Control', 'public, max-age=31536000, immutable');
      reply.header('Content-Length', String(statSync(r.avatar_path).size));
      return reply.send(createReadStream(r.avatar_path));
    });

    api.delete('/api/me/avatar', async (req, reply) => {
      const a = h.auth(req);
      removeAvatar(avatarDir(ctx), a.rider.id);
      const r = store.setAvatar(a.rider.id, null);
      hub.broadcast(a.group.id, { type: 'rider', rider: store.riderView(r) });
      return reply.code(204).send();
    });

    // ---------------------------------------------------------- frame times (0.9.14)

    api.post('/api/device/frames', { bodyLimit: 256 * 1024 }, async (req, reply) => {
      const a = h.auth(req);
      const body = h.check<Record<string, unknown>>('FrameReport', req.body);
      saveFrameReport(ctx.cfg.dataDir, a.rider.name, { ...body, at: Date.now(), rider: a.rider.name, device: a.device.id });
      return reply.code(204).send();
    });

    // ---------------------------------------------------------- raw motion (0.9.16)

    api.post('/api/motion', async (req) => {
      const a = h.auth(req);
      const body = h.check<MotionFileCreate>('MotionFileCreate', req.body);
      const tz = body.resort_id ? store.getResort(body.resort_id.toLowerCase())?.timezone ?? null : null;
      try {
        return ctx.motion.declare(a.rider, a.device.id, body, tz);
      } catch (err) { apiError(err); }
    });

    // ---------------------------------------------------------- chat

    api.post('/api/messages', async (req) => {
      const a = h.auth(req);
      const body = h.check<MessageIn>('MessageIn', req.body);
      if (!body.text.trim()) throw new ApiError(422, 'invalid', 'Message is empty.', { text: 'must not be blank' });
      return ctx.messages.post(a.rider, body).message;
    });

    api.get('/api/messages', async (req) => {
      const q = req.query as { before?: string; limit?: string };
      let g: GroupRow;
      try { g = h.groupParam(req.query); } catch { return { messages: [] }; }
      const before = q.before !== undefined && /^\d+$/.test(q.before) ? Number(q.before) : null;
      const n = Number(q.limit ?? 50);
      const limit = Number.isInteger(n) ? Math.min(200, Math.max(1, n)) : 50;
      return { messages: ctx.messages.list(g.id, before, limit) };
    });

    // ---------------------------------------------------------- push

    api.get('/api/push/vapid-key', async () => ({ public_key: loadVapid(ctx.cfg.dataDir).publicKey }));

    api.put('/api/device/push', async (req, reply) => {
      const a = h.auth(req);
      const body = h.check<{ kind: 'fcm' | 'webpush'; token?: string; subscription?: { endpoint: string; keys: { p256dh: string; auth: string } } }>('PushTarget', req.body);
      if (body.kind === 'fcm') {
        if (!body.token) throw new ApiError(422, 'invalid', 'An FCM target needs its token.', { token: 'required for fcm' });
        store.setPushTarget(a.device.id, 'fcm', body.token, null);
      } else {
        if (!body.subscription) throw new ApiError(422, 'invalid', 'A web push target needs its subscription.', { subscription: 'required for webpush' });
        const s = body.subscription;
        store.setPushTarget(a.device.id, 'webpush', null, JSON.stringify({ endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } }));
      }
      return reply.code(204).send();
    });

    api.delete('/api/device/push', async (req, reply) => {
      const a = h.auth(req);
      store.setPushTarget(a.device.id, null, null, null);
      return reply.code(204).send();
    });
  });

  // ---------------------------------------------------------------- binary bodies

  await app.register(async (raw) => {
    raw.removeAllContentTypeParsers();
    raw.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    // Check the token before any body is read.
    raw.addHook('onRequest', async (req) => {
      h.auth(req);
    });

    raw.patch('/api/media/:id/:variant', { bodyLimit: CHUNK_BODY_LIMIT }, async (req, reply) => {
      const a = h.auth(req);
      const { id, variant } = req.params as { id: string; variant: string };
      const v = variantParam(variant);
      const header = String(req.headers['upload-offset'] ?? '');
      if (!/^\d+$/.test(header)) throw new ApiError(422, 'invalid', 'Upload-Offset header is required.', { 'Upload-Offset': 'must be a whole number' });
      const chunk = (req.body as Buffer | undefined) ?? Buffer.alloc(0);
      try {
        const m = media.owned(id, a.rider.id);
        const res = await media.append(m, v, Number(header), chunk, store.tunables(a.group).max_chunk_bytes);
        const status = v === 'preview' ? res.preview : res.original!;
        reply.header('Upload-Offset', String(status.offset));
        return res;
      } catch (err) { apiError(err); }
    });

    raw.patch('/api/motion/:id', { bodyLimit: CHUNK_BODY_LIMIT }, async (req, reply) => {
      const a = h.auth(req);
      const { id } = req.params as { id: string };
      if (!UUID.test(id)) throw new ApiError(404, 'not_found', 'No such motion file; declare it first.');
      const header = String(req.headers['upload-offset'] ?? '');
      if (!/^\d+$/.test(header)) throw new ApiError(422, 'invalid', 'Upload-Offset header is required.', { 'Upload-Offset': 'must be a whole number' });
      const chunk = (req.body as Buffer | undefined) ?? Buffer.alloc(0);
      try {
        const res = await ctx.motion.append(a.rider.id, id, Number(header), chunk, store.tunables(a.group).max_chunk_bytes);
        reply.header('Upload-Offset', String(res.offset));
        return res;
      } catch (err) { apiError(err); }
    });

    raw.post('/api/device/log', { bodyLimit: DEVICE_LOG_MAX_BYTES }, async (req, reply) => {
      const a = h.auth(req);
      const body = req.body as Buffer | undefined;
      if (!body?.length) throw new ApiError(422, 'invalid', 'Send the log as plain text.');
      const path = saveDeviceLog(ctx.cfg.dataDir, a.rider.name, a.device.id, body);
      req.log.info({ path, bytes: body.length }, 'device log saved');
      return reply.code(204).send();
    });

    raw.put('/api/me/avatar', { bodyLimit: AVATAR_BODY_LIMIT }, async (req) => {
      const a = h.auth(req);
      const body = req.body as Buffer | undefined;
      if (!body?.length) throw new ApiError(422, 'invalid', 'Send a JPEG, PNG or WebP image.');
      let path: string;
      try {
        path = await saveAvatar(avatarDir(ctx), a.rider.id, body);
      } catch {
        throw new ApiError(422, 'invalid', 'That image could not be read.');
      }
      const r = store.setAvatar(a.rider.id, path);
      const view = store.riderView(r);
      hub.broadcast(a.group.id, { type: 'rider', rider: view });
      return view;
    });

    raw.post('/api/import/fit', { bodyLimit: FIT_BODY_LIMIT }, async (req) => {
      const a = h.auth(req);
      const body = req.body as Buffer | undefined;
      if (!body?.length) throw new ApiError(422, 'invalid', 'Send the FIT file as the body.');
      try {
        return importFit(db, ctx.ingest, hub, a.rider, body, ctx.processor);
      } catch (err) { apiError(err); }
    });
  });
}

function avatarDir(ctx: Ctx): string {
  return join(ctx.cfg.dataDir, 'avatars');
}

/** Serves a file with single-range support (206) for video seeking. */
function sendRange(req: FastifyRequest, reply: FastifyReply, path: string, size: number): FastifyReply {
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m && (m[1] || m[2])) {
      let start: number, end: number;
      if (m[1]) {
        start = Number(m[1]);
        end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
      } else {
        const n = Number(m[2]);
        start = Math.max(0, size - n);
        end = size - 1;
      }
      if (start >= size || start > end) {
        reply.header('Content-Range', `bytes */${size}`);
        return reply.code(416).send();
      }
      reply.header('Content-Range', `bytes ${start}-${end}/${size}`);
      reply.header('Content-Length', String(end - start + 1));
      return reply.code(206).send(createReadStream(path, { start, end }));
    }
  }
  reply.header('Content-Length', String(size));
  return reply.code(200).send(createReadStream(path));
}
