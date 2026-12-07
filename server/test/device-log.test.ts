import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join as pjoin } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_PALETTE } from '../src/store.js';
import { join, setup, type T } from './helpers.js';

let t: T;
beforeEach(async () => { t = await setup(); });
afterEach(async () => { await t.close(); });

const send = (auth: Record<string, string> | undefined, body: string | Buffer) =>
  t.app.inject({ method: 'POST', url: '/api/device/log', headers: { ...(auth ?? {}), 'content-type': 'text/plain; charset=utf-8' }, payload: body });

describe('device log (0.9.12)', () => {
  it('keeps the latest log per device as a file anyone on the host can read', async () => {
    const a = await join(t, 'Ann Marie', DEFAULT_PALETTE[0]!);
    expect((await send(a.auth, 'Hesh 0.4.8\nfirst\n')).statusCode).toBe(204);
    expect((await send(a.auth, 'Hesh 0.4.8\nsecond\n')).statusCode).toBe(204);
    const dir = pjoin(t.cfg.dataDir, 'logs');
    const files = readdirSync(dir);
    expect(files).toEqual([`Ann_Marie-${a.device_id}.txt`]);
    const path = pjoin(dir, files[0]!);
    expect(readFileSync(path, 'utf8')).toBe('Hesh 0.4.8\nsecond\n');
    expect(statSync(path).mode & 0o777).toBe(0o644);
  });

  it('needs a token and a body, and refuses one over 512 KiB', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]!);
    expect((await send(undefined, 'x')).statusCode).toBe(401);
    expect((await send(a.auth, '')).statusCode).toBe(422);
    const big = await send(a.auth, Buffer.alloc(512 * 1024 + 1, 'x'));
    expect(big.statusCode).toBe(413);
    expect(big.json().error).toBe('too_large');
    expect((await send(a.auth, Buffer.alloc(512 * 1024, 'x'))).statusCode).toBe(204);
  });
});
