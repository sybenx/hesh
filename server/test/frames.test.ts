import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join as pjoin } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FRAMES_FILE_MAX_BYTES } from '../src/device-log.js';
import { DEFAULT_PALETTE } from '../src/store.js';
import { join, setup, type T } from './helpers.js';

let t: T;
beforeEach(async () => { t = await setup(); });
afterEach(async () => { await t.close(); });

const report = (n = 1) => ({
  since: 1_000, until: 61_000, app: 'web abc / Hesh Android 0.4.9', ua: 'Mozilla/5.0', gpu: 'Adreno', screen: { w: 412, h: 915, dpr: 2.6 },
  views: Array.from({ length: n }, (_, i) => ({ view: `look=snow 3d=flat mode=live panel=none z=${13 + i}`, frames: 120, drawing_s: 3.2, buckets: [60, 30, 10, 10, 8, 2], worst_ms: 410, long_tasks: 3 })),
});
const send = (auth: Record<string, string> | undefined, body: unknown) =>
  t.app.inject({ method: 'POST', url: '/api/device/frames', headers: auth, payload: body as object });

describe('frame reports (0.9.14)', () => {
  it('appends one line per report to the rider\'s file, readable on the host', async () => {
    const a = await join(t, 'Ann Marie', DEFAULT_PALETTE[0]!);
    expect((await send(a.auth, report())).statusCode).toBe(204);
    expect((await send(a.auth, report(2))).statusCode).toBe(204);
    const dir = pjoin(t.cfg.dataDir, 'logs');
    expect(readdirSync(dir)).toEqual(['frames-Ann_Marie.jsonl']);
    const path = pjoin(dir, 'frames-Ann_Marie.jsonl');
    const lines = readFileSync(path, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatchObject({ rider: 'Ann Marie', device: a.device_id, app: 'web abc / Hesh Android 0.4.9' });
    expect(lines[1].views).toHaveLength(2);
    expect(statSync(path).mode & 0o777).toBe(0o644);
  });

  it('needs a token and a valid report', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]!);
    expect((await send(undefined, report())).statusCode).toBe(401);
    expect((await send(a.auth, { views: [] })).statusCode).toBe(422);
    const bad = report(); (bad.views[0] as { buckets: number[] }).buckets = [1, 2];
    expect((await send(a.auth, bad)).statusCode).toBe(422);
  });

  it('keeps only the newest part of the file, cut at a line', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]!);
    expect((await send(a.auth, report())).statusCode).toBe(204);
    const path = pjoin(t.cfg.dataDir, 'logs', 'frames-Ann.jsonl');
    writeFileSync(path, `${'{"old":true}\n'.repeat(Math.ceil(FRAMES_FILE_MAX_BYTES / 13) + 10)}`);
    expect((await send(a.auth, report())).statusCode).toBe(204);
    const text = readFileSync(path, 'utf8');
    expect(text.length).toBeLessThan(FRAMES_FILE_MAX_BYTES);
    const lines = text.trim().split('\n');
    for (const l of lines) JSON.parse(l);
    expect(JSON.parse(lines.at(-1)!).rider).toBe('Ann');
  });
});
