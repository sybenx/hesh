// Contract 0.9.20: rider level, "did something new" notes, what the TV leaves out.
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { validator, type StreamEvent } from '../src/contract.js';
import { DEFAULT_PALETTE } from '../src/store.js';
import { join, rode, setup, type T } from './helpers.js';

let t: T;
beforeEach(async () => { t = await setup(); });
afterEach(async () => { await t.close(); });

type Rider = Awaited<ReturnType<typeof join>>;
const [red, green, yellow] = DEFAULT_PALETTE;

/** The body matches the contract's schema. */
function conforms(schema: string, body: unknown): void {
  const v = validator(schema);
  if (!v(body)) throw new Error(`${schema} does not match the contract: ${JSON.stringify(v.errors)}`);
}

function listen() {
  const frames: StreamEvent[] = [];
  t.ctx.hub.listen((_g, ev) => { frames.push(ev); });
  return frames;
}

const req = (r: Rider | { auth: Record<string, string> } | null, method: 'PATCH' | 'DELETE' | 'GET' | 'POST' | 'PUT', url: string, payload?: object) =>
  t.app.inject({ method, url, headers: r ? r.auth : {}, ...(payload ? { payload } : {}) });

async function otherGroupRider() {
  t.ctx.store.createGroup('Other family', 'other code');
  const o = await t.app.inject({ method: 'POST', url: '/api/join', payload: { code: 'other code', platform: 'android', device_id: randomUUID(), name: 'Oz', color: red } });
  expect(o.statusCode).toBe(200);
  return { rider: o.json().rider as { id: string }, auth: { authorization: `Bearer ${o.json().token}` } };
}

describe('rider level (0.9.20)', () => {
  it('is null until set, set by the rider or anyone in the group, cleared with null', async () => {
    const ann = await join(t, 'Ann', red);
    const kid = await join(t, 'Kid', green);
    expect(ann.rider).toMatchObject({ level: null });
    conforms('Rider', ann.rider);
    const frames = listen();

    // The rider themself through PATCH /api/me.
    let res = await req(ann, 'PATCH', '/api/me', { level: 'lots' });
    expect(res.statusCode).toBe(200);
    expect(res.json().level).toBe('lots');
    conforms('Rider', res.json());

    // A parent (not an organizer) for a child through PATCH /api/riders/{id}.
    res = await req(kid, 'PATCH', `/api/riders/${kid.rider.id}`, { level: 'a_few_times' });
    expect(res.statusCode).toBe(200);
    res = await req(ann, 'PATCH', `/api/riders/${kid.rider.id}`, { level: 'first_time' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: kid.rider.id, level: 'first_time', organizer: false });
    conforms('Rider', res.json());
    expect(frames.filter((f) => f.type === 'rider').map((f) => f.rider?.level)).toEqual(['lots', 'a_few_times', 'first_time']);

    // Sent everywhere a rider is.
    const group = (await req(kid, 'GET', '/api/me')).json().group;
    expect(group.riders.map((r: { level: string | null }) => r.level)).toEqual(['lots', 'first_time']);
    const day = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json();
    expect(day.riders.find((r: { id: string }) => r.id === kid.rider.id).level).toBe('first_time');

    // null clears it; other fields are left alone.
    res = await req(kid, 'PATCH', `/api/riders/${kid.rider.id}`, { level: null });
    expect(res.json()).toMatchObject({ level: null, name: 'Kid' });
    res = await req(ann, 'PATCH', '/api/me', { name: 'Annie' });
    expect(res.json()).toMatchObject({ name: 'Annie', level: 'lots' });
    expect((await req(ann, 'PATCH', '/api/me', { level: null })).json().level).toBeNull();

    // Bad values.
    expect((await req(ann, 'PATCH', `/api/riders/${kid.rider.id}`, { level: 'expert' })).statusCode).toBe(422);
    expect((await req(ann, 'PATCH', '/api/me', { level: 'expert' })).statusCode).toBe(422);
    expect((await req(ann, 'PATCH', `/api/riders/${kid.rider.id}`, {})).statusCode).toBe(422);
  });

  it('still needs an organizer to change who organizes', async () => {
    const ann = await join(t, 'Ann', red);
    const bob = await join(t, 'Bob', green);
    const cat = await join(t, 'Cat', yellow);
    // Bob is no organizer: level alone works, organizer does not, not even with a level.
    expect((await req(bob, 'PATCH', `/api/riders/${cat.rider.id}`, { organizer: true })).statusCode).toBe(403);
    expect((await req(bob, 'PATCH', `/api/riders/${cat.rider.id}`, { organizer: true, level: 'lots' })).statusCode).toBe(403);
    expect((await req(cat, 'GET', '/api/me')).json().rider).toMatchObject({ organizer: false, level: null });
    // An organizer can do both at once.
    const res = await req(ann, 'PATCH', `/api/riders/${cat.rider.id}`, { organizer: true, level: 'lots' });
    expect(res.json()).toMatchObject({ organizer: true, level: 'lots' });
    // The last organizer rule holds.
    expect((await req(cat, 'PATCH', `/api/riders/${cat.rider.id}`, { organizer: false })).statusCode).toBe(200);
    const last = await req(ann, 'PATCH', `/api/riders/${ann.rider.id}`, { organizer: false, level: 'lots' });
    expect(last.statusCode).toBe(422);
    expect(last.json().error).toBe('last_organizer');
    expect((await req(ann, 'GET', '/api/me')).json().rider.level).toBeNull();
  });

  it('is only for riders of your own group', async () => {
    const ann = await join(t, 'Ann', red);
    const oz = await otherGroupRider();
    expect((await req(oz, 'PATCH', `/api/riders/${ann.rider.id}`, { level: 'lots' })).statusCode).toBe(404);
    expect((await req(ann, 'PATCH', `/api/riders/${oz.rider.id}`, { level: 'lots' })).statusCode).toBe(404);
    expect((await req(null, 'PATCH', `/api/riders/${ann.rider.id}`, { level: 'lots' })).statusCode).toBe(401);
  });
});

describe('did something new (0.9.20)', () => {
  it('files a note under the day the rider was riding, once per id, and shows it with the day', async () => {
    const mom = await join(t, 'Mom', red);
    const kid = await join(t, 'Kid', green);
    const at = Date.now() - 60_000;
    await rode(t, kid, at - 60_000);
    const frames = listen();

    const id = randomUUID();
    const note = { id, rider_id: kid.rider.id, t: at, text: 'Rode the chairlift alone' };
    let res = await req(mom, 'POST', '/api/notes', note);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id, rider_id: kid.rider.id, author_id: mom.rider.id, t: at, text: 'Rode the chairlift alone' });
    conforms('Note', res.json());
    expect(frames.filter((f) => f.type === 'day_updated')).toEqual([{ type: 'day_updated', trip_id: t.trip.id, date: t.today, rider_id: kid.rider.id }]);

    // The same id again changes nothing, even with other words.
    res = await req(kid, 'POST', '/api/notes', { ...note, text: 'Something else' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ author_id: mom.rider.id, text: 'Rode the chairlift alone' });
    expect(frames.filter((f) => f.type === 'day_updated')).toHaveLength(1);

    // A second note, earlier, about the kid; written by the kid.
    const id2 = randomUUID();
    await req(kid, 'POST', '/api/notes', { id: id2, rider_id: kid.rider.id, t: at - 30_000, text: 'First blue run' });

    const day = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json();
    conforms('Day', day);
    expect(day.notes.map((n: { id: string }) => n.id)).toEqual([id2, id]);
    // One rider's day, and a top-up: still the whole list.
    const kidsDay = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}?rider=${kid.rider.id}&since=${day.cursor}`)).json();
    expect(kidsDay.notes.map((n: { id: string }) => n.id)).toEqual([id2, id]);
    const momsDay = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}?rider=${mom.rider.id}`)).json();
    expect(momsDay.notes).toEqual([]);
  });

  it('refuses a note when the rider was not out that day, or is not in the group', async () => {
    const mom = await join(t, 'Mom', red);
    const kid = await join(t, 'Kid', green);
    // Kid has not ridden: no ride day.
    let res = await req(mom, 'POST', '/api/notes', { id: randomUUID(), rider_id: kid.rider.id, t: Date.now(), text: 'First run' });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toBe('outside_trip');
    // Riding today, but the note is for a time long ago.
    await rode(t, kid);
    res = await req(mom, 'POST', '/api/notes', { id: randomUUID(), rider_id: kid.rider.id, t: Date.now() - 30 * 86_400_000, text: 'First run' });
    expect(res.json().error).toBe('outside_trip');
    // Bad bodies.
    expect((await req(mom, 'POST', '/api/notes', { id: randomUUID(), rider_id: kid.rider.id, t: Date.now(), text: '' })).statusCode).toBe(422);
    expect((await req(mom, 'POST', '/api/notes', { id: randomUUID(), rider_id: kid.rider.id, t: Date.now(), text: 'x'.repeat(81) })).statusCode).toBe(422);
    expect((await req(mom, 'POST', '/api/notes', { id: randomUUID(), rider_id: kid.rider.id, t: Date.now(), text: '   ' })).statusCode).toBe(422);
    // Another group's rider, or nobody.
    const oz = await otherGroupRider();
    expect((await req(oz, 'POST', '/api/notes', { id: randomUUID(), rider_id: kid.rider.id, t: Date.now(), text: 'Hi' })).statusCode).toBe(404);
    expect((await req(mom, 'POST', '/api/notes', { id: randomUUID(), rider_id: randomUUID(), t: Date.now(), text: 'Hi' })).statusCode).toBe(404);
    expect((await req(null, 'POST', '/api/notes', { id: randomUUID(), rider_id: kid.rider.id, t: Date.now(), text: 'Hi' })).statusCode).toBe(401);
  });

  it('lets the writer, the rider it is about, or an organizer remove a note', async () => {
    const org = await join(t, 'Org', red); // first rider: organizer
    const mom = await join(t, 'Mom', green);
    const kid = await join(t, 'Kid', yellow);
    const aunt = await join(t, 'Aunt', DEFAULT_PALETTE[3]);
    await rode(t, kid);
    const post = async (by: Rider) => {
      const id = randomUUID();
      const res = await req(by, 'POST', '/api/notes', { id, rider_id: kid.rider.id, t: Date.now() - 500, text: 'First jump' });
      expect(res.statusCode).toBe(200);
      return id;
    };
    const notesNow = async () => ((await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json().notes as Array<{ id: string }>).map((n) => n.id);

    const n1 = await post(mom);
    // Someone else in the group: not allowed.
    expect((await req(aunt, 'DELETE', `/api/notes/${n1}`)).statusCode).toBe(403);
    // Another group: as if it was not there.
    const oz = await otherGroupRider();
    expect((await req(oz, 'DELETE', `/api/notes/${n1}`)).statusCode).toBe(404);
    const frames = listen();
    // The writer.
    expect((await req(mom, 'DELETE', `/api/notes/${n1}`)).statusCode).toBe(204);
    expect(frames).toEqual([{ type: 'day_updated', trip_id: t.trip.id, date: t.today, rider_id: kid.rider.id }]);
    expect((await req(mom, 'DELETE', `/api/notes/${n1}`)).statusCode).toBe(404);
    // The rider it is about.
    const n2 = await post(mom);
    expect((await req(kid, 'DELETE', `/api/notes/${n2}`)).statusCode).toBe(204);
    // An organizer.
    const n3 = await post(aunt);
    expect(await notesNow()).toEqual([n3]);
    expect((await req(org, 'DELETE', `/api/notes/${n3}`)).statusCode).toBe(204);
    expect(await notesNow()).toEqual([]);
    expect((await req(org, 'DELETE', '/api/notes/not-a-uuid')).statusCode).toBe(404);
  });

  it('goes with the rider it is about when they are removed', async () => {
    const org = await join(t, 'Org', red);
    const kid = await join(t, 'Kid', green);
    await rode(t, org);
    await rode(t, kid);
    await req(org, 'POST', '/api/notes', { id: randomUUID(), rider_id: kid.rider.id, t: Date.now() - 500, text: 'First jump' });
    const mine = randomUUID();
    await req(kid, 'POST', '/api/notes', { id: mine, rider_id: org.rider.id, t: Date.now() - 500, text: 'Fell off the lift' });
    expect((await req(org, 'DELETE', `/api/riders/${kid.rider.id}`)).statusCode).toBe(204);
    const day = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json();
    // Notes about Kid are gone; Kid's note about Org stays.
    expect(day.notes.map((n: { id: string }) => n.id)).toEqual([mine]);
  });
});

describe('what the TV leaves out (0.9.20)', () => {
  it('is empty until set, replaced whole, and sent with every trip', async () => {
    const ann = await join(t, 'Ann', red);
    const bob = await join(t, 'Bob', green);
    await rode(t, ann);
    const trips = async () => (await t.app.inject(`/api/trips?group=${t.group.id}`)).json().trips as Array<{ id: string; tv_hidden: string[] }>;
    const first = (await trips()).find((x) => x.id === t.trip.id)!;
    expect(first.tv_hidden).toEqual([]);
    conforms('Trip', first);
    const frames = listen();

    // Anyone in the group, not only organizers.
    let res = await req(bob, 'PUT', `/api/trips/${t.trip.id}/tv-hidden`, { keys: [`day:${t.today}`, 'moment-1'] });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: t.trip.id, tv_hidden: [`day:${t.today}`, 'moment-1'] });
    conforms('Trip', res.json());
    expect(frames.filter((f) => f.type === 'day_updated')).toHaveLength(1);
    expect((await trips()).find((x) => x.id === t.trip.id)!.tv_hidden).toEqual([`day:${t.today}`, 'moment-1']);
    expect((await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json().trip.tv_hidden).toEqual([`day:${t.today}`, 'moment-1']);
    expect((await req(ann, 'GET', '/api/tracker/config')).json().trip.tv_hidden).toEqual([`day:${t.today}`, 'moment-1']);

    // The last list sent wins, whole.
    res = await req(ann, 'PUT', `/api/trips/${t.trip.id}/tv-hidden`, { keys: ['photo-9'] });
    expect(res.json().tv_hidden).toEqual(['photo-9']);
    // The same list again: no news on the stream.
    await req(ann, 'PUT', `/api/trips/${t.trip.id}/tv-hidden`, { keys: ['photo-9'] });
    expect(frames.filter((f) => f.type === 'day_updated')).toHaveLength(2);
    res = await req(ann, 'PUT', `/api/trips/${t.trip.id}/tv-hidden`, { keys: [] });
    expect(res.json().tv_hidden).toEqual([]);
  });

  it('refuses bad lists and other groups', async () => {
    const ann = await join(t, 'Ann', red);
    const url = `/api/trips/${t.trip.id}/tv-hidden`;
    expect((await req(ann, 'PUT', url, {})).statusCode).toBe(422);
    expect((await req(ann, 'PUT', url, { keys: [''] })).statusCode).toBe(422);
    expect((await req(ann, 'PUT', url, { keys: ['x'.repeat(201)] })).statusCode).toBe(422);
    expect((await req(ann, 'PUT', url, { keys: [3] })).statusCode).toBe(422);
    expect((await req(ann, 'PUT', url, { keys: Array.from({ length: 1001 }, (_, i) => `k${i}`) })).statusCode).toBe(422);
    expect((await req(ann, 'PUT', url, { keys: Array.from({ length: 1000 }, (_, i) => `k${i}`) })).statusCode).toBe(200);
    expect((await req(null, 'PUT', url, { keys: [] })).statusCode).toBe(401);
    const oz = await otherGroupRider();
    expect((await req(oz, 'PUT', url, { keys: ['a'] })).statusCode).toBe(404);
    expect((await req(ann, 'PUT', `/api/trips/${randomUUID()}/tv-hidden`, { keys: ['a'] })).statusCode).toBe(404);
    expect(t.ctx.store.tvHidden(t.ctx.store.getTrip(t.trip.id)!)).toHaveLength(1000);
  });
});
