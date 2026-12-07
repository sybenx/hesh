import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_PALETTE } from '../src/store.js';
import { IN, OUT, join, setup, type T } from './helpers.js';

let t: T;
let base: string;
beforeEach(async () => {
  t = await setup({ keepaliveMs: 150, processDebounceMs: 50, processMaxWaitMs: 200 });
  await t.app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(t.app.server.address() as { port: number }).port}`;
});
afterEach(async () => { await t.close(); });

/** SSE frames' data, read until [until] matches or time runs out. */
async function frames(headers: Record<string, string>, until: (d: any[]) => boolean, act?: () => Promise<void>, ms = 3000): Promise<any[]> {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/stream`, { headers, signal: ctrl.signal });
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  const out: any[] = [];
  let buf = '';
  let acted = false;
  const deadline = Date.now() + ms;
  try {
    while (Date.now() < deadline) {
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise<{ value: undefined; done: true }>((r) => setTimeout(() => r({ value: undefined, done: true }), deadline - Date.now())),
      ]);
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const f = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const line = f.split('\n').find((l) => l.startsWith('data: '));
        if (line) out.push(JSON.parse(line.slice(6)));
      }
      if (!acted && out.length && act) { acted = true; await act(); }
      if (until(out)) break;
    }
  } finally { ctrl.abort(); }
  return out;
}

const live = (auth: Record<string, string>, payload: object) => t.app.inject({ method: 'POST', url: '/api/live', headers: auth, payload });

describe('away (0.9.4)', () => {
  it('shows where a rider is after leaving only to the group, and stores no point', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    await live(a.auth, { t: Date.now() - 5000, batt: 80, state: 'riding', resort_id: t.resort.id, fix: { t: Date.now() - 5000, lat: IN.lat, lon: IN.lon } });
    const away = { t: Date.now() - 100, lat: OUT.lat, lon: OUT.lon, acc: 300 };
    const ping = () => live(a.auth, { t: Date.now(), batt: 79, state: 'stopped', reason: 'boundary', away });

    // A member's stream gets `away`, in the ping and in a fresh snapshot.
    const mine = await frames(a.auth, (d) => d.some((x) => x.type === 'ping'), async () => { expect((await ping()).statusCode).toBe(204); });
    expect(mine.find((x) => x.type === 'ping').ping.away).toMatchObject({ lat: OUT.lat, lon: OUT.lon });
    const snap = (await frames(a.auth, (d) => d.length > 0))[0];
    expect(snap.last_seen[0].away).toMatchObject({ lat: OUT.lat });

    // A watcher with no token never does.
    const theirs = await frames({}, (d) => d.some((x) => x.type === 'ping'), async () => { await ping(); });
    expect(theirs[0].last_seen[0].away).toBeUndefined();
    expect(theirs.find((x) => x.type === 'ping').ping.away).toBeUndefined();
    expect(theirs.find((x) => x.type === 'ping').ping.state).toBe('stopped');

    // Never a track point.
    const n = t.ctx.db.prepare('SELECT COUNT(*) AS n FROM points WHERE lat = ?').get(OUT.lat) as { n: number };
    expect(n.n).toBe(0);
  });

  it('keeps the dot through waiting checks and drops it on the last away ping or riding again', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const away = { t: Date.now() - 100, lat: OUT.lat, lon: OUT.lon };
    await live(a.auth, { t: Date.now(), batt: 79, state: 'waiting', away });
    const snapAway = async () => (await frames(a.auth, (d) => d.length > 0))[0].last_seen[0]?.away;
    expect(await snapAway()).toBeDefined();
    await live(a.auth, { t: Date.now(), batt: 79, state: 'waiting' });
    expect(await snapAway()).toBeDefined();
    await live(a.auth, { t: Date.now(), batt: 79, state: 'stopped', reason: 'boundary' });
    expect(await snapAway()).toBeUndefined();
    // Not taken alongside a riding fix, or from a user stop.
    await live(a.auth, { t: Date.now(), batt: 79, state: 'stopped', reason: 'user', away });
    expect(await snapAway()).toBeUndefined();
  });

  it('hides an old away position', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    await live(a.auth, { t: Date.now(), batt: 79, state: 'waiting', away: { t: Date.now(), lat: OUT.lat, lon: OUT.lon } });
    t.ctx.db.prepare('UPDATE last_seen SET away_at = ?').run(Date.now() - 31 * 60_000);
    expect((await frames(a.auth, (d) => d.length > 0))[0].last_seen[0]?.away).toBeUndefined();
  });
});

describe('scan to sign in (0.9.4)', () => {
  it('signs a browser in as the rider whose phone approved it, once', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const start = await t.app.inject({ method: 'POST', url: '/api/link' });
    expect(start.statusCode).toBe(200);
    const { code, secret, expires_at } = start.json();
    expect(expires_at).toBeGreaterThan(Date.now());
    const check = (s = secret) => t.app.inject({ method: 'POST', url: `/api/link/${code}/check`, payload: { secret: s } });

    expect((await check()).json()).toEqual({ state: 'waiting' });
    // The code alone (seen on screen) never collects the token.
    expect((await check('nope')).statusCode).toBe(404);
    // Approving needs a group member.
    expect((await t.app.inject({ method: 'POST', url: `/api/link/${code}/approve` })).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'POST', url: `/api/link/${code}/approve`, headers: a.auth })).statusCode).toBe(204);

    const done = (await check()).json();
    expect(done.state).toBe('done');
    expect(done.join.rider.id).toBe(a.rider.id);
    const me = await t.app.inject({ method: 'GET', url: '/api/me', headers: { authorization: `Bearer ${done.join.token}` } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ platform: 'web', rider: { id: a.rider.id } });
    // Used up.
    expect((await check()).statusCode).toBe(404);
  });

  it('refuses unknown codes', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    expect((await t.app.inject({ method: 'POST', url: '/api/link/AAAAAAAAAAAAAAAAAAAAAAAA/approve', headers: a.auth })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'POST', url: '/api/link/x/check', payload: { secret: 's' } })).statusCode).toBe(404);
  });
});
