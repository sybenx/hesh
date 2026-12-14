import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StreamEvent } from '../src/contract.js';
import { DEFAULT_PALETTE } from '../src/store.js';
import { IN, join, ndjson, rode, setup, track, type T } from './helpers.js';

let t: T;
beforeEach(async () => { t = await setup(); });
afterEach(async () => { await t.close(); });

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const spec = (b: Buffer, mime = 'image/jpeg') => ({ bytes: b.length, mime, sha256: sha(b) });
type Rider = Awaited<ReturnType<typeof join>>;

function create(r: Rider, body: Record<string, unknown>) {
  return t.app.inject({ method: 'POST', url: '/api/media', headers: r.auth, payload: body });
}
function chunk(r: Rider, id: string, v: string, offset: number, data: Buffer) {
  return t.app.inject({ method: 'PATCH', url: `/api/media/${id}/${v}`, headers: { ...r.auth, 'upload-offset': String(offset), 'content-type': 'application/octet-stream' }, payload: data });
}
/** Registers and fully uploads a photo; returns its id and bytes. */
async function photo(r: Rider, opts: { taken_at?: number; lat?: number; lon?: number; original?: boolean; public?: boolean } = {}) {
  await rode(t, r, opts.taken_at ?? Date.now() - 60_000);
  const id = randomUUID();
  const preview = randomBytes(2000);
  const original = randomBytes(5000);
  const body: Record<string, unknown> = { id, kind: 'photo', taken_at: opts.taken_at ?? Date.now() - 60_000, preview: spec(preview), file_name: 'IMG_0001.JPG' };
  if (opts.original !== false) body.original = spec(original);
  if (opts.lat !== undefined) { body.lat = opts.lat; body.lon = opts.lon; }
  if (opts.public !== undefined) body.public = opts.public;
  expect((await create(r, body)).statusCode).toBe(200);
  expect((await chunk(r, id, 'preview', 0, preview)).statusCode).toBe(200);
  if (opts.original !== false) expect((await chunk(r, id, 'original', 0, original)).statusCode).toBe(200);
  return { id, preview, original };
}

/** A pretend stream connection that records what it is sent. */
function listen(riderId: string | null) {
  const frames: StreamEvent[] = [];
  const res = { writableEnded: false, write: (s: string) => { const d = s.split('\n').find((l) => l.startsWith('data: ')); if (d) frames.push(JSON.parse(d.slice(6))); return true; }, end: () => {} };
  t.ctx.hub.add({ res: res as never, groupId: t.group.id, riderId });
  return frames;
}

describe('media upload', () => {
  it('registers, resumes, checks offsets and sizes, and completes on the checksum', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    await rode(t, a);
    const id = randomUUID();
    const preview = randomBytes(3000);
    const body = { id, kind: 'photo', taken_at: Date.now() - 60_000, lat: IN.lat, lon: IN.lon, preview: spec(preview) };
    let res = await create(a, body);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ media: { id, position_source: 'exif', preview_url: null, original_url: null, public: true }, preview: { offset: 0, bytes: 3000, complete: false } });
    expect(res.json().original).toBeUndefined();

    let head = await t.app.inject({ method: 'HEAD', url: `/api/media/${id}/preview`, headers: a.auth });
    expect(head.statusCode).toBe(200);
    expect(head.headers['upload-offset']).toBe('0');
    expect((await t.app.inject({ method: 'HEAD', url: `/api/media/${id}/original`, headers: a.auth })).statusCode).toBe(404);

    res = await chunk(a, id, 'preview', 0, preview.subarray(0, 1000));
    expect(res.statusCode).toBe(200);
    expect(res.headers['upload-offset']).toBe('1000');
    res = await chunk(a, id, 'preview', 0, preview.subarray(0, 1000));
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('offset_mismatch');
    expect(res.headers['upload-offset']).toBe('1000');
    res = await chunk(a, id, 'preview', 1000, randomBytes(2001));
    expect(res.statusCode).toBe(413);
    expect((await chunk(a, id, 'preview', 1000, preview.subarray(1000, 2000))).headers['upload-offset']).toBe('2000');
    // Resume after a "restart": registering again reports the offset.
    res = await create(a, body);
    expect(res.json().preview).toEqual({ offset: 2000, bytes: 3000, complete: false });
    res = await chunk(a, id, 'preview', 2000, preview.subarray(2000));
    expect(res.json().preview.complete).toBe(true);
    expect(res.json().media.preview_url).toBe(`/api/media/${id}/preview`);

    // Original declared later, then a different declaration conflicts.
    const original = randomBytes(4000);
    res = await create(a, { ...body, original: spec(original, 'image/jpeg') });
    expect(res.json().original).toEqual({ offset: 0, bytes: 4000, complete: false });
    res = await create(a, { ...body, original: spec(randomBytes(4000)) });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('spec_conflict');
    res = await create(a, { ...body, preview: spec(randomBytes(3000)) });
    expect(res.statusCode).toBe(409);

    // A wrong file resets the variant to 0.
    res = await chunk(a, id, 'original', 0, randomBytes(4000));
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toBe('checksum_mismatch');
    head = await t.app.inject({ method: 'HEAD', url: `/api/media/${id}/original`, headers: a.auth });
    expect(head.headers['upload-offset']).toBe('0');
    res = await chunk(a, id, 'original', 0, original);
    expect(res.json().media.original_url).toBe(`/api/media/${id}/original`);
  });

  it('refuses items outside every trip, bad bodies, other riders and missing offsets', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    await rode(t, a);
    const b = await join(t, 'Bob', DEFAULT_PALETTE[1]);
    await rode(t, b);
    const p = randomBytes(100);
    let res = await create(a, { id: randomUUID(), kind: 'photo', taken_at: Date.now() - 40 * 86_400_000, preview: spec(p) });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toBe('outside_trip');
    res = await create(a, { id: randomUUID(), kind: 'gif', taken_at: Date.now(), preview: spec(p) });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toBe('invalid');
    expect((await t.app.inject({ method: 'POST', url: '/api/media', payload: {} })).statusCode).toBe(401);
    const id = randomUUID();
    await create(a, { id, kind: 'photo', taken_at: Date.now() - 1000, preview: spec(p) });
    expect((await chunk(b, id, 'preview', 0, p)).statusCode).toBe(404);
    expect((await create(b, { id, kind: 'photo', taken_at: Date.now() - 1000, preview: spec(p) })).statusCode).toBe(409);
    res = await t.app.inject({ method: 'PATCH', url: `/api/media/${id}/preview`, headers: { ...a.auth, 'content-type': 'application/octet-stream' }, payload: p });
    expect(res.statusCode).toBe(422);
    expect((await chunk(a, id, 'thumb', 0, p)).statusCode).toBe(404);
  });
});

describe('media added by hand', () => {
  it("goes on the group's day, with no place, when the rider recorded nothing that day", async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const b = await join(t, 'Bob', DEFAULT_PALETTE[1]);
    const p = randomBytes(100);
    await rode(t, a);
    const res = await create(b, { id: randomUUID(), kind: 'video', taken_at: Date.now() - 1000, preview: spec(p) });
    expect(res.statusCode).toBe(200);
    expect(res.json().media).toMatchObject({ trip_id: t.trip.id, lat: null, lon: null, position_source: 'none' });
  });
});

describe('media files', () => {
  it('serves public files with ranges, downloads and caching', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    await rode(t, a);
    const { id, original } = await photo(a);
    const url = `/api/media/${id}/original`;
    let res = await t.app.inject(url);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/jpeg');
    expect(res.headers['accept-ranges']).toBe('bytes');
    expect(res.rawPayload.equals(original)).toBe(true);
    res = await t.app.inject({ url, headers: { range: 'bytes=100-199' } });
    expect(res.statusCode).toBe(206);
    expect(res.headers['content-range']).toBe(`bytes 100-199/${original.length}`);
    expect(res.rawPayload.equals(original.subarray(100, 200))).toBe(true);
    res = await t.app.inject({ url, headers: { range: 'bytes=-10' } });
    expect(res.rawPayload.equals(original.subarray(original.length - 10))).toBe(true);
    res = await t.app.inject({ url, headers: { range: 'bytes=99999-' } });
    expect(res.statusCode).toBe(416);
    res = await t.app.inject(`${url}?download=1`);
    expect(res.headers['content-disposition']).toContain('IMG_0001.JPG');
    res = await t.app.inject({ url, headers: { 'if-none-match': `"${sha(original)}"` } });
    expect(res.statusCode).toBe(304);
    expect((await t.app.inject(`/api/media/${randomUUID()}/original`)).statusCode).toBe(404);
  });

  it('downloads under any file name', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    await rode(t, a);
    const id = randomUUID();
    const orig = randomBytes(300);
    await create(a, { id, kind: 'photo', taken_at: Date.now() - 1000, preview: spec(randomBytes(10)), original: spec(orig), file_name: 'Gipfel – Schnee ☃ 雪.JPG' });
    expect((await chunk(a, id, 'original', 0, orig)).statusCode).toBe(200);
    const res = await t.app.inject(`/api/media/${id}/original?download=1`);
    expect(res.statusCode).toBe(200);
    const cd = res.headers['content-disposition'] as string;
    expect(cd).toMatch(/^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''/);
    expect(decodeURIComponent(cd.split("UTF-8''")[1])).toBe('Gipfel – Schnee ☃ 雪.JPG');
  });

  it('treats a repeated query key as its first value', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    await rode(t, a);
    const { id } = await photo(a, { public: false });
    const url = (await t.app.inject({ url: `/api/trips/${t.trip.id}/days/${t.today}`, headers: a.auth })).json().media[0].preview_url as string;
    expect((await t.app.inject(`${url}&sig=nope`)).statusCode).toBe(200);
    expect((await t.app.inject(`/api/media/${id}/preview?sig=nope&sig=${url.split('sig=')[1]}`)).statusCode).toBe(404);
    expect((await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}/media.zip?sig=a&sig=b`)).statusCode).toBe(404);
    expect((await t.app.inject('/api/group/riders?code=a&code=b')).statusCode).toBe(403);
  });

  it('clears uploads left unfinished for days', async () => {
    const { existsSync } = await import('node:fs');
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    await rode(t, a);
    const half = randomUUID();
    const p = randomBytes(1000);
    await create(a, { id: half, kind: 'photo', taken_at: Date.now() - 1000, preview: spec(p) });
    await chunk(a, half, 'preview', 0, p.subarray(0, 500));
    const done = await photo(a, { original: false });
    const orig = randomBytes(800);
    await create(a, { id: done.id, kind: 'photo', taken_at: Date.now() - 60_000, preview: spec(done.preview), file_name: 'IMG_0001.JPG', original: spec(orig) });
    await chunk(a, done.id, 'original', 0, orig.subarray(0, 400));
    const fresh = randomUUID();
    await create(a, { id: fresh, kind: 'photo', taken_at: Date.now() - 1000, preview: spec(p) });

    expect(t.ctx.media.sweepIncomplete(3 * 86_400_000)).toEqual({ removed: 0, reset: 0 });
    t.ctx.db.prepare('UPDATE media SET created_at = ? WHERE id IN (?, ?)').run(Date.now() - 4 * 86_400_000, half, done.id);
    expect(t.ctx.media.sweepIncomplete(3 * 86_400_000)).toEqual({ removed: 1, reset: 1 });
    expect(t.ctx.media.get(half)).toBeUndefined();
    expect(existsSync(t.ctx.media.path(half, 'preview'))).toBe(false);
    expect(t.ctx.media.get(done.id)?.original_offset).toBe(0);
    expect(t.ctx.media.get(fresh)).toBeDefined();
    // The phone resumes the original from 0.
    expect((await chunk(a, done.id, 'original', 0, orig)).json().original.complete).toBe(true);
  });

  it('refuses new photos and videos when the disk is nearly full, but lets started ones go on', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    await rode(t, a);
    const id = randomUUID();
    const p = randomBytes(100);
    const body = { id, kind: 'photo', taken_at: Date.now() - 1000, preview: spec(p) };
    expect((await create(a, body)).statusCode).toBe(200);
    t.ctx.media.minFreeBytes = Number.MAX_SAFE_INTEGER;
    const res = await create(a, { ...body, id: randomUUID() });
    expect(res.statusCode).toBe(507);
    expect(res.json().error).toBe('server_error');
    expect((await create(a, body)).statusCode).toBe(200);
    expect((await chunk(a, id, 'preview', 0, p)).statusCode).toBe(200);
  });

  it('never serves a stored file as a page', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    await rode(t, a);
    const id = randomUUID();
    const html = Buffer.from('<script>alert(1)</script>');
    await create(a, { id, kind: 'photo', taken_at: Date.now() - 1000, preview: spec(html, 'text/html') });
    await chunk(a, id, 'preview', 0, html);
    const res = await t.app.inject(`/api/media/${id}/preview`);
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['content-disposition']).toContain('attachment');
  });

  it('signs private items, hides them from viewers without the code, and tops up removals', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    await rode(t, a);
    const b = await join(t, 'Bob', DEFAULT_PALETTE[1]);
    await rode(t, b);
    const { id } = await photo(a);
    const dayUrl = `/api/trips/${t.trip.id}/days/${t.today}`;
    const open = listen(null);
    const member = listen(b.rider.id);
    let day = (await t.app.inject(dayUrl)).json();
    expect(day.media.map((m: { id: string }) => m.id)).toEqual([id]);
    expect(day.media_zip_url).toBe(`/api/trips/${t.trip.id}/days/${t.today}/media.zip`);
    const cursor = day.cursor;

    // Ann makes her media private.
    await t.app.inject({ method: 'PATCH', url: '/api/me', headers: a.auth, payload: { media_public: false } });
    expect(open.find((e) => e.type === 'media_removed')?.media_id).toBe(id);
    const seen = member.find((e) => e.type === 'media');
    expect(seen?.media?.public).toBe(false);
    expect(seen?.media?.preview_url).toMatch(/\?sig=/);

    day = (await t.app.inject(dayUrl)).json();
    expect(day.media).toEqual([]);
    expect(day.media_zip_url).toBeNull();
    const top = (await t.app.inject(`${dayUrl}?since=${cursor}`)).json();
    expect(top.removed_media).toEqual([id]);
    const withToken = (await t.app.inject({ url: dayUrl, headers: b.auth })).json();
    const m = withToken.media[0];
    expect(m.preview_url).toMatch(/^\/api\/media\/.+\/preview\?sig=/);
    expect(withToken.media_zip_url).toMatch(/media\.zip\?sig=/);

    expect((await t.app.inject(`/api/media/${id}/preview`)).statusCode).toBe(404);
    expect((await t.app.inject(m.preview_url)).statusCode).toBe(200);
    expect((await t.app.inject(`${m.preview_url}x`)).statusCode).toBe(404);
    expect((await t.app.inject({ url: `/api/media/${id}/preview`, headers: b.auth })).statusCode).toBe(200);

    // One item public again; then the rider setting clears that choice.
    expect((await t.app.inject({ method: 'PATCH', url: `/api/media/${id}`, headers: b.auth, payload: { public: true } })).statusCode).toBe(403);
    let res = await t.app.inject({ method: 'PATCH', url: `/api/media/${id}`, headers: a.auth, payload: { public: true } });
    expect(res.json()).toMatchObject({ id, public: true, preview_url: `/api/media/${id}/preview` });
    expect((await t.app.inject(dayUrl)).json().media).toHaveLength(1);
    await t.app.inject({ method: 'PATCH', url: '/api/me', headers: a.auth, payload: { media_public: false } });
    expect((await t.app.inject(dayUrl)).json().media).toHaveLength(0);

    // Delete: owner only.
    expect((await t.app.inject({ method: 'DELETE', url: `/api/media/${id}`, headers: b.auth })).statusCode).toBe(403);
    res = await t.app.inject({ method: 'DELETE', url: `/api/media/${id}`, headers: a.auth });
    expect(res.statusCode).toBe(204);
    expect(member.filter((e) => e.type === 'media_removed').map((e) => e.media_id)).toContain(id);
    expect((await t.app.inject({ url: dayUrl, headers: b.auth })).json().media).toEqual([]);
    expect((await t.app.inject({ url: `/api/media/${id}/preview`, headers: b.auth })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'DELETE', url: `/api/media/${id}`, headers: a.auth })).statusCode).toBe(404);
  });

  it('streams the day zip by visibility', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    await rode(t, a);
    const b = await join(t, 'Bob', DEFAULT_PALETTE[1]);
    await rode(t, b);
    const pub = await photo(a);
    const priv = await photo(b, { public: false });
    await photo(a, { original: false }); // preview only: not in the zip
    const zipUrl = `/api/trips/${t.trip.id}/days/${t.today}/media.zip`;
    let res = await t.app.inject(zipUrl);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/zip');
    expect(res.rawPayload.subarray(0, 2).toString()).toBe('PK');
    expect(res.rawPayload.includes(pub.original)).toBe(true);
    expect(res.rawPayload.includes(priv.original)).toBe(false);
    expect(res.rawPayload.toString('latin1')).toContain('Ann IMG_0001.JPG');
    const signed = (await t.app.inject({ url: `/api/trips/${t.trip.id}/days/${t.today}`, headers: a.auth })).json().media_zip_url;
    res = await t.app.inject(signed);
    expect(res.rawPayload.includes(priv.original)).toBe(true);
    expect((await t.app.inject(`/api/trips/${t.trip.id}/days/2020-01-01/media.zip`)).statusCode).toBe(404);
  });

  it("lists and zips one rider's photos for the whole trip (0.9.28)", async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    await rode(t, a);
    const b = await join(t, 'Bob', DEFAULT_PALETTE[1]);
    await rode(t, b);
    const older = await photo(a, { taken_at: Date.now() - 86_400_000 - 60_000 });
    const priv = await photo(a, { public: false });
    const bobs = await photo(b);
    const pending = await photo(a, { original: false });
    const list = `/api/trips/${t.trip.id}/media?rider=${a.rider.id}`;

    // Someone watching sees Ann's public items; the group sees all of hers, oldest first.
    let res = (await t.app.inject(list)).json();
    expect(res.media.map((m: { id: string }) => m.id)).toEqual([older.id, pending.id]);
    expect(res.zip_url).toBe(`/api/trips/${t.trip.id}/media.zip?rider=${a.rider.id}`);
    res = (await t.app.inject({ url: list, headers: b.auth })).json();
    expect(res.media.map((m: { id: string }) => m.id)).toContain(priv.id);
    expect(res.media.map((m: { id: string }) => m.id)).not.toContain(bobs.id);
    expect(res.media[0].id).toBe(older.id);
    expect(res.zip_url).toMatch(/media\.zip\?rider=.+&sig=/);

    let zip = await t.app.inject(res.zip_url);
    expect(zip.statusCode).toBe(200);
    expect(zip.rawPayload.includes(older.original)).toBe(true);
    expect(zip.rawPayload.includes(priv.original)).toBe(true);
    expect(zip.rawPayload.includes(bobs.original)).toBe(false);
    expect(zip.headers['content-disposition']).toContain('Hesh Ann');
    // Without the signature, only the public ones.
    zip = await t.app.inject(`/api/trips/${t.trip.id}/media.zip?rider=${a.rider.id}`);
    expect(zip.rawPayload.includes(older.original)).toBe(true);
    expect(zip.rawPayload.includes(priv.original)).toBe(false);
    // A signature for Ann does not open Bob's private items.
    expect((await t.app.inject(`/api/trips/${t.trip.id}/media.zip?rider=${b.rider.id}&sig=${res.zip_url.split('sig=')[1]}`)).rawPayload.includes(bobs.original)).toBe(true);
    expect((await t.app.inject(`/api/trips/${randomUUID()}/media`)).statusCode).toBe(404);
    expect((await t.app.inject(`/api/trips/${t.trip.id}/media?rider=${randomUUID()}`)).json()).toEqual({ media: [], zip_url: null });
  });

  it('leaves out originals missing on disk and survives a broken file', async () => {
    const { mkdirSync, rmSync } = await import('node:fs');
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    await rode(t, a);
    const keep = await photo(a);
    const gone = await photo(a);
    rmSync(t.ctx.media.path(gone.id, 'original'));
    const zipUrl = `/api/trips/${t.trip.id}/days/${t.today}/media.zip`;
    let res = await t.app.inject(zipUrl);
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.includes(keep.original)).toBe(true);

    // A path that is not a file: the zip fails, the server keeps going.
    rmSync(t.ctx.media.path(keep.id, 'original'));
    mkdirSync(t.ctx.media.path(keep.id, 'original'));
    try { await t.app.inject(zipUrl); } catch { /* the download is cut off */ }
    expect((await t.app.inject('/api/health')).statusCode).toBe(200);

    rmSync(t.ctx.media.path(keep.id, 'original'), { recursive: true });
    res = await t.app.inject(zipUrl);
    expect(res.statusCode).toBe(404);
  });
});

describe('media position', () => {
  it('uses EXIF, else the track, and places items once a late track arrives', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    await rode(t, a);
    const pts = track(20);
    const taken = pts[10].t + 500;
    const early = await photo(a, { taken_at: taken });
    let m = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json().media[0];
    expect(m).toMatchObject({ position_source: 'none', lat: null, lon: null });
    const frames = listen(null);

    await t.app.inject({ method: 'POST', url: '/api/points/batch', payload: ndjson(pts), headers: { ...a.auth, 'content-encoding': 'gzip', 'x-batch-id': randomUUID() } });
    t.ctx.processor.flush();
    m = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json().media.find((x: { id: string }) => x.id === early.id);
    expect(m.position_source).toBe('track');
    expect(m.lat).toBeCloseTo((pts[10].lat + pts[11].lat) / 2, 6);
    expect(frames.some((e) => e.type === 'media' && e.media?.id === early.id)).toBe(true);

    const later = await photo(a, { taken_at: pts[5].t });
    const exif = await photo(a, { taken_at: pts[5].t, lat: 45.001, lon: -30.001 });
    const day = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json();
    const byId = new Map(day.media.map((x: { id: string }) => [x.id, x]));
    expect(byId.get(later.id)).toMatchObject({ position_source: 'track', lat: pts[5].lat });
    expect(byId.get(exif.id)).toMatchObject({ position_source: 'exif', lat: 45.001 });

    // EXIF in a resort nobody rode that day: filed on the rider's own trip, placed from the track.
    const { createResort } = await import('../src/packages.js');
    createResort(t.ctx.store, t.cfg.packagesDir, { name: 'North Peak', timezone: 'America/Denver', liftsClose: '16:00', bufferM: 200 },
      { type: 'Polygon', coordinates: [[[-30.02, 45.1], [-29.98, 45.1], [-29.98, 45.13], [-30.02, 45.13], [-30.02, 45.1]]] });
    const north = await photo(a, { taken_at: pts[5].t, lat: 45.11, lon: -30.0 });
    const placed = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json().media.find((x: { id: string }) => x.id === north.id);
    expect(placed).toMatchObject({ trip_id: t.trip.id, position_source: 'track', lat: pts[5].lat });

    // EXIF from outside the boundary is not used: the track places it instead, or nothing.
    const away = await photo(a, { taken_at: pts[5].t, lat: 45.5, lon: -30.5 });
    const awayNoTrack = await photo(a, { taken_at: pts[0].t - 3_600_000, lat: 45.5, lon: -30.5 });
    const day2 = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json();
    const byId2 = new Map(day2.media.map((x: { id: string }) => [x.id, x]));
    expect(byId2.get(away.id)).toMatchObject({ position_source: 'track', lat: pts[5].lat });
    expect(byId2.get(awayNoTrack.id)).toMatchObject({ position_source: 'none', lat: null, lon: null });
  });
});
