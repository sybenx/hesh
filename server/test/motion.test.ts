import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join as pjoin } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_PALETTE } from '../src/store.js';
import { localDate } from '../src/time.js';
import { MOTION_INCOMPLETE_MAX_AGE_MS } from '../src/motion.js';
import { join, setup, TZ, type T } from './helpers.js';

let t: T;
beforeEach(async () => { t = await setup(); });
afterEach(async () => { await t.close(); });

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** A small file shaped like a phone's: the magic, a header, a few records, gzipped. */
function motionFile(records = 200): Buffer {
  const head = Buffer.from(JSON.stringify({ format: 'hesh-motion', version: 1, t0: 1_765_000_000_000 }));
  const parts = [Buffer.from('HESHMOT1'), Buffer.alloc(4), head];
  parts[1]!.writeUInt32LE(head.length);
  for (let i = 0; i < records; i++) {
    const r = Buffer.alloc(11);
    r.writeUInt8(1, 0);
    r.writeUInt32LE(i * 200, 1);
    r.writeInt16LE(i % 100, 5);
    r.writeInt16LE(-i % 100, 7);
    r.writeInt16LE(4000, 9);
    parts.push(r);
  }
  return gzipSync(Buffer.concat(parts));
}

const declare = (auth: Record<string, string> | undefined, body: Record<string, unknown>) =>
  t.app.inject({ method: 'POST', url: '/api/motion', headers: auth, payload: body });

const patch = (auth: Record<string, string> | undefined, id: string, offset: number, body: Buffer) =>
  t.app.inject({ method: 'PATCH', url: `/api/motion/${id}`, headers: { ...(auth ?? {}), 'content-type': 'application/octet-stream', 'upload-offset': String(offset) }, payload: body });

// 2026-12-07 16:05:00 UTC, 09:05 in Denver.
const START = Date.UTC(2026, 11, 7, 16, 5, 0);

describe('raw motion files (0.9.16)', () => {
  it('takes a file in chunks and files it per rider, device and resort date, readable on the host', async () => {
    const a = await join(t, 'Ann Marie', DEFAULT_PALETTE[0]!);
    t.ctx.store.setTunables(t.group.id, { max_chunk_bytes: 1000 });
    const file = motionFile();
    expect(file.length).toBeGreaterThan(1000);
    const id = randomUUID();
    const d = await declare(a.auth, { id, start: START, end: START + 300_000, bytes: file.length, sha256: sha(file), resort_id: t.resort.id });
    expect(d.statusCode).toBe(200);
    expect(d.json()).toEqual({ id, offset: 0, bytes: file.length, complete: false });

    let offset = 0;
    while (offset < file.length) {
      const r = await patch(a.auth, id, offset, file.subarray(offset, offset + 1000));
      expect(r.statusCode).toBe(200);
      offset = Number(r.headers['upload-offset']);
    }
    expect(offset).toBe(file.length);

    const date = localDate(START, TZ);
    const dir = pjoin(t.cfg.dataDir, 'motion', 'Ann_Marie', a.device_id, date);
    const files = readdirSync(dir);
    expect(files).toEqual([`20261207T160500Z_${id.slice(0, 8)}.hmot.gz`]);
    const path = pjoin(dir, files[0]!);
    expect(readFileSync(path).equals(file)).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o644);
    for (const p of [pjoin(t.cfg.dataDir, 'motion'), pjoin(t.cfg.dataDir, 'motion', 'Ann_Marie'), pjoin(t.cfg.dataDir, 'motion', 'Ann_Marie', a.device_id), dir]) {
      expect(statSync(p).mode & 0o777).toBe(0o755);
    }
    const readme = pjoin(t.cfg.dataDir, 'motion', 'README.md');
    expect(readFileSync(readme, 'utf8')).toContain('HESHMOT1');
    expect(statSync(readme).mode & 0o777).toBe(0o644);
    // Nothing left on its way.
    expect(readdirSync(pjoin(t.cfg.dataDir, 'motion', '.incoming')).filter((f) => !f.endsWith('.done.json'))).toEqual([]);
  });

  it('resumes: a repeat declare says how much it has, a wrong offset gets the right one, a finished file stays finished', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]!);
    const file = motionFile();
    const id = randomUUID();
    const body = { id, start: START, bytes: file.length, sha256: sha(file) };
    await declare(a.auth, body);
    expect((await patch(a.auth, id, 0, file.subarray(0, 500))).json()).toMatchObject({ offset: 500, complete: false });
    // The phone restarted: ask again.
    expect((await declare(a.auth, body)).json()).toEqual({ id, offset: 500, bytes: file.length, complete: false });
    const wrong = await patch(a.auth, id, 0, file.subarray(0, 500));
    expect(wrong.statusCode).toBe(409);
    expect(wrong.json().error).toBe('offset_mismatch');
    expect(wrong.headers['upload-offset']).toBe('500');
    const rest = await patch(a.auth, id, 500, file.subarray(500));
    expect(rest.json()).toEqual({ id, offset: file.length, bytes: file.length, complete: true });
    // A late retry of either step is answered as complete.
    expect((await declare(a.auth, body)).json()).toEqual({ id, offset: file.length, bytes: file.length, complete: true });
    expect((await patch(a.auth, id, file.length, Buffer.alloc(0))).json()).toMatchObject({ complete: true });
    // The same id declared differently is refused.
    const other = await declare(a.auth, { ...body, sha256: 'a'.repeat(64) });
    expect(other.statusCode).toBe(409);
    expect(other.json().error).toBe('spec_conflict');
  });

  it('resets a file whose bytes do not match its sha256', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]!);
    const file = motionFile();
    const id = randomUUID();
    await declare(a.auth, { id, start: START, bytes: file.length, sha256: 'b'.repeat(64) });
    const r = await patch(a.auth, id, 0, file);
    expect(r.statusCode).toBe(422);
    expect(r.json().error).toBe('checksum_mismatch');
    expect(r.headers['upload-offset']).toBe('0');
    expect((await declare(a.auth, { id, start: START, bytes: file.length, sha256: 'b'.repeat(64) })).json().offset).toBe(0);
  });

  it('only the rider who declared a file may send it, and both steps need a token', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]!);
    const b = await join(t, 'Bob', DEFAULT_PALETTE[1]!);
    const file = motionFile();
    const id = randomUUID();
    expect((await declare(undefined, { id, start: START, bytes: file.length, sha256: sha(file) })).statusCode).toBe(401);
    await declare(a.auth, { id, start: START, bytes: file.length, sha256: sha(file) });
    expect((await patch(b.auth, id, 0, file)).statusCode).toBe(404);
    expect((await patch(undefined, id, 0, file)).statusCode).toBe(401);
    expect((await patch(a.auth, randomUUID(), 0, file)).statusCode).toBe(404);
    expect((await declare(a.auth, { id: randomUUID(), start: START, bytes: 0, sha256: sha(file) })).statusCode).toBe(422);
  });

  it('files by UTC date without a known resort', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]!);
    const file = motionFile(10);
    const id = randomUUID();
    // 03:00 UTC on the 8th is still the 7th in Denver; with no resort it goes under the 8th.
    const start = Date.UTC(2026, 11, 8, 3, 0, 0);
    await declare(a.auth, { id, start, bytes: file.length, sha256: sha(file), resort_id: randomUUID() });
    await patch(a.auth, id, 0, file);
    expect(existsSync(pjoin(t.cfg.dataDir, 'motion', 'Ann', a.device_id, '2026-12-08'))).toBe(true);
  });

  it('caps each device per date: past the cap a file is refused for good (413), another date still goes', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]!);
    const file = motionFile();
    t.ctx.motion.limits.dayMaxBytes = file.length * 2 + 10;
    const send = async (start: number) => {
      const id = randomUUID();
      const d = await declare(a.auth, { id, start, bytes: file.length, sha256: sha(file), resort_id: t.resort.id });
      if (d.statusCode !== 200) return d;
      return patch(a.auth, id, 0, file);
    };
    expect((await send(START)).statusCode).toBe(200);
    // Declared but not yet sent counts too.
    const pending = randomUUID();
    expect((await declare(a.auth, { id: pending, start: START + 1000, bytes: file.length, sha256: sha(file), resort_id: t.resort.id })).statusCode).toBe(200);
    const full = await send(START + 2000);
    expect(full.statusCode).toBe(413);
    expect(full.json().error).toBe('too_large');
    // The next day has its own cap.
    expect((await send(START + 86_400_000)).statusCode).toBe(200);
  });

  it('refuses for now (507) when the disk is short or the motion folder is full', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]!);
    const file = motionFile();
    t.ctx.motion.limits.minFreeBytes = 1000;
    t.ctx.motion.freeBytes = () => 500;
    const r = await declare(a.auth, { id: randomUUID(), start: START, bytes: file.length, sha256: sha(file) });
    expect(r.statusCode).toBe(507);
    expect(r.json().error).toBe('server_error');
    t.ctx.motion.freeBytes = () => 10 ** 12;
    t.ctx.motion.limits.maxBytes = file.length + 1;
    const id = randomUUID();
    expect((await declare(a.auth, { id, start: START, bytes: file.length, sha256: sha(file) })).statusCode).toBe(200);
    expect((await patch(a.auth, id, 0, file)).statusCode).toBe(200);
    expect((await declare(a.auth, { id: randomUUID(), start: START + 1, bytes: file.length, sha256: sha(file) })).statusCode).toBe(507);
  });

  it('clears unfinished uploads after a week', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]!);
    const file = motionFile();
    const id = randomUUID();
    await declare(a.auth, { id, start: START, bytes: file.length, sha256: sha(file) });
    await patch(a.auth, id, 0, file.subarray(0, 100));
    const incoming = pjoin(t.cfg.dataDir, 'motion', '.incoming');
    expect(readdirSync(incoming).sort()).toEqual([`${id}.json`, `${id}.part`]);
    expect(t.ctx.motion.sweep(Date.now()).removed).toBe(0);
    expect(t.ctx.motion.sweep(Date.now() + MOTION_INCOMPLETE_MAX_AGE_MS + 1000).removed).toBe(1);
    expect(readdirSync(incoming)).toEqual([]);
    // A stray part with no declaration goes too.
    writeFileSync(pjoin(incoming, `${randomUUID()}.part`), 'x');
    t.ctx.motion.sweep();
    expect(readdirSync(incoming)).toEqual([]);
  });

  it('reads each finished file for hard jolts (wrecks, 0.9.23), and catches up on files sent before', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]!);
    // 1 g at rest, then 12 g at +2 s and 8 g 0.5 s later (one jolt), and 6 g at +5 s (another).
    const head = Buffer.from(JSON.stringify({ format: 'hesh-motion', version: 1, t0: START, accel: { hz: 50, scale: 0.01 }, records: { 1: 11 } }));
    const rec = (ms: number, z: number) => { const r = Buffer.alloc(11); r.writeUInt8(1, 0); r.writeInt32LE(ms * 10, 1); r.writeInt16LE(z, 9); return r; };
    const body = [rec(0, 981), rec(2000, 11772), rec(2500, 7848), rec(5000, 5886), rec(6000, 981)];
    const pre = Buffer.concat([Buffer.from('HESHMOT1'), Buffer.alloc(4), head]);
    pre.writeUInt32LE(head.length, 8);
    // Two gzip members, as the phones write them.
    const file = Buffer.concat([gzipSync(Buffer.concat([pre, ...body.slice(0, 2)])), gzipSync(Buffer.concat(body.slice(2)))]);
    const id = randomUUID();
    await declare(a.auth, { id, start: START, bytes: file.length, sha256: sha(file), resort_id: t.resort.id });
    expect((await patch(a.auth, id, 0, file)).statusCode).toBe(200);
    const jolts = () => t.ctx.db.prepare('SELECT t, peak FROM motion_jolts WHERE rider_id = ? ORDER BY t').all(a.rider.id);
    expect(jolts()).toEqual([{ t: START + 2000, peak: 117.7 }, { t: START + 5000, peak: 58.9 }]);
    // A file sent before wrecks were looked for is read on the next start, once.
    t.ctx.db.prepare('DELETE FROM motion_jolts').run();
    t.ctx.db.prepare('DELETE FROM motion_scans').run();
    expect(await t.ctx.wrecks.catchUp()).toBe(1);
    expect(jolts()).toHaveLength(2);
    expect(await t.ctx.wrecks.catchUp()).toBe(0);
  });
});
