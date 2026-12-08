// Links (contract 0.9.21): the short closed stretch between two open runs.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { findLinks, LINK_MAX_M } from '../src/status-links.js';
import { matchStatus, StatusStore } from '../src/status.js';

// Local metres to [lon, lat] around Vail.
const LAT = 39.62, LON = -106.38;
const K = Math.cos((LAT * Math.PI) / 180) * 111_320;
const at = (x: number, y: number) => [LON + x / K, LAT + y / 111_320];
/** A line through local points (metres east, north), every 20 m, drawn in the order given. */
function line(...pts: Array<[number, number]>): number[][] {
  const out: number[][] = [];
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1], [bx, by] = pts[i];
    const n = Math.max(1, Math.round(Math.hypot(bx - ax, by - ay) / 20));
    for (let j = 0; j < n; j++) out.push(at(ax + ((bx - ax) * j) / n, ay + ((by - ay) * j) / n));
  }
  out.push(at(...pts[pts.length - 1]));
  return out;
}
const run = (osm_id: string, name: string, coords: number[][]): GeoJSON.Feature => ({
  type: 'Feature', properties: { osm_id, name }, geometry: { type: 'LineString', coordinates: coords },
});
const fc = (...features: GeoJSON.Feature[]): GeoJSON.FeatureCollection => ({ type: 'FeatureCollection', features });
const len = (c: number[][]) => c.slice(1).reduce((s, p, i) => s + Math.hypot((p[0] - c[i][0]) * K, (p[1] - c[i][1]) * 111_320), 0);

describe('links between open runs (0.9.21)', () => {
  // Coyote Crossing ends on Practice Parkway; 150 m on, Practice Parkway meets the top of Ski School Ledges.
  const coyote = run('c', 'Coyote Crossing', line([-300, 0], [0, 0]));
  const parkway = run('p', 'Practice Parkway', line([-200, -100], [-20, 0], [150, 0], [300, 100]));
  const ledges = run('l', 'Ski School Ledges', line([150, 10], [150, 400]));

  it('draws the closed stretch that joins an open run to the next one', () => {
    const links = findLinks(fc(coyote, parkway, ledges), new Set(['c', 'l']), new Set(['p']), []);
    expect(links).toHaveLength(1);
    expect(links[0].osm_id).toBe('p');
    expect(len(links[0].coordinates)).toBeGreaterThan(120);
    expect(len(links[0].coordinates)).toBeLessThan(200);
    // Top to bottom, from where Coyote Crossing ends.
    expect(links[0].coordinates[0][0]).toBeCloseTo(at(0, 0)[0], 3);
  });

  it('leaves a long way through closed runs alone', () => {
    const far = run('l', 'Ski School Ledges', line([LINK_MAX_M + 100, 10], [LINK_MAX_M + 100, 400]));
    const longParkway = run('p', 'Practice Parkway', line([-20, 0], [LINK_MAX_M + 200, 0]));
    expect(findLinks(fc(coyote, longParkway, far), new Set(['c', 'l']), new Set(['p']), [])).toEqual([]);
  });

  it('only follows a closed run the way it is drawn (downhill)', () => {
    const uphill = run('p', 'Practice Parkway', line([150, 0], [-20, 0]));
    expect(findLinks(fc(coyote, uphill, ledges), new Set(['c', 'l']), new Set(['p']), [])).toEqual([]);
  });

  it('adds nothing when the open run already ends on something open', () => {
    const joined = run('l', 'Ski School Ledges', line([0, 10], [0, 400]));
    expect(findLinks(fc(coyote, parkway, joined), new Set(['c', 'l']), new Set(['p']), [])).toEqual([]);
  });

  it('reaches the bottom of a running lift', () => {
    const links = findLinks(fc(coyote, parkway), new Set(['c']), new Set(['p']), [at(150, 20)]);
    expect(links.map((l) => l.osm_id)).toEqual(['p']);
  });

  it('never draws a run without status as a link', () => {
    expect(findLinks(fc(coyote, parkway, ledges), new Set(['c', 'l']), new Set(), [])).toEqual([]);
  });

  it('comes with the matched status', () => {
    const m = matchStatus(
      {
        source_time: 1,
        lifts: [],
        runs: [
          { name: 'Coyote Crossing', open: true },
          { name: 'Practice Parkway', open: false },
          { name: 'Ski School Ledges', open: true },
        ],
      },
      { runs: fc(coyote, parkway, ledges), lifts: fc() },
    );
    expect(m.links?.map((l) => l.osm_id)).toEqual(['p']);
  });
});

describe('links follow where riders went (0.9.21)', () => {
  // Coyote Crossing ends on Practice Parkway, which hooks round to the top of
  // Ski School Ledges; a short closed cut-off goes straight there instead.
  const coyote = run('c', 'Coyote Crossing', line([-300, 0], [0, 0]));
  const parkway = run('p', 'Practice Parkway', line([-20, 0], [60, 0], [120, 0], [120, 60], [60, 60]));
  const cutoff = run('x', 'Cut-off', line([60, 0], [60, 55]));
  const ledges = run('s', 'Ski School Ledges', line([60, 70], [60, 400]));
  const runs = fc(coyote, parkway, cutoff, ledges);
  const open = new Set(['c', 's']);
  const closed = new Set(['p', 'x']);
  /** A rider's run through local points, a fix every 5 m. */
  const ride = (...pts: Array<[number, number]>) => {
    const out: number[][] = [];
    for (let i = 1; i < pts.length; i++) {
      const n = Math.max(1, Math.round(Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]) / 5));
      for (let j = 0; j < n; j++) out.push(at(pts[i - 1][0] + ((pts[i][0] - pts[i - 1][0]) * j) / n, pts[i - 1][1] + ((pts[i][1] - pts[i - 1][1]) * j) / n));
    }
    return out;
  };
  const ids = (tracks: number[][][]) => [...new Set(findLinks(runs, open, closed, [], tracks).map((l) => l.osm_id))].sort();

  it('guesses the way along the run it is on until anyone goes across', () => {
    expect(ids([])).toEqual(['p']);
  });

  /** How far east a link reaches, in metres (the hook goes out to 120). */
  const east = (l: { coordinates: number[][] }) => Math.max(...l.coordinates.map((c) => (c[0] - LON) * K));

  it('takes the way riders went', () => {
    const links = findLinks(runs, open, closed, [], [ride([-200, 3], [0, 3], [58, 3], [62, 50], [60, 200])]);
    // Along Practice Parkway to the cut-off, then down it; not round the hook.
    expect(links.map((l) => l.osm_id).sort()).toEqual(['p', 'x']);
    expect(east(links.find((l) => l.osm_id === 'p')!)).toBeLessThan(70);
  });

  it('shows every way riders went', () => {
    const viaCutoff = ride([-200, 3], [58, 3], [62, 50], [60, 200]);
    const round = ride([-200, -3], [120, -3], [123, 60], [62, 62], [60, 200]);
    const links = findLinks(runs, open, closed, [], [viaCutoff, round]);
    expect([...new Set(links.map((l) => l.osm_id))].sort()).toEqual(['p', 'x']);
    expect(Math.max(...links.filter((l) => l.osm_id === 'p').map(east))).toBeGreaterThan(110);
  });

  it('does not count a track that only crosses a closed run', () => {
    // Straight across the hook and the cut-off, on the way somewhere else.
    expect(ids([ride([-50, 30], [200, 30])])).toEqual(['p']);
  });

  it('the store uses the day\'s runs at the resort and notices new ones', () => {
    const dir = mkdtempSync(join(tmpdir(), 'corduroy-links-'));
    try {
      const db = openDb(join(dir, 'x.db'));
      const resort = { id: 'v', timezone: 'America/Denver' };
      db.prepare('INSERT INTO resorts (id, name, timezone, lifts_close, buffer_m, boundary, package_version, created_at, updated_at) VALUES (?, ?, ?, ?, 100, ?, ?, 1, 1)').run('v', 'Vail', resort.timezone, '16:00', '{}', 'x');
      db.prepare("INSERT INTO groups (id, name, code_salt, code_hash, palette, created_at) VALUES ('g', 'G', 's', 'h', '[]', 1)").run();
      db.prepare("INSERT INTO trips (id, group_id, resort_id, start_date, end_date, created_at) VALUES ('t', 'g', 'v', '2026-12-08', '2026-12-08', 1)").run();
      const store = new StatusStore(db);
      const features = { runs, lifts: fc() };
      const t0 = Date.parse('2026-12-08T17:00:00Z'); // 10 AM in Vail
      const runsIn = [{ name: 'Coyote Crossing', open: true }, { name: 'Practice Parkway', open: false }, { name: 'Cut-off', open: false }, { name: 'Ski School Ledges', open: true }];
      store.put(resort, { source_time: t0, lifts: [], runs: runsIn }, null, features);
      expect(store.get(resort, features)!.links!.map((l) => l.osm_id)).toEqual(['p']);
      // A rider goes down the cut-off.
      const fixes = ride([-200, 3], [58, 3], [62, 50], [60, 200]);
      const ins = db.prepare('INSERT INTO points (rider_id, src, t, trip_id, day, lat, lon, merged, seq) VALUES (?, 0, ?, ?, ?, ?, ?, 1, ?)');
      fixes.forEach((c, i) => ins.run('r', t0 + 1000 * (60 + i), 't', '2026-12-08', c[1], c[0], i));
      db.prepare(`INSERT INTO segments (rider_id, trip_id, day, idx, type, start, "end", vertical_m, distance_m, top_speed_mps) VALUES ('r', 't', '2026-12-08', 0, 'run', ?, ?, 100, 400, 10)`).run(t0 + 60_000, t0 + 1000 * (60 + fixes.length));
      expect(store.linksChanged(resort, features, '2026-12-08')).toBe(true);
      const links = store.get(resort, features)!.links!;
      expect(links.map((l) => l.osm_id).sort()).toEqual(['p', 'x']);
      expect(east(links.find((l) => l.osm_id === 'p')!)).toBeLessThan(70);
      expect(store.linksChanged(resort, features, '2026-12-08')).toBe(false);
      expect(store.linksChanged(resort, features, '2026-12-07')).toBe(false);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
