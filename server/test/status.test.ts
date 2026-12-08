import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as pjoin } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StreamEvent } from '../src/contract.js';
import { openDb } from '../src/db.js';
import { matchStatus, NameMatcher, orderPieces, shareOut, StatusStore, type Piece, type ResortStatusIn } from '../src/status.js';
import { Shapes } from '../src/status-shapes.js';
import { DEFAULT_PALETTE } from '../src/store.js';
import { join, setup, type T } from './helpers.js';

const fixture = (f: string) => JSON.parse(readFileSync(pjoin(import.meta.dirname, 'fixtures', f), 'utf8'));

interface Feed {
  Date: string;
  Lifts: Array<{ Name: string; Status: number; Mountain?: string }>;
  GroomingAreas: Array<{ Name: string; Trails: Array<{ Name: string; IsOpen: boolean; IsGroomed: boolean; Difficulty: number }> }>;
}

/** Vail Resorts' FR.TerrainStatusFeed in the contract's shape (what the app does on the page). */
function fromVailFeed(feed: Feed): ResortStatusIn {
  const liftStatus = ['closed', 'open', 'hold', 'scheduled', 'unknown'] as const;
  const difficulty = { 1: 'green', 2: 'blue', 3: 'black', 4: 'double_black', 5: 'park' } as Record<number, ResortStatusIn['runs'][number]['difficulty']>;
  return {
    source_time: Number(/\d+/.exec(feed.Date)![0]),
    lifts: feed.Lifts.map((l) => ({ name: l.Name, status: liftStatus[l.Status] ?? 'unknown', ...(l.Mountain ? { area: l.Mountain } : {}) })),
    runs: feed.GroomingAreas.flatMap((g) => g.Trails.map((t) => ({ name: t.Name, open: t.IsOpen, groomed: t.IsGroomed, difficulty: difficulty[t.Difficulty] ?? 'unknown', area: g.Name }))),
  };
}

function osmFeatures(): { runs: GeoJSON.FeatureCollection; lifts: GeoJSON.FeatureCollection } {
  const names = fixture('vail-osm-names.json') as { runs: Array<[string, string]>; lifts: Array<[string, string]> };
  const fc = (list: Array<[string, string]>): GeoJSON.FeatureCollection => ({
    type: 'FeatureCollection',
    features: list.map(([osm_id, name]) => ({ type: 'Feature', properties: { osm_id, name }, geometry: null as unknown as GeoJSON.Geometry })),
  });
  return { runs: fc(names.runs), lifts: fc(names.lifts) };
}

describe('matching Vail\'s status page to the map', () => {
  const input = fromVailFeed(fixture('vail-status-feed.json'));
  const features = osmFeatures();
  const m = matchStatus(input, features);
  const nameOf = new Map([...features.runs.features, ...features.lifts.features].map((f) => [f.properties!.osm_id as string, f.properties!.name as string]));
  const names = (entry: { osm_ids: string[] }) => [...new Set(entry.osm_ids.map((id) => nameOf.get(id)))].sort();
  const run = (n: string) => m.runs.find((r) => r.name === n)!;
  const lift = (n: string) => m.lifts.find((r) => r.name === n)!;

  it('matches most lifts and runs of the real page', () => {
    expect(input.lifts).toHaveLength(34);
    expect(input.runs).toHaveLength(277);
    expect(m.lifts.filter((l) => l.osm_ids.length)).toHaveLength(28);
    expect(m.runs.filter((r) => r.osm_ids.length)).toHaveLength(240); // with "Mil Creek Road" for "Mill Creek Road"
  });

  it('ignores lift numbers, kind words, accents and punctuation', () => {
    expect(names(lift("Earl's Express #38"))).toEqual(["Earl's Express Lift"]);
    expect(names(lift('Mountaintop Express #4'))).toEqual(['Mountain Top Express Lift']);
    expect(names(lift('Eagle Bahn Gondola #19'))).toEqual(['Eagle Bahn Gondola']);
    expect(names(lift('Golden Peak T-Bar'))).toEqual(['Golden Peak']);
    expect(lift("Earl's Express #38")).toMatchObject({ status: 'closed', area: 'Blue Sky Basin' });
    expect(names(run("Cady's Café"))).toEqual(["Cady's Cafe"]);
    expect(names(run('Choker Cutoff'))).toEqual(['Choker Cut Off']);
    expect(names(run('Dragons Teeth'))).toEqual(["Dragon's Teeth"]);
  });

  it('maps a segment to that segment or the whole run, never to a sibling', () => {
    expect(names(run('Avanti - Lower'))).toEqual(['Avanti - Lower']);
    expect(names(run('Avanti - Upper'))).toEqual(['Avanti']);
    expect(names(run('Lionsway - Lower'))).toEqual(["Lower Lion's Way"]);
    expect(names(run('Bwana - Middle'))).toEqual(['Bwana']);
    expect(run('Silk Road - West').osm_ids).toEqual([]); // only "Silk Road - East" is mapped
    expect(run('Brisk Walk').osm_ids).toEqual([]); // kept, just not on the map
  });

  it('collects every way of a run', () => {
    const m2 = new NameMatcher([
      { osm_id: 'way/1', name: 'Riva Ridge - Upper' }, { osm_id: 'way/2', name: 'Riva Ridge - Lower' }, { osm_id: 'way/3', name: 'Riva Ridge - Lower' },
    ]);
    expect(m2.match('Riva Ridge').sort()).toEqual(['way/1', 'way/2', 'way/3']);
    expect(m2.match('Riva Ridge - Lower').sort()).toEqual(['way/2', 'way/3']);
  });
});

describe('a run listed in parts on one map run', () => {
  // Vail on 5 December 2026: "Cub's Way - Lower" open, "- Upper" closed, while
  // the map has one "Cub's Way" in four pieces. Each part used to name all four,
  // so the map showed whichever came last and the card whichever came first.
  const fx = fixture('vail-run-parts.json') as { source_time: number; runs: ResortStatusIn['runs']; features: GeoJSON.FeatureCollection };
  const m = matchStatus({ source_time: fx.source_time, lifts: [], runs: fx.runs }, { runs: fx.features, lifts: { type: 'FeatureCollection', features: [] } });
  const ids = (n: string) => m.runs.find((r) => r.name === n)!.osm_ids.slice().sort();

  it('gives each part its own share of the pieces, top to bottom', () => {
    expect(ids("Cub's Way - Upper")).toEqual(['way/190601955']);
    expect(ids("Cub's Way - Lower")).toEqual(['way/1562631252', 'way/1562631254', 'way/985196609']);
    expect(ids('Columbine - Upper')).toEqual(['way/1345259404']);
    expect(ids('Columbine - Lower')).toEqual(['way/1580260039']);
    expect(ids('Gitalong Road - Upper')).toEqual(['way/1562631227', 'way/1587073124', 'way/191548852']);
    expect(ids('Gitalong Road - Middle')).toEqual(['way/1562631256', 'way/1587575119', 'way/17047626']);
    expect(ids('Gitalong Road - Lower')).toEqual(['way/17042017']);
  });

  it('gives a short top piece to the upper part when there are fewer pieces than parts', () => {
    // Lindsey's: two pieces, three parts. Only "- Upper" is open.
    expect(ids("Lindsey's - Upper")).toEqual(['way/1587575118']);
    expect(ids("Lindsey's - Middle")).toEqual(['way/137921997']);
    expect(ids("Lindsey's - Lower")).toEqual(['way/137921997']);
  });

  it('leaves no map run named by an open and a closed entry', () => {
    const state = new Map<string, Set<boolean>>();
    for (const r of m.runs) for (const id of r.osm_ids) (state.get(id) ?? state.set(id, new Set()).get(id)!).add(r.open);
    expect([...state].filter(([, v]) => v.size > 1)).toEqual([]);
  });

  it('keeps runs the map already has in parts as they were', () => {
    expect(ids('Meadows - Upper')).toEqual(m.runs.find((r) => r.name === 'Meadows - Upper')!.osm_ids.slice().sort());
    expect(ids('Meadows - Upper')).not.toEqual(ids('Meadows - Lower'));
  });

  const line = (id: string, ...coords: number[][]): Piece => {
    let len = 0;
    for (let i = 1; i < coords.length; i++) len += Math.hypot(coords[i][0] - coords[i - 1][0], coords[i][1] - coords[i - 1][1]) * 111_000;
    return { id, coords, len };
  };

  it('orders pieces into one chain, whatever order and way round they come in', () => {
    const a = line('a', [0, 0], [0, 0.001]);
    const b = line('b', [0, 0.001], [0, 0.002]);
    const c = line('c', [0, 0.003], [0, 0.002]); // drawn the wrong way
    expect(orderPieces([c, a, b])!.map((p) => p.id)).toEqual(['a', 'b', 'c']);
    expect(orderPieces([line('x', [0, 0], [0, 0.001]), line('y', [1, 1], [1, 1.001])])).toBeNull(); // not one run
  });

  it('never leaves a part without a piece', () => {
    const a = line('a', [0, 0], [0, 0.0025]); // a quarter of the run
    const b = line('b', [0, 0.0025], [0, 0.01]);
    expect(shareOut([a, b], 3)).toEqual([['a'], ['b'], ['b']]);
    expect(shareOut([a, b], 2)).toEqual([['a'], ['b']]);
  });

  it('matches a status stored earlier to the map again when it is read', () => {
    const dir = mkdtempSync(pjoin(tmpdir(), 'corduroy-rematch-'));
    try {
      const db = openDb(pjoin(dir, 'x.db'));
      db.prepare('INSERT INTO resorts (id, name, timezone, lifts_close, buffer_m, boundary, package_version, created_at, updated_at) VALUES (?, ?, ?, ?, 100, ?, ?, 1, 1)').run('v', 'Vail', 'America/Denver', '16:00', '{}', 'x');
      const store = new StatusStore(db);
      const features = { runs: fx.features, lifts: { type: 'FeatureCollection', features: [] } as GeoJSON.FeatureCollection };
      store.put('v', { source_time: fx.source_time, lifts: [], runs: fx.runs }, null, null); // shared before the map was in
      expect(store.get('v')!.runs.every((r) => r.osm_ids.length === 0)).toBe(true);
      const now = store.get('v', features)!;
      expect(now.runs.find((r) => r.name === "Cub's Way - Upper")!.osm_ids).toEqual(['way/190601955']);
      expect(store.get('v', features)).toBe(now); // kept until the status or the map changes
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves parts it cannot place as matched', () => {
    const fc: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: fx.features.features.filter((f) => f.properties!.name === "Cub's Way") };
    const odd = matchStatus({ source_time: 1, lifts: [], runs: [{ name: "Cub's Way - East", open: true }, { name: "Cub's Way - West", open: false }] }, { runs: fc, lifts: { type: 'FeatureCollection', features: [] } });
    expect(odd.runs[0].osm_ids).toHaveLength(4);
    expect(odd.runs[1].osm_ids).toHaveLength(4);
  });
});

describe('Vail on 7 December 2026, against what the family rode', () => {
  // The page as shared at 11:42 AM, the map package with each lift's OSM ref
  // (as packages are built from 0.9.15 on), and the runs and lifts the family
  // rode on 6 and 7 December (osm ids only).
  const fx = fixture('vail-status-2026-12-07.json') as {
    source_time: number; lifts: ResortStatusIn['lifts']; runs: ResortStatusIn['runs']; ridden: string[];
    features: { runs: GeoJSON.FeatureCollection; lifts: GeoJSON.FeatureCollection };
  };
  const input: ResortStatusIn = { source_time: fx.source_time, lifts: fx.lifts, runs: fx.runs };
  const m = matchStatus(input, fx.features);
  const lift = (n: string) => m.lifts.find((l) => l.name === n)!.osm_ids;
  const run = (n: string) => m.runs.find((r) => r.name === n)!.osm_ids.slice().sort();
  // As every client draws it: open if any entry naming it is open; area_closed is closed.
  const shown = (id: string): 'open' | 'closed' | 'none' => {
    const runs = m.runs.filter((r) => r.osm_ids.includes(id));
    const lifts = m.lifts.filter((l) => l.osm_ids.includes(id));
    if (runs.some((r) => r.open) || lifts.some((l) => l.status !== 'closed')) return 'open';
    if (runs.length || lifts.length || m.area_closed!.runs.includes(id) || m.area_closed!.lifts.includes(id)) return 'closed';
    return 'none';
  };

  it('matches 32 of 34 lifts and 240 of 277 runs', () => {
    expect(m.lifts.filter((l) => l.osm_ids.length)).toHaveLength(32);
    expect(m.runs.filter((r) => r.osm_ids.length)).toHaveLength(240);
    // Not on the map: Gopher Hill is drawn as abandoned, Patty Bahn not at all.
    expect(m.lifts.filter((l) => !l.osm_ids.length).map((l) => l.name)).toEqual(['Gopher Hill #12', 'Patty Bahn']);
  });

  it('finds the learner lifts by their number, and the last carpet as the only one left', () => {
    expect(lift('Thunder Cat Carpet #35')).toEqual(['way/191557300']); // "Surface Lift", ref 35, ridden four times
    expect(lift('Lightning Coyote #18')).toEqual(['way/191557303']); // "Surface Lift", ref 18
    expect(lift('Adventure Ridge Tubing #28')).toEqual(['way/444879005']); // "Tubing Hill Lift", ref 28
    expect(lift('Lionshead Magic Carpet #34')).toEqual(['way/258694653']); // the one unnamed carpet in Lionshead
    expect(shown('way/191557300')).toBe('open');
  });

  it('guesses no carpet when the map has no numbers', () => {
    const lifts: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: fx.features.lifts.features.map((f) => ({ ...f, properties: { ...f.properties, ref: undefined } })),
    };
    const old = matchStatus(input, { runs: fx.features.runs, lifts });
    expect(old.lifts.filter((l) => l.osm_ids.length)).toHaveLength(28);
    for (const n of ['Thunder Cat Carpet #35', 'Lightning Coyote #18', 'Lionshead Magic Carpet #34']) expect(old.lifts.find((l) => l.name === n)!.osm_ids).toEqual([]);
  });

  it('takes a name one letter off, and nothing looser', () => {
    expect(run('Mil Creek Road')).toHaveLength(12); // the map's "Mill Creek Road"
    expect(run('Two Elk Ridge')).toEqual([]); // not "Two Elk Connector"
    expect(run("Rip's Ride Teaching Area")).toEqual([]); // not drawn on the map
  });

  it('gives each of four parts its own share of a run', () => {
    // Born Free: Upper, Upper Middle, Lower Middle closed; Lower open.
    expect(run('Born Free - Upper')).toEqual(['way/95401207']);
    expect(run('Born Free - Upper Middle')).toEqual(['way/1564018111']);
    expect(run('Born Free - Lower Middle')).toEqual(['way/95401574']);
    expect(run('Born Free - Lower')).toEqual(['way/190601954', 'way/208190101', 'way/95401573']);
  });

  it('shows closed the runs the page leaves out in the shut back bowls, and nothing next to anything open', () => {
    const closed = new Set(m.area_closed!.runs);
    expect(closed.size).toBe(50);
    for (const id of ['way/1561881371', 'way/1561881376', 'way/191569237']) expect(closed.has(id)).toBe(true); // "Sunup Bowl", "China Bridge Access Road"
    const shapes = new Shapes([fx.features.runs, fx.features.lifts]);
    const open = [...m.runs.filter((r) => r.open).flatMap((r) => r.osm_ids), ...m.lifts.filter((l) => l.status !== 'closed').flatMap((l) => l.osm_ids)];
    for (const id of closed) for (const o of open) expect(shapes.distance(id, o, 100)).toBeGreaterThan(100);
    expect(m.area_closed!.lifts).toEqual([]);
  });

  it('shows open what the family rode, but for a 5 ft shuffle and a part closed the next day', () => {
    const closed = fx.ridden.filter((id) => shown(id) === 'closed');
    // Practice Parkway: a few steps across it. Born Free's top piece: ridden on
    // 6 December; on the 7th the page says its upper part is closed.
    expect(closed.sort()).toEqual(['way/191940887', 'way/95401207']);
  });
});

describe('resort status endpoints', () => {
  let t: T;
  beforeEach(async () => { t = await setup(); });
  afterEach(async () => { await t.close(); });

  const body = (source_time: number, open = true): ResortStatusIn => ({
    source_time, source_url: 'https://example.com/status',
    lifts: [{ name: 'Summit Express #1', status: open ? 'open' : 'closed' }],
    runs: [{ name: 'Easy Street', open, groomed: true, difficulty: 'green' }],
  });

  it('lets organizers set the status page, https only', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const b = await join(t, 'Bob', DEFAULT_PALETTE[1]);
    const url = `/api/resorts/${t.resort.id}`;
    expect((await t.app.inject({ method: 'PATCH', url, headers: b.auth, payload: { status_url: 'https://example.com/status' } })).statusCode).toBe(403);
    expect((await t.app.inject({ method: 'PATCH', url, headers: a.auth, payload: { status_url: 'http://example.com/status' } })).statusCode).toBe(422);
    let res = await t.app.inject({ method: 'PATCH', url, headers: a.auth, payload: { status_url: 'https://example.com/status' } });
    expect(res.json()).toMatchObject({ id: t.resort.id, status_url: 'https://example.com/status' });
    expect((await t.app.inject('/api/resorts')).json().resorts[0].status_url).toBe('https://example.com/status');
    res = await t.app.inject({ method: 'PATCH', url, headers: a.auth, payload: { status_url: null } });
    expect(res.json().status_url).toBeUndefined();
  });

  it('keeps the newest shared status, matched to the map, and tells open maps', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const statusUrl = `/api/resorts/${t.resort.id}/status`;
    expect((await t.app.inject(statusUrl)).statusCode).toBe(404);
    const frames: StreamEvent[] = [];
    const res0 = { writableEnded: false, write: (s: string) => { const d = s.split('\n').find((l) => l.startsWith('data: ')); if (d) frames.push(JSON.parse(d.slice(6))); return true; }, end: () => {} };
    t.ctx.hub.add({ res: res0 as never, groupId: t.group.id, riderId: null });

    expect((await t.app.inject({ method: 'POST', url: statusUrl, payload: body(Date.now()) })).statusCode).toBe(401);
    const now = Date.now() - 60_000;
    let res = await t.app.inject({ method: 'POST', url: statusUrl, headers: a.auth, payload: body(now) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ resort_id: t.resort.id, source_time: now, shared_by: a.rider.id, lifts: [{ name: 'Summit Express #1', status: 'open', osm_ids: [] }], runs: [{ name: 'Easy Street', open: true, osm_ids: [] }] });
    expect(frames).toContainEqual({ type: 'resort_status', resort_id: t.resort.id });

    // An older report is accepted and ignored.
    frames.length = 0;
    res = await t.app.inject({ method: 'POST', url: statusUrl, headers: a.auth, payload: body(now - 3_600_000, false) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ source_time: now, runs: [{ open: true }] });
    expect(frames).toEqual([]);
    expect((await t.app.inject(statusUrl)).json().source_time).toBe(now);

    // Broken clocks and bad bodies.
    expect((await t.app.inject({ method: 'POST', url: statusUrl, headers: a.auth, payload: body(Date.UTC(2019, 0, 1)) })).statusCode).toBe(422);
    expect((await t.app.inject({ method: 'POST', url: statusUrl, headers: a.auth, payload: body(Date.now() + 3 * 86_400_000) })).statusCode).toBe(422);
    expect((await t.app.inject({ method: 'POST', url: statusUrl, headers: a.auth, payload: { source_time: now, lifts: [] } })).statusCode).toBe(422);
    expect((await t.app.inject({ method: 'POST', url: `/api/resorts/${randomUUID()}/status`, headers: a.auth, payload: body(now) })).statusCode).toBe(404);
  });

  it('keeps hidden resorts\' status to organizers', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const b = await join(t, 'Bob', DEFAULT_PALETTE[1]);
    await t.app.inject({ method: 'PATCH', url: `/api/resorts/${t.resort.id}`, headers: a.auth, payload: { hidden: true } });
    const statusUrl = `/api/resorts/${t.resort.id}/status`;
    expect((await t.app.inject({ method: 'POST', url: statusUrl, headers: b.auth, payload: body(Date.now() - 1000) })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'POST', url: statusUrl, headers: a.auth, payload: body(Date.now() - 1000) })).statusCode).toBe(200);
    expect((await t.app.inject(statusUrl)).statusCode).toBe(404);
    expect((await t.app.inject({ url: statusUrl, headers: a.auth })).statusCode).toBe(200);
  });
});

describe('migration', () => {
  it('sets Vail\'s status page', () => {
    const dir = mkdtempSync(pjoin(tmpdir(), 'corduroy-mig8-'));
    try {
      const path = pjoin(dir, 'old.db');
      let db = openDb(path, 7);
      const ins = db.prepare('INSERT INTO resorts (id, name, timezone, lifts_close, buffer_m, boundary, package_version, created_at, updated_at) VALUES (?, ?, ?, ?, 100, ?, ?, 1, 1)');
      ins.run('v', 'Vail', 'America/Denver', '16:00', '{}', 'x');
      ins.run('o', 'Other', 'America/Denver', '16:00', '{}', 'x');
      db.close();
      db = openDb(path);
      expect(db.prepare('SELECT id, status_url FROM resorts ORDER BY id').all()).toEqual([
        { id: 'o', status_url: null },
        { id: 'v', status_url: 'https://www.vail.com/the-mountain/mountain-conditions/terrain-and-lift-status.aspx' },
      ]);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
