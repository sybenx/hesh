import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_PALETTE } from '../src/store.js';
import { join, setup, type T } from './helpers.js';

let t: T;
beforeEach(async () => { t = await setup(); });
afterEach(async () => { await t.close(); });

const put = (auth: Record<string, string> | undefined, payload: unknown) =>
  t.app.inject({ method: 'PUT', url: '/api/device/health', headers: auth ?? {}, payload: payload as object });
const phones = async (auth: Record<string, string>) => {
  const r = await t.app.inject({ method: 'GET', url: '/api/group/phones', headers: auth });
  return { status: r.statusCode, list: r.json().phones as Array<Record<string, unknown>> };
};

describe('phone health (0.9.29)', () => {
  it('shows organizers what is in the way on each phone', async () => {
    const org = await join(t, 'Ann', DEFAULT_PALETTE[0]!);
    const kim = await join(t, 'Kim', DEFAULT_PALETTE[1]!);
    const at = Date.now();
    expect((await put(kim.auth, { t: at, app_version: '0.6.1', problems: ['only_while_open'], works_until: at + 1000 })).statusCode).toBe(204);
    const { status, list } = await phones(org.auth);
    expect(status).toBe(200);
    const k = list.find((p) => p.rider_id === kim.rider.id)!;
    expect(k).toMatchObject({ platform: 'android', app_version: '0.6.1', checked_at: at, problems: ['only_while_open'], works_until: at + 1000 });
    expect(k.heard_at as number).toBeGreaterThanOrEqual(at);
    // Fixed: the latest report replaces the last one whole.
    await put(kim.auth, { t: at + 5, app_version: '0.6.1', problems: [] });
    const fixed = (await phones(org.auth)).list.find((p) => p.rider_id === kim.rider.id)!;
    expect(fixed.problems).toEqual([]);
    expect(fixed).not.toHaveProperty('works_until');
  });

  it('is for anyone in the group (0.9.32), and refuses a report it cannot read', async () => {
    await join(t, 'Ann', DEFAULT_PALETTE[0]!);
    const kim = await join(t, 'Kim', DEFAULT_PALETTE[1]!);
    expect((await phones(kim.auth)).status).toBe(200);
    expect((await put(undefined, { t: 1, app_version: '1', problems: [] })).statusCode).toBe(401);
    expect((await put(kim.auth, { t: 1, app_version: '1', problems: ['gremlins'] })).statusCode).toBe(422);
    expect((await put(kim.auth, { t: 1, problems: [] })).statusCode).toBe(422);
  });

  it('counts the tracker reaching the server, not the map being open', async () => {
    const org = await join(t, 'Ann', DEFAULT_PALETTE[0]!);
    const kim = await join(t, 'Kim', DEFAULT_PALETTE[1]!);
    const heard = async () => (await phones(org.auth)).list.find((p) => p.rider_id === kim.rider.id)!.heard_at;
    await t.app.inject({ method: 'GET', url: '/api/me', headers: kim.auth });
    expect(await heard()).toBeUndefined();
    await t.app.inject({ method: 'GET', url: '/api/tracker/config', headers: kim.auth });
    expect(await heard()).toBeGreaterThan(0);
  });

  it('gives one phone per rider, the one heard from last', async () => {
    const org = await join(t, 'Ann', DEFAULT_PALETTE[0]!);
    t.ctx.store.createDevice(randomUUID(), org.rider.id, 'ios', 'Newer, never used', 'h1');
    t.ctx.store.createDevice(randomUUID(), org.rider.id, 'web', null, 'h2');
    await put(org.auth, { t: 1, app_version: '0.6.1', problems: [] });
    const { list } = await phones(org.auth);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ platform: 'android', app_version: '0.6.1' });
  });
});
