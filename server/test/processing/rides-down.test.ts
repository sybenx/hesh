// Riding a gondola down, from real phone tracks (Vail, 2026-12-07): the
// rides down came out as runs on the piste under the gondola.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { explainRiderDay, processRiderDay, type ProcPoint, type ResortFeatures } from '../../src/processing/index.js';

interface Fixture {
  origin: [number, number];
  features: ResortFeatures;
  tracks: Record<string, { t0: number; rows: Array<[number, number, number, number | null, number | null, number | null, number | null]> }>;
}
const fx = JSON.parse(readFileSync(new URL('../fixtures/eagle-bahn-rides-down.json', import.meta.url), 'utf8')) as Fixture;

function track(key: string): ProcPoint[] {
  const { t0, rows } = fx.tracks[key];
  return rows.map(([dt, lat, lon, alt, p, spd, acc]) => {
    const pt: ProcPoint = { t: t0 + dt, lat: fx.origin[0] + lat / 1e6, lon: fx.origin[1] + lon / 1e6, src: 'phone' };
    if (alt !== null) pt.alt = alt;
    if (p !== null) pt.p = p;
    if (spd !== null) pt.spd = spd;
    if (acc !== null) pt.acc = acc;
    return pt;
  });
}

const EAGLE = 'way/17038066';
const local = (t0: number, hhmmss: string) => {
  // Times in the fixture's day, Mountain Standard Time (UTC-7).
  const d = new Date(t0);
  const [h, m, s] = hhmmss.split(':').map(Number);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h + 7, m, s);
};

describe('riding a gondola down', () => {
  it('a ride down while the line slows for minutes at a time is a lift ride, not a run under it', () => {
    const pts = track('a');
    const t0 = fx.tracks.a.t0;
    const r = processRiderDay(pts, [], fx.features);
    const lifts = r.segments.filter((s) => s.type === 'lift');
    // Down (13:41-13:50 local), then up (13:51-14:00).
    expect(lifts.map((s) => s.osm_id)).toEqual([EAGLE, EAGLE]);
    const [down, up] = lifts;
    expect(Math.abs(down.start - local(t0, '13:41:36'))).toBeLessThan(30_000);
    expect(Math.abs(down.end - local(t0, '13:50:26'))).toBeLessThan(30_000);
    expect(down.vertical_m).toBeLessThan(5);
    expect(up.vertical_m).toBeGreaterThan(600);
    expect(r.segments.filter((s) => s.type === 'run')).toEqual([]);
    expect(r.stats.run_count).toBe(0);
    expect(r.stats.vertical_m).toBe(0);

    // What let it through: flat reported speed within each window although the whole ride is not.
    const ex = explainRiderDay(pts, [], fx.features);
    const c = ex.lifts.find((x) => x.ok && x.origin === 'line-down' && x.line === 'Eagle Bahn Gondola');
    expect(c?.m?.dopCv).toBeGreaterThan(0.1);
    expect(c?.m?.dopWin).toBeLessThan(0.06);
  });

  it('a ride down with a minute of far-off Wi-Fi or cell fixes in the middle is one lift ride', () => {
    const pts = track('b');
    const t0 = fx.tracks.b.t0;
    const r = processRiderDay(pts, [], fx.features);
    const lifts = r.segments.filter((s) => s.type === 'lift');
    expect(lifts.map((s) => s.osm_id)).toEqual([EAGLE]);
    expect(Math.abs(lifts[0].start - local(t0, '14:08:21'))).toBeLessThan(30_000);
    expect(Math.abs(lifts[0].end - local(t0, '14:16:35'))).toBeLessThan(30_000);
    expect(r.stats.run_count).toBe(0);
  });
});
