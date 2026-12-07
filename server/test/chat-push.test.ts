import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StreamEvent } from '../src/contract.js';
import { defaultTransport, TargetGone } from '../src/push.js';
import { DEFAULT_PALETTE } from '../src/store.js';
import { IN, join, rode, setup, type T } from './helpers.js';

let t: T;
beforeEach(async () => { t = await setup(); });
afterEach(async () => { await t.close(); });

type Rider = Awaited<ReturnType<typeof join>>;
const say = (r: Rider, text: string, at = Date.now(), id = randomUUID()) =>
  t.app.inject({ method: 'POST', url: '/api/messages', headers: r.auth, payload: { id, t: at, text } });
const ping = (r: Rider, state: 'riding' | 'paused' | 'stopped') =>
  t.app.inject({ method: 'POST', url: '/api/live', headers: r.auth, payload: { t: Date.now(), batt: 80, state, ...(state === 'riding' ? { fix: { t: Date.now() - 500, lat: IN.lat, lon: IN.lon } } : {}) } });
const sub = (n: string) => ({ kind: 'webpush', subscription: { endpoint: `https://push.example.com/${n}`, keys: { p256dh: 'BNc', auth: 'x' } } });

function listen() {
  const frames: StreamEvent[] = [];
  const res = { writableEnded: false, write: (s: string) => { const d = s.split('\n').find((l) => l.startsWith('data: ')); if (d) frames.push(JSON.parse(d.slice(6))); return true; }, end: () => {} };
  t.ctx.hub.add({ res: res as never, groupId: t.group.id, riderId: null });
  return frames;
}

describe('messages', () => {
  it('stores messages once, in or out of a trip, and lists them newest first', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const frames = listen();
    const id = randomUUID();
    // Nobody has ridden yet today: no trip to file under.
    t.ctx.db.prepare('DELETE FROM trip_days').run();
    const before = await say(a, 'Leaving the house', Date.now() - 5000);
    expect(before.json().trip_id).toBeNull();
    await rode(t, a);
    const now = Date.now() - 1000;
    let res = await say(a, 'Lunch at the top?', now, id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id, rider_id: a.rider.id, t: now, text: 'Lunch at the top?', trip_id: t.trip.id });
    res = await say(a, 'changed on retry', now, id);
    expect(res.json().text).toBe('Lunch at the top?');
    expect(frames.filter((e) => e.type === 'message' && e.message?.id === id)).toHaveLength(1);
    const old = Date.now() - 30 * 86_400_000;
    res = await say(a, 'Who is in for next year?', old);
    expect(res.json().trip_id).toBeNull();
    await say(a, 'third', now + 500);

    let list = (await t.app.inject('/api/messages')).json().messages;
    expect(list.map((m: { text: string }) => m.text)).toEqual(['third', 'Lunch at the top?', 'Leaving the house', 'Who is in for next year?']);
    list = (await t.app.inject(`/api/messages?before=${now + 500}&limit=1`)).json().messages;
    expect(list.map((m: { text: string }) => m.text)).toEqual(['Lunch at the top?']);
    expect((await t.app.inject(`/api/messages?group=${randomUUID()}`)).json()).toEqual({ messages: [] });

    const day = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json();
    expect(day.messages.map((m: { text: string }) => m.text)).toEqual(['Lunch at the top?', 'third']);

    // Someone who did not ride today (chatting from the lodge) lands on the group's trip.
    const c = await join(t, 'Cat', DEFAULT_PALETTE[2]);
    expect((await say(c, 'Hot chocolate at the base?', now + 1000)).json().trip_id).toBe(t.trip.id);

    expect((await say(a, '   ')).statusCode).toBe(422);
    expect((await say(a, 'x'.repeat(2001))).statusCode).toBe(422);
    expect((await t.app.inject({ method: 'POST', url: '/api/messages', payload: { id: randomUUID(), t: 1, text: 'hi' } })).statusCode).toBe(401);
  });
});

describe('push', () => {
  it('serves the VAPID key and saves and clears targets', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const key = (await t.app.inject('/api/push/vapid-key')).json().public_key;
    expect(key).toMatch(/^[A-Za-z0-9_-]{80,}$/);
    expect((await t.app.inject('/api/push/vapid-key')).json().public_key).toBe(key);
    let res = await t.app.inject({ method: 'PUT', url: '/api/device/push', headers: a.auth, payload: { kind: 'fcm' } });
    expect(res.statusCode).toBe(422);
    res = await t.app.inject({ method: 'PUT', url: '/api/device/push', headers: a.auth, payload: { kind: 'webpush' } });
    expect(res.statusCode).toBe(422);
    res = await t.app.inject({ method: 'PUT', url: '/api/device/push', headers: a.auth, payload: { kind: 'fcm', token: 'tok' } });
    expect(res.statusCode).toBe(204);
    res = await t.app.inject({ method: 'PUT', url: '/api/device/push', headers: a.auth, payload: sub('a') });
    expect(res.statusCode).toBe(204);
    expect(t.ctx.db.prepare('SELECT push_kind FROM devices WHERE id = ?').get(a.device_id)).toEqual({ push_kind: 'webpush' });
    res = await t.app.inject({ method: 'DELETE', url: '/api/device/push', headers: a.auth });
    expect(res.statusCode).toBe(204);
    expect(t.ctx.db.prepare('SELECT push_kind FROM devices WHERE id = ?').get(a.device_id)).toEqual({ push_kind: null });
    expect((await t.app.inject({ method: 'DELETE', url: '/api/device/push' })).statusCode).toBe(401);
  });

  it('pushes chat to everyone else, holding it for riders until they pause, stop or go quiet', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const b = await join(t, 'Bob', DEFAULT_PALETTE[1]);
    const c = await join(t, 'Cat', DEFAULT_PALETTE[2]);
    await t.app.inject({ method: 'PUT', url: '/api/device/push', headers: a.auth, payload: sub('ann') });
    await t.app.inject({ method: 'PUT', url: '/api/device/push', headers: b.auth, payload: sub('bob') });
    await t.app.inject({ method: 'PUT', url: '/api/device/push', headers: c.auth, payload: { kind: 'fcm', token: 'cat-token' } });
    await ping(b, 'riding');
    await ping(c, 'paused');

    await say(a, 'Meet at the lift');
    await new Promise((r) => setTimeout(r, 10));
    // Cat is paused: right away. Bob is riding: held. Ann sent it: nothing.
    expect(t.pushes.map((p) => p.to)).toEqual(['cat-token']);
    expect(t.pushes[0]).toMatchObject({ kind: 'fcm', note: { title: 'Ann', body: 'Meet at the lift' } });
    expect(t.ctx.push.held(b.rider.id)).toBe(1);

    await say(c, 'On my way');
    await ping(b, 'riding');
    await new Promise((r) => setTimeout(r, 10));
    expect(t.pushes.filter((p) => p.to.endsWith('/bob'))).toHaveLength(0);
    expect(t.ctx.push.held(b.rider.id)).toBe(2);

    await ping(b, 'paused');
    await new Promise((r) => setTimeout(r, 10));
    const toBob = t.pushes.filter((p) => p.to.endsWith('/bob'));
    expect(toBob).toHaveLength(1);
    expect(toBob[0].note).toMatchObject({ title: '2 new messages', body: 'Cat: On my way' });
    expect(t.ctx.push.held(b.rider.id)).toBe(0);

    // Riding, then the phone goes quiet: released when stale.
    await ping(b, 'riding');
    await say(a, 'Anyone seen Bob?');
    expect(t.ctx.push.held(b.rider.id)).toBe(1);
    t.ctx.ingest.checkStale(Date.now() + 181_000);
    await new Promise((r) => setTimeout(r, 10));
    expect(t.ctx.push.held(b.rider.id)).toBe(0);
    expect(t.pushes.filter((p) => p.to.endsWith('/bob')).at(-1)?.note.body).toBe('Anyone seen Bob?');
  });

  it('sends moment cards to riders who asked, never their own, skipping anyone riding', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const b = await join(t, 'Bob', DEFAULT_PALETTE[1]);
    const c = await join(t, 'Cat', DEFAULT_PALETTE[2]);
    const d = await join(t, 'Dan', DEFAULT_PALETTE[3]);
    for (const [r, n] of [[a, 'ann'], [b, 'bob'], [c, 'cat'], [d, 'dan']] as const) {
      await t.app.inject({ method: 'PUT', url: '/api/device/push', headers: r.auth, payload: sub(n) });
    }
    let res = await t.app.inject({ method: 'GET', url: '/api/me', headers: a.auth });
    expect(res.json().rider.moment_alerts).toBe(false);
    for (const r of [a, b, c]) {
      res = await t.app.inject({ method: 'PATCH', url: '/api/me', headers: r.auth, payload: { moment_alerts: true } });
      expect(res.json().moment_alerts).toBe(true);
    }
    await ping(c, 'riding');
    const m = { id: randomUUID(), kind: 'first' as const, t: Date.now() - 2000, start: Date.now() - 60_000, end: Date.now() - 2000, rider_ids: [a.rider.id], lat: null, lon: null, place: 'South Look Ma', what: 'intermediate', value: null, feed: true };
    t.ctx.hub.broadcast(t.group.id, { type: 'moment', moment: m, trip_id: t.trip.id, date: t.trip.start_date });
    t.ctx.hub.broadcast(t.group.id, { type: 'moment', moment: { ...m, id: randomUUID(), feed: false }, trip_id: t.trip.id, date: t.trip.start_date });
    await new Promise((r) => setTimeout(r, 10));
    // Ann's own moment: not to Ann. Cat is riding: skipped. Dan never asked.
    expect(t.pushes.map((p) => p.to)).toEqual(['https://push.example.com/bob']);
    expect(t.pushes[0].note).toEqual({ title: 'Ann · First blue run ever', body: 'South Look Ma', tag: 'moment', url: `/?moment=${m.id}`, message_id: m.id });
    await ping(c, 'paused');
    await new Promise((r) => setTimeout(r, 10));
    expect(t.pushes).toHaveLength(1);
  });

  it('forgets targets the push service says are gone', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const b = await join(t, 'Bob', DEFAULT_PALETTE[1]);
    await t.app.inject({ method: 'PUT', url: '/api/device/push', headers: b.auth, payload: sub('bob') });
    (t.ctx.push as unknown as { transport: unknown }).transport = { webpush: async () => { throw new TargetGone('410'); }, fcm: null };
    await say(a, 'hello');
    await new Promise((r) => setTimeout(r, 10));
    expect(t.ctx.db.prepare('SELECT push_kind FROM devices WHERE id = ?').get(b.device_id)).toEqual({ push_kind: null });
  });

  it('runs without Firebase when no service account is present', async () => {
    const logs: string[] = [];
    const log = { info: (_o: object, m: string) => logs.push(m), warn: (_o: object, m: string) => logs.push(m) };
    const tr = await defaultTransport({ publicKey: 'x', privateKey: 'y' }, 'mailto:a@example.com', null, log);
    expect(tr.fcm).toBeNull();
    expect(logs.join(' ')).toMatch(/Android pushes are off/);
  });
});
