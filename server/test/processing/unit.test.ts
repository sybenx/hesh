// Edge cases, contract shape, determinism and speed.
import { describe, expect, it } from 'vitest';
import { baroAltitude } from '../../src/processing/altitude.js';
import { despike, sanitize, type CleanStats } from '../../src/processing/clean.js';
import { explainRiderDay, processRiderDay, type ProcEvent, type ProcPoint, type ProcResult, type ResortFeatures } from '../../src/processing/index.js';
import { topSpeed } from '../../src/processing/stats.js';
import { Rider, Rng } from './synth/rider.js';
import { marathonDay, phoneInLodge, scenarios } from './synth/scenarios.js';
import { phone } from './synth/sensors.js';
import { featureCollections, LIFTS, PISTES, ROADS, toLatLon, type XY } from './synth/world.js';

const all = scenarios();
const byName = (n: string) => all.find((s) => s.name === n)!;
const stats = (): CleanStats => ({ input: 0, invalid: 0, inaccurate: 0, duplicates: 0, spikes: 0, covered: 0 });
const T0 = Date.UTC(2026, 11, 8, 16, 0, 0);

/**
 * Four laps, one fix per 30 s: 2 min in the line, up a straight lift at
 * 5 m/s (8 fixes), straight back down beside it at about 9 m/s (4 fixes).
 */
function sparseLaps(withSpeed: boolean): ProcPoint[] {
  const pts: ProcPoint[] = [];
  let t = T0;
  let y = 0;
  const add = (v: number) => {
    const [lat, lon] = toLatLon(0, y);
    pts.push({ t, lat, lon, src: withSpeed ? 'phone' : 'owntracks', acc: 5, ...(withSpeed ? { spd: v } : {}) });
  };
  for (let lap = 0; lap < 4; lap++) {
    for (let k = 0; k < 4; k++, t += 30_000) add(0);
    for (let k = 0; k < 8; k++, t += 30_000, y += 150) add(5);
    for (let k = 0; k < 4; k++, t += 30_000, y -= 270 + 30 * (k % 2)) add(9);
    y = 0;
  }
  return pts;
}

function checkShape(r: ProcResult): void {
  for (const s of r.segments) {
    expect(['run', 'lift', 'idle', 'walk', 'hop']).toContain(s.type);
    for (const v of [s.start, s.end, s.vertical_m, s.distance_m, s.top_speed_mps]) expect(Number.isFinite(v)).toBe(true);
    expect(s.vertical_m).toBeGreaterThanOrEqual(0);
    expect(s.distance_m).toBeGreaterThanOrEqual(0);
    expect(s.top_speed_mps).toBeGreaterThanOrEqual(0);
    for (const v of [s.osm_id, s.name, s.difficulty]) expect(v === null || typeof v === 'string').toBe(true);
  }
  const st = r.stats;
  for (const v of [st.vertical_m, st.distance_m, st.top_speed_mps, st.run_count]) expect(Number.isFinite(v)).toBe(true);
  expect(Number.isInteger(st.run_count)).toBe(true);
  expect(st.biggest_air_ms === null || Number.isInteger(st.biggest_air_ms)).toBe(true);
  expect(st.run_count).toBe(r.segments.filter((s) => s.type === 'run').length);
}

describe('odd input', () => {
  it('handles no points', () => {
    const r = processRiderDay([], [], null);
    expect(r).toEqual({ merged: [], segments: [], stats: { vertical_m: 0, distance_m: 0, top_speed_mps: 0, run_count: 0, named_runs: [], biggest_air_ms: null } });
  });

  it('handles one point and two points', () => {
    const p: ProcPoint = { t: T0, lat: 39.5, lon: -106.1, src: 'phone', alt: 2500 };
    const one = processRiderDay([p], [], null);
    expect(one.merged).toHaveLength(1);
    expect(one.segments).toEqual([]);
    const two = processRiderDay([p, { ...p, t: T0 + 1000 }], [], null);
    expect(two.segments).toHaveLength(1);
    expect(two.segments[0].type).toBe('idle');
    checkShape(two);
  });

  it('drops invalid fixes and values without throwing', () => {
    const good: ProcPoint = { t: T0, lat: 39.5, lon: -106.1, src: 'phone' };
    const bad = [
      { ...good, t: NaN },
      { ...good, lat: 91 },
      { ...good, lon: 200 },
      { ...good, lat: 0, lon: 0 },
      { ...good, t: -5 },
      { ...good, lat: Infinity },
      null,
      undefined,
      { ...good, t: T0 + 3000, acc: 500 },
    ] as unknown as ProcPoint[];
    const odd: ProcPoint[] = [
      { ...good, t: T0 + 1000, alt: 1e6, p: -5, spd: -1, acc: 0 },
      { ...good, t: T0 + 2000, alt: Number.NaN, spd: 900 },
      { ...good, t: T0 + 4000, src: 'satellite' as never },
    ];
    const r = processRiderDay([good, ...bad, ...odd], [{ t: NaN, type: 'jump', airtime_ms: 500 }, null as never], { runs: null, lifts: undefined } as unknown as ResortFeatures);
    expect(r.merged.map((m) => m.t)).toEqual([T0, T0 + 1000, T0 + 2000, T0 + 4000]);
    expect(r.merged[1].alt).toBeUndefined();
    checkShape(r);
  });

  it('keeps one of two fixes with the same source and time, the more accurate', () => {
    const s = stats();
    const { fixes } = sanitize(
      [
        { t: T0, lat: 39.5, lon: -106.1, src: 'phone', acc: 20 },
        { t: T0, lat: 39.5001, lon: -106.1, src: 'phone', acc: 5 },
        { t: T0, lat: 39.5, lon: -106.1, src: 'garmin' },
      ],
      s,
    );
    expect(fixes).toHaveLength(2);
    expect(fixes.find((f) => f.src === 'phone')!.acc).toBe(5);
    expect(s.duplicates).toBe(1);
  });

  it('keeps a phone left tracking on a lodge table all day idle (review fix 1)', { timeout: 60_000 }, () => {
    for (const [tag, o] of [
      ['GPS altitude only', {}],
      ['steady barometer', { baro: true }],
      ['11 m wander', { noise: 0.5 }],
      ['44 m wander', { noise: 2 }],
    ] as const) {
      const sc = phoneInLodge(o);
      expect(sc.points.length, tag).toBeGreaterThan(25_000);
      const r = processRiderDay(sc.points, sc.events, sc.features);
      expect(r.segments.map((s) => s.type), tag).toEqual(['idle']);
      expect(r.stats.run_count, tag).toBe(0);
      expect(r.stats.distance_m, tag).toBe(0);
      expect(r.segments[0].distance_m, tag).toBeLessThan(200);
    }
  });

  it('ignores fixes from a clock reset to 1970 or days away (review nit)', () => {
    // One stray fix used to stretch the day to 56 years of 5 s cells.
    const sc = byName('chairlift');
    const clean = processRiderDay(sc.points, sc.events, sc.features);
    const stray = [{ ...sc.points[0], t: 1000 }, { ...sc.points[5], t: sc.points[5].t + 40 * 3_600_000 }];
    const t0 = performance.now();
    const ex = explainRiderDay([...sc.points, ...stray], sc.events, sc.features);
    expect(performance.now() - t0).toBeLessThan(5000);
    expect(ex.clean.invalid).toBe(2);
    expect(ex.result.segments.map((s) => `${s.type} ${s.name}`)).toEqual(clean.segments.map((s) => `${s.type} ${s.name}`));
    expect(ex.result.stats).toEqual(clean.stats);
  });

  it('handles a whole day spent indoors as one idle stretch', () => {
    const rng = new Rng(3);
    const pts: ProcPoint[] = [];
    for (let i = 0; i < 4 * 3600; i++) {
      const [lat, lon] = toLatLon(20 * rng.normal(), 20 * rng.normal());
      pts.push({ t: T0 + i * 1000, lat, lon, src: 'phone', acc: 30, alt: 2500 + 10 * rng.normal(), spd: Math.abs(rng.normal()) });
    }
    const r = processRiderDay(pts, [], featureCollections());
    expect(r.segments.map((s) => s.type)).toEqual(['idle']);
    expect(r.stats.run_count).toBe(0);
  });
});

describe('determinism', () => {
  it('gives the same answer twice and for any input order', () => {
    const sc = byName('full-day');
    const a = processRiderDay(sc.points, sc.events, sc.features);
    const b = processRiderDay(sc.points, sc.events, sc.features);
    expect(b).toEqual(a);
    const rng = new Rng(11);
    const shuffled = [...sc.points];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(rng.next() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    expect(processRiderDay(shuffled, [...sc.events].reverse(), sc.features)).toEqual(a);
  });

  it('does not modify its input', () => {
    const sc = byName('chairlift');
    const before = JSON.stringify([sc.points, sc.events, sc.features]);
    processRiderDay(sc.points, sc.events, sc.features);
    expect(JSON.stringify([sc.points, sc.events, sc.features])).toBe(before);
  });
});

describe('merged track', () => {
  it('only holds input fixes, by source and time, sorted', () => {
    const sc = byName('garmin-overlay');
    const r = processRiderDay(sc.points, sc.events, sc.features);
    const keys = new Set(sc.points.map((p) => `${p.src}|${p.t}`));
    for (let i = 0; i < r.merged.length; i++) {
      expect(keys.has(`${r.merged[i].src}|${r.merged[i].t}`)).toBe(true);
      if (i) expect(r.merged[i].t).toBeGreaterThan(r.merged[i - 1].t);
    }
    checkShape(r);
  });

  it('prefers Garmin where it overlaps the phone and fills the rest from the phone', () => {
    const sc = byName('garmin-overlay');
    const r = processRiderDay(sc.points, sc.events, sc.features);
    const g = sc.points.filter((p) => p.src === 'garmin').map((p) => p.t);
    const g0 = Math.min(...g);
    const g1 = Math.max(...g);
    const inside = r.merged.filter((m) => m.t >= g0 && m.t <= g1);
    expect(inside.every((m) => m.src === 'garmin')).toBe(true);
    expect(r.merged.some((m) => m.src === 'phone' && m.t < g0)).toBe(true);
    expect(r.merged.some((m) => m.src === 'phone' && m.t > g1)).toBe(true);
    // Altitudes lined up: no step where the source changes.
    for (let i = 1; i < r.merged.length; i++) {
      const a = r.merged[i - 1];
      const b = r.merged[i];
      if (a.src !== b.src && b.t - a.t < 5000) expect(Math.abs(b.alt! - a.alt!)).toBeLessThan(6);
    }
  });

  it('carries a best altitude that follows the true one, barometer-calibrated through the weather', () => {
    for (const name of ['chairlift', 'lunch', 'full-day', 'no-baro']) {
      const sc = byName(name);
      const r = processRiderDay(sc.points, sc.events, sc.features);
      const truth = new Map(sc.track.map((s) => [s.t, s.z]));
      const err = r.merged.filter((m) => truth.has(m.t)).map((m) => m.alt! - truth.get(m.t)!);
      err.sort((a, b) => a - b);
      const spread = err[Math.floor(0.95 * err.length)] - err[Math.floor(0.05 * err.length)];
      // A barometer keeps the shape to a few meters all day (the offset is the GPS datum);
      // GPS altitude alone wanders by tens of meters.
      expect(spread, name).toBeLessThan(name === 'no-baro' ? 40 : 12);
    }
  });

  it('drops spikes in sparse data that the chain test lets through (review nit)', () => {
    // A spike moves the position, not the reported speed. With speeds, every
    // spike in the middle of a lift ride (straight) or a stop (still) is
    // caught; without (OwnTracks), the plain out-and-back ones while standing.
    // At a boarding or unloading, or mid-run on a winding piste, a spike can
    // look like the path itself; the day must still come out the same.
    for (const [name, minJump, when] of [
      ['coarse-pings', 100, ['lift', 'idle']],
      ['battery-saver', 100, ['lift', 'idle']],
      ['coarse-gondola', 100, ['lift', 'idle']],
    ] as const) {
      const sc = byName(name);
      const rng = new Rng(17);
      const truth = new Map(sc.track.map((s) => [s.t, s.type]));
      const speed = new Map(sc.track.map((s) => [s.t, s.v]));
      const sorted = [...sc.points].sort((a, b) => a.t - b.t);
      const spiked = new Set<number>();
      // In the middle of something: the two fixes either side are the same
      // kind at a steady speed (riding along, or standing), and sparse (over 6 s
      // from both neighbours).
      const mid = (i: number) => {
        const near = [-2, -1, 0, 1, 2].map((d) => sorted[i + d].t);
        const vs = near.map((t) => speed.get(t)!);
        const steady = Math.max(...vs) < 0.5 || Math.max(...vs) <= 1.25 * Math.min(...vs);
        return near.every((t) => truth.get(t) === truth.get(sorted[i].t)) && steady && sorted[i].t - sorted[i - 1].t > 6000 && sorted[i + 1].t - sorted[i].t > 6000;
      };
      const pts = sorted.map((p, i) => {
        if (i < 2 || i > sorted.length - 3 || i % 3 !== 2 || !(when as readonly string[]).includes(truth.get(p.t)!) || !mid(i)) return p;
        spiked.add(p.t);
        const d = rng.range(minJump, 500);
        const ang = rng.range(0, 2 * Math.PI);
        return { ...p, lat: p.lat + (d * Math.sin(ang)) / 111_195, lon: p.lon + (d * Math.cos(ang)) / 85_800, acc: Math.round(rng.range(10, 40)) };
      });
      expect(spiked.size, name).toBeGreaterThanOrEqual(2);
      const r = processRiderDay(pts, sc.events, sc.features);
      expect(r.merged.filter((m) => spiked.has(m.t)).map((m) => new Date(m.t).toISOString().slice(11, 19)), name).toEqual([]);
      expect(r.merged.length, name).toBeGreaterThanOrEqual(0.97 * (new Set(sorted.map((p) => p.t)).size - spiked.size));
      const clean = processRiderDay(sc.points, sc.events, sc.features);
      expect(r.segments.map((s) => `${s.type} ${s.name}`), name).toEqual(clean.segments.map((s) => `${s.type} ${s.name}`));
    }
    // No reported speeds (OwnTracks): standing 20 min, a fix every 40 s, every third one thrown 150-500 m.
    const rng = new Rng(5);
    const pts: ProcPoint[] = [];
    const spiked = new Set<number>();
    for (let i = 0; i < 30; i++) {
      const throwIt = i % 3 === 2 && i < 28;
      const d = throwIt ? rng.range(150, 500) : 4 * rng.normal();
      const ang = rng.range(0, 2 * Math.PI);
      const [lat, lon] = toLatLon(d * Math.cos(ang), d * Math.sin(ang));
      if (throwIt) spiked.add(T0 + i * 40_000);
      pts.push({ t: T0 + i * 40_000, lat, lon, src: 'owntracks', acc: throwIt ? Math.round(rng.range(10, 40)) : 8 });
    }
    const r = processRiderDay(pts, [], null);
    expect(r.merged.filter((m) => spiked.has(m.t))).toEqual([]);
    expect(r.merged).toHaveLength(30 - spiked.size);
  });

  it('drops sparse spikes that hold for two or three fixes (review nit)', () => {
    // A phone stuck on a wrong Wi-Fi position for a minute: two or three
    // fixes in a row moved by the same 150-500 m, speeds untouched, while
    // riding a lift or standing in its line. One fix per 30 s.
    const rng = new Rng(23);
    const clean = sparseLaps(true);
    const pts = clean.map((p) => ({ ...p }));
    const spiked = new Set<number>();
    for (let lap = 0; lap < 4; lap++) {
      for (const [from, m] of [
        [lap * 16 + 1, 2],
        [lap * 16 + 6 + (lap % 3), 2 + (lap % 2)],
      ]) {
        const d = rng.range(150, 500);
        const ang = rng.range(0, 2 * Math.PI);
        const acc = Math.round(rng.range(10, 40));
        for (let j = from; j < from + m; j++) {
          spiked.add(pts[j].t);
          pts[j] = { ...pts[j], lat: pts[j].lat + (d * Math.sin(ang)) / 111_195, lon: pts[j].lon + (d * Math.cos(ang)) / 85_800, acc };
        }
      }
    }
    const r = processRiderDay(pts, [], null);
    const left = r.merged.filter((f) => spiked.has(f.t)).length;
    expect(left).toBeLessThanOrEqual(0.25 * spiked.size);
    expect(r.merged.length - left).toBe(clean.length - spiked.size);
    const ref = processRiderDay(clean, [], null);
    expect(r.segments.map((s) => s.type)).toEqual(ref.segments.map((s) => s.type));
    // Coarse live pings on the synthetic resort: the day comes out the same.
    for (const name of ['coarse-gondola', 'coarse-pings']) {
      const sc = byName(name);
      const truth = new Map(sc.track.map((s) => [s.t, s.type]));
      const sorted = [...sc.points].sort((a, b) => a.t - b.t);
      const held = sorted.map((p) => ({ ...p }));
      let n = 0;
      for (let i = 3; i + 6 < sorted.length; i++) {
        const span = sorted.slice(i - 2, i + 5);
        if (!span.every((p) => truth.get(p.t) === 'lift') || !rng.chance(0.5)) continue;
        const d = rng.range(150, 500);
        const ang = rng.range(0, 2 * Math.PI);
        for (let j = i; j < i + 2; j++) held[j] = { ...held[j], lat: held[j].lat + (d * Math.sin(ang)) / 111_195, lon: held[j].lon + (d * Math.cos(ang)) / 85_800, acc: 25 };
        n += 2;
        i += 6;
      }
      expect(n, name).toBeGreaterThanOrEqual(2);
      const a = processRiderDay(held, sc.events, sc.features);
      const b = processRiderDay(sc.points, sc.events, sc.features);
      expect(a.segments.map((s) => `${s.type} ${s.name}`), name).toEqual(b.segments.map((s) => `${s.type} ${s.name}`));
    }
  });

  it('keeps every fix of sparse laps that turn back at the top', () => {
    // Up a straight lift at 5 m/s and straight back down beside it at 9 m/s,
    // one fix per 30 s with speeds (battery saver), or none (OwnTracks): out
    // and back at the top, but at the speeds the phone reported, or moving.
    for (const withSpeed of [true, false]) {
      const pts = sparseLaps(withSpeed);
      const r = processRiderDay(pts, [], null);
      expect(r.merged, withSpeed ? 'with speeds' : 'without').toHaveLength(pts.length);
    }
  });

  it('keeps no fix far from where the rider really was', () => {
    for (const name of ['bad-fixes', 'chairlift', 'coarse-pings', 'garmin-overlay']) {
      const sc = byName(name);
      const r = processRiderDay(sc.points, sc.events, sc.features);
      const truth = new Map(sc.track.map((s) => [s.t, s]));
      let worst = 0;
      for (const m of r.merged) {
        const s = truth.get(m.t)!;
        const [lat, lon] = toLatLon(s.x, s.y);
        const d = Math.hypot((m.lat - lat) * 111_195, (m.lon - lon) * 111_195 * Math.cos((lat * Math.PI) / 180));
        worst = Math.max(worst, d / Math.max(60, 4 * (m.acc ?? 5)));
      }
      expect(worst, name).toBeLessThan(1);
    }
    expect(explainRiderDay(byName('bad-fixes').points, [], null).clean.spikes).toBeGreaterThan(50);
  });
});

describe('features', () => {
  it('reads OSM-shaped properties in their common variants', () => {
    const fc = featureCollections();
    const runs = fc.runs.features.map((f, i) => {
      const p = { ...(f.properties as Record<string, unknown>) };
      if (i % 3 === 0) {
        // Exported with the osmium id on the feature, and difficulty without the prefix.
        delete p.osm_id;
        p.difficulty = p['piste:difficulty'];
        delete p['piste:difficulty'];
        return { ...f, id: (f.properties as Record<string, unknown>).osm_id as string, properties: p };
      }
      if (i % 3 === 1 && p.name) {
        p['piste:name'] = p.name;
        p.name = 'Some Road';
      }
      return { ...f, properties: p };
    });
    const junk: GeoJSON.Feature[] = [
      { type: 'Feature', properties: { name: 'Broken' }, geometry: null as unknown as GeoJSON.Geometry },
      { type: 'Feature', properties: { name: 'Empty' }, geometry: { type: 'LineString', coordinates: [] } },
      { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [-106.1, 39.5] } },
    ];
    const lifts: GeoJSON.Feature[] = fc.lifts.features.map((f) => ({ ...f, geometry: f.geometry.type === 'LineString' ? { type: 'MultiLineString' as const, coordinates: [f.geometry.coordinates] } : f.geometry }));
    lifts.push({ type: 'Feature', properties: { aerialway: 'zip_line', name: 'Zipper' }, geometry: { type: 'LineString', coordinates: [[-106.1, 39.5], [-106.11, 39.51]] } });
    const features: ResortFeatures = { runs: { type: 'FeatureCollection', features: [...runs, ...junk] }, lifts: { type: 'FeatureCollection', features: [...lifts, ...junk] } };
    const sc = byName('cat-track');
    const r = processRiderDay(sc.points, sc.events, features);
    const run = r.segments.find((s) => s.type === 'run')!;
    expect(run.name).toBe('Juniper, then Big Dipper');
    expect(run.trails!.map((t) => t.osm_id)).toEqual(['way/1003', 'way/1001']);
    expect(run.osm_id).toBe('way/1001');
    expect(run.difficulty).toBe('intermediate');
    expect(r.segments.find((s) => s.type === 'lift')!.name).toBe('Eagle Express');
    const sc2 = byName('chairlift');
    const r2 = processRiderDay(sc2.points, sc2.events, features);
    // Juniper (index 2) had its name moved to piste:name and a road name put in name.
    expect(r2.stats.named_runs).toEqual(['Juniper']);
  });

  it('copes with lifts drawn top to bottom', () => {
    const fc = featureCollections();
    const flipped: ResortFeatures = {
      runs: fc.runs,
      lifts: {
        type: 'FeatureCollection',
        features: fc.lifts.features.map((f) => (f.geometry.type === 'LineString' ? { ...f, geometry: { ...f.geometry, coordinates: [...f.geometry.coordinates].reverse() } } : f)),
      },
    };
    for (const name of ['chairlift', 'download', 'mid-station', 'magic-carpet', 'owntracks']) {
      const sc = byName(name);
      const want = processRiderDay(sc.points, sc.events, sc.features).segments.map((s) => `${s.type} ${s.name}`);
      const got = processRiderDay(sc.points, sc.events, flipped).segments.map((s) => `${s.type} ${s.name}`);
      expect(got, name).toEqual(want);
    }
  });

  it('keeps one ride when a gondola is mapped as two ways meeting at its mid-station', () => {
    const fc = featureCollections();
    const split: GeoJSON.Feature[] = [];
    for (const f of fc.lifts.features) {
      const p = f.properties as Record<string, unknown>;
      if (p.name !== 'Gondola One' || f.geometry.type !== 'LineString') {
        split.push(f);
        continue;
      }
      const c = f.geometry.coordinates;
      split.push({ ...f, properties: { ...p, osm_id: 'way/2001', name: 'Gondola One' }, geometry: { type: 'LineString', coordinates: c.slice(0, 2) } });
      split.push({ ...f, properties: { ...p, osm_id: 'way/2101', name: 'Gondola One' }, geometry: { type: 'LineString', coordinates: c.slice(1) } });
    }
    const features: ResortFeatures = { runs: fc.runs, lifts: { type: 'FeatureCollection', features: split } };
    for (const name of ['gondola', 'download', 'mid-station', 'full-day']) {
      const sc = byName(name);
      const want = processRiderDay(sc.points, sc.events, sc.features).segments.map((s) => `${s.type} ${s.name}`);
      const got = processRiderDay(sc.points, sc.events, features).segments.map((s) => `${s.type} ${s.name}`);
      expect(got, name).toEqual(want);
    }
  });

  it('splits the same with an empty package as with none, just without names', () => {
    const sc = byName('chairlift');
    const empty: ResortFeatures = { runs: { type: 'FeatureCollection', features: [] }, lifts: { type: 'FeatureCollection', features: [] } };
    const a = processRiderDay(sc.points, sc.events, empty);
    const b = processRiderDay(sc.points, sc.events, null);
    expect(a).toEqual(b);
    expect(a.segments.every((s) => s.name === null && s.osm_id === null)).toBe(true);
    expect(a.segments.map((s) => s.type)).toEqual(processRiderDay(sc.points, sc.events, sc.features).segments.map((s) => s.type));
  });
});

/**
 * Up Eagle Express, down the top of Juniper to the Ridge Road cat track,
 * then `across` along the cat track (about 2% down over 560 m), then on
 * down Ridge Road and Big Dipper. Returns what the phone recorded, with
 * the rider's jumps, and when the stretch across began and ended.
 */
function acrossTheFlats(seed: number, across: (r: Rider) => void): { points: ProcPoint[]; events: ProcEvent[]; t0: number; t1: number } {
  const r = new Rider(T0, [-905, 1320], seed);
  r.queue(60, LIFTS.eagle.pts[0]);
  r.ride(LIFTS.eagle);
  r.ski([[-990, 3280], [-840, 2800], [-1056, 2350]], { name: 'Juniper' });
  r.stand(20);
  const t0 = r.t;
  across(r);
  const t1 = r.t;
  r.ski([[-500, 2320], [-100, 2270], [250, 2210], [500, 2150]], { endStop: false });
  r.ski(PISTES.connector.pts, { endStop: false });
  r.ski([[500, 1980], [560, 1800], [420, 1100], [200, 500], [20, 30]], {});
  r.stand(60);
  const ph = phone(r, { seed: seed + 100 });
  const jumps: ProcEvent[] = r.jumps.map((j) => ({ t: j.t, type: 'jump', airtime_ms: j.airtime_ms }));
  return { points: ph.points, events: [...ph.events, ...jumps], t0, t1 };
}

const RIDGE_EAST: XY[] = [[-1056, 2350], [-780, 2335], [-500, 2320]];
const overlapS = (s: { start: number; end: number }, t0: number, t1: number) => Math.max(0, Math.min(s.end, t1) - Math.max(s.start, t0)) / 1000;

describe('walks and hops (0.9.4)', () => {
  const features = featureCollections();

  it('tells a walk across a flat stretch from the runs either side, and counts it toward no total', () => {
    for (const seed of [3, 4, 5]) {
      const day = acrossTheFlats(seed, (r) => r.move(RIDGE_EAST, 1.1, { pauseEvery: 60, pauseS: 20 }));
      const res = processRiderDay(day.points, day.events, features);
      checkShape(res);
      const walks = res.segments.filter((s) => s.type === 'walk');
      expect(walks, `seed ${seed}`).toHaveLength(1);
      expect(overlapS(walks[0], day.t0, day.t1), `seed ${seed}`).toBeGreaterThan(0.8 * (day.t1 - day.t0) / 1000);
      expect(walks[0].distance_m).toBeGreaterThan(450);
      expect(walks[0].vertical_m).toBeLessThan(10);
      // Juniper above it, Ridge Road and Big Dipper below it: two runs, and no run time on the walk.
      expect(res.stats.run_count, `seed ${seed}`).toBe(2);
      for (const run of res.segments.filter((s) => s.type === 'run')) expect(overlapS(run, day.t0, day.t1)).toBeLessThan(20);
      const runs = res.segments.filter((s) => s.type === 'run');
      expect(res.stats.distance_m).toBeCloseTo(runs.reduce((a, s) => a + s.distance_m, 0), 0);
      expect(res.stats.vertical_m).toBeCloseTo(runs.reduce((a, s) => a + s.vertical_m, 0), 0);
    }
  });

  it('calls it a hop when the phone felt many short airs on the way, and those airs are not the day\'s biggest air', () => {
    for (const seed of [3, 4, 5]) {
      const day = acrossTheFlats(seed, (r) => {
        const from = r.t;
        r.move(RIDGE_EAST, 1.5, { pauseEvery: 45, pauseS: 15 });
        for (let t = from + 4000; t < r.t - 2000; t += 3000) r.jumps.push({ t, airtime_ms: 260 + ((t / 1000) % 7) * 20 });
      });
      const res = processRiderDay(day.points, day.events, features);
      const hops = res.segments.filter((s) => s.type === 'hop');
      expect(hops, `seed ${seed}`).toHaveLength(1);
      expect(overlapS(hops[0], day.t0, day.t1)).toBeGreaterThan(0.8 * (day.t1 - day.t0) / 1000);
      expect(res.segments.some((s) => s.type === 'walk')).toBe(false);
      expect(res.stats.run_count).toBe(2);
      expect(res.stats.biggest_air_ms).toBeNull();
    }
  });

  it('calls a steady 4 km/h down a 20% slope off the trails a walk', () => {
    for (const seed of [3, 4, 5]) {
      const r = new Rider(T0, [-905, 1320], seed);
      r.queue(60, LIFTS.eagle.pts[0]);
      r.ride(LIFTS.eagle);
      r.stand(30);
      const t0 = r.t;
      // 100-200 m beside Juniper, down the same slope.
      r.move([[-1000, 3300], [-1150, 3100], [-1000, 2700]], 1.15, { pauseEvery: 90, pauseS: 15 });
      const t1 = r.t;
      r.ski([[-1000, 2700], [-1080, 2300], [-890, 1800], [-905, 1320]], { name: 'Juniper' });
      r.stand(60);
      const ph = phone(r, { seed: seed + 100 });
      const res = processRiderDay(ph.points, ph.events, features);
      const walks = res.segments.filter((s) => s.type === 'walk');
      expect(walks, `seed ${seed}`).toHaveLength(1);
      expect(overlapS(walks[0], t0, t1)).toBeGreaterThan(0.8 * (t1 - t0) / 1000);
      expect(res.stats.run_count).toBe(1);
    }
  });

  it('calls the same pace down a mapped trail sliding, as Ben and a friend did on 2026-12-06', () => {
    for (const seed of [3, 4, 5]) {
      const r = new Rider(T0, [-905, 1320], seed);
      r.queue(60, LIFTS.eagle.pts[0]);
      r.ride(LIFTS.eagle);
      r.stand(30);
      const t0 = r.t;
      r.move([[-990, 3280], [-840, 2800]], 1.15, { pauseEvery: 90, pauseS: 15 });
      r.ski([[-840, 2800], [-1080, 2300], [-890, 1800], [-905, 1320]], { name: 'Juniper' });
      r.stand(60);
      const ph = phone(r, { seed: seed + 100 });
      const res = processRiderDay(ph.points, ph.events, features);
      expect(res.segments.filter((s) => s.type === 'walk' || s.type === 'hop'), `seed ${seed}`).toEqual([]);
      const runs = res.segments.filter((s) => s.type === 'run');
      expect(runs, `seed ${seed}`).toHaveLength(1);
      expect(Math.abs(runs[0].start - t0) / 1000, `seed ${seed}`).toBeLessThanOrEqual(30);
    }
  });

  it('keeps a sideslip and a slow careful run down a 20% slope runs', () => {
    for (const [seed, steady] of [[3, 0.7], [4, 0.7], [5, 1.6], [6, 1.6]]) {
      const r = new Rider(T0, [-905, 1320], seed);
      r.queue(60, LIFTS.eagle.pts[0]);
      r.ride(LIFTS.eagle);
      r.ski([[-990, 3280], [-840, 2800]], { name: 'Juniper', steady, turnA: 0 });
      r.ski([[-840, 2800], [-1080, 2300], [-890, 1800], [-905, 1320]], { name: 'Juniper' });
      r.stand(60);
      const ph = phone(r, { seed: seed + 100 });
      const res = processRiderDay(ph.points, ph.events, features);
      expect(res.segments.filter((s) => s.type === 'walk' || s.type === 'hop'), `seed ${seed}`).toEqual([]);
      expect(res.stats.run_count).toBe(1);
    }
  });

  it('finds no walk or hop in lift lines, on carpets, in a lodge or in a run with a bootpack', () => {
    for (const name of ['lift-line', 'chairlift', 'magic-carpet', 'magic-carpet-saver', 'lift-stall', 'skate-hike', 'cat-track', 'under-chair-no-speed', 'jumps', 'lodge']) {
      const sc = name === 'lodge' ? phoneInLodge() : byName(name);
      const res = processRiderDay(sc.points, sc.events, sc.features);
      expect(res.segments.filter((s) => s.type === 'walk' || s.type === 'hop').map((s) => s.type), name).toEqual([]);
    }
  });

  it('finds the walks from the bus and to the car, and none in either', () => {
    for (const seed of [25, 26, 27]) {
      const r = new Rider(T0, ROADS.valley[0], seed);
      r.drive(ROADS.valley, { speed: 11, stops: [0.3, 0.65] });
      const w0 = r.t;
      r.walk([[-40, -120], [-20, -60], [0, -8]]);
      const w1 = r.t;
      r.queue(60, LIFTS.gondola.pts[0]);
      r.ride(LIFTS.gondola);
      r.ski(PISTES.bigDipper.pts, { name: 'Big Dipper' });
      const w2 = r.t;
      r.walk([[20, 30], [60, -60]]);
      const w3 = r.t;
      r.drive(ROADS.upperLot, { speed: 9 });
      r.stand(30);
      const ph = phone(r, { seed: seed + 100 });
      const res = processRiderDay(ph.points, ph.events, features);
      const walks = res.segments.filter((s) => s.type === 'walk' || s.type === 'hop');
      for (const w of walks) expect(overlapS(w, w0 - 10_000, w1 + 10_000) + overlapS(w, w2 - 10_000, w3 + 10_000), `seed ${seed}`).toBeCloseTo((w.end - w.start) / 1000, 0);
      expect(walks.length, `seed ${seed}`).toBeGreaterThanOrEqual(1);
      expect(res.stats.run_count).toBe(1);
    }
  });

  it('leaves a walk off the ski area idle', () => {
    const day = acrossTheFlats(3, (r) => r.move(RIDGE_EAST, 1.1, { pauseEvery: 60, pauseS: 20 }));
    const [, lonCut] = toLatLon(-800, 0);
    // The ski area ends partway along the cat track: most of the walk is off it.
    const res = processRiderDay(day.points, day.events, features, { onArea: (_lat, lon) => lon < lonCut });
    expect(res.segments.some((s) => s.type === 'walk')).toBe(false);
    expect(processRiderDay(day.points, day.events, features, { onArea: () => true }).segments.some((s) => s.type === 'walk')).toBe(true);
  });
});

describe('stats', () => {
  it('lists named runs once each, in the order first skied', () => {
    const sc = byName('full-day');
    const r = processRiderDay(sc.points, sc.events, sc.features);
    expect(r.stats.named_runs).toEqual(['Big Dipper', 'Sunrise Bowl', 'Lift Line', 'Ptarmigan', 'Lower Main', 'Cornice', 'Juniper']);
    expect(r.stats.vertical_m).toBeCloseTo(r.segments.filter((s) => s.type === 'run').reduce((a, s) => a + s.vertical_m, 0), 0);
  });

  it('gives null air with no jumps, and ignores jumps outside runs', () => {
    const sc = byName('gondola');
    expect(processRiderDay(sc.points, [], sc.features).stats.biggest_air_ms).toBeNull();
    const lift = processRiderDay(sc.points, [], sc.features).segments.find((s) => s.type === 'lift')!;
    expect(processRiderDay(sc.points, [{ t: (lift.start + lift.end) / 2, type: 'jump', airtime_ms: 900 }], sc.features).stats.biggest_air_ms).toBeNull();
  });

  it('measures top speed through a Doppler glitch and a position spike', () => {
    const s = stats();
    const pts: ProcPoint[] = [];
    for (let i = 0; i < 60; i++) {
      const v = 10 + 5 * Math.sin(i / 10); // up to 15 m/s
      const [lat, lon] = toLatLon(0, 10 * i + 50 * (1 - Math.cos(i / 10)));
      pts.push({ t: T0 + i * 1000, lat, lon, src: 'phone', acc: 4, spd: i === 30 ? 55 : v });
    }
    const { fixes } = sanitize(pts, s);
    const top = topSpeed(despike(fixes, s), 0, fixes.length - 1);
    expect(top).toBeGreaterThan(13);
    expect(top).toBeLessThan(16);
  });

  it('takes no top speed from a jump the reported speeds rule out (review nit)', () => {
    // One fix per 30 s down a run at 11-14 m/s; one fix, with a speed of 0,
    // is 700 m off: reaching it and coming back looks like 25 m/s.
    const s = stats();
    const pts: ProcPoint[] = [];
    for (let i = 0; i < 12; i++) {
      const v = 12.5 + 1.5 * Math.sin(i);
      const off = i === 6 ? 700 : 0;
      const [lat, lon] = toLatLon(off, 360 * i);
      pts.push({ t: T0 + i * 30_000, lat, lon, src: 'phone', acc: i === 6 ? 32 : 5, spd: i === 6 ? 0 : v });
    }
    const { fixes } = sanitize(pts, s);
    const kept = despike(fixes, s);
    const top = topSpeed(kept, 0, kept.length - 1);
    expect(top).toBeGreaterThan(11);
    expect(top).toBeLessThanOrEqual(14.5);
  });

  it('converts pressure to altitude', () => {
    expect(baroAltitude(1013.25)).toBeCloseTo(0, 5);
    expect(baroAltitude(700)).toBeGreaterThan(3000);
    expect(baroAltitude(700)).toBeLessThan(3050);
  });
});

describe('silences', () => {
  it('gives a ride no fix saw lift-like numbers, and keeps the runs either side apart (review fix 2)', () => {
    for (const name of ['silent-lift', 'silent-lift-no-package']) {
      const sc = byName(name);
      const r = processRiderDay(sc.points, sc.events, sc.features);
      const lift = sc.truth.filter((t) => t.type === 'lift')[1];
      const seg = r.segments.find((s) => s.type === 'lift' && s.start < lift.end && s.end > lift.start)!;
      expect(seg, name).toBeDefined();
      expect(seg.name, name).toBe(sc.features ? lift.name : null);
      expect(seg.top_speed_mps, name).toBeLessThan(7);
      expect(seg.vertical_m, name).toBeGreaterThan(0.6 * (r.segments.filter((s) => s.type === 'lift')[0].vertical_m || 1));
      const i = r.segments.indexOf(seg);
      expect(r.segments[i - 1].type, name).not.toBe('lift');
      expect(r.segments[i + 1].type, name).toBe('run');
    }
    // Climbing that slowly is a walk up (or a ride nobody can tell), not a lift: no ride is made up.
    const sc = byName('silent-lift');
    const lift = sc.truth.filter((t) => t.type === 'lift')[1];
    const late = sc.points.map((p) => (p.t > lift.end + 60_000 ? { ...p, t: p.t + 3_600_000 } : p));
    const r = processRiderDay(late, sc.events.map((e) => (e.t > lift.end + 60_000 ? { ...e, t: e.t + 3_600_000 } : e)), sc.features);
    expect(r.segments.filter((s) => s.type === 'lift')).toHaveLength(2);
    expect(r.stats.run_count).toBe(3);
  });

  it('makes no ride of a silence a phone indoors came out of with its altitude off', () => {
    // Sitting in a lodge, one fix a minute with GPS altitude only; after a
    // 7 min silence the altitude reads 120 m high for a while, having gone nowhere.
    const pts: ProcPoint[] = [];
    for (let i = 0; i < 40; i++) {
      if (i >= 15 && i < 21) continue;
      const [lat, lon] = toLatLon(3 * Math.sin(i), 3 * Math.cos(i));
      pts.push({ t: T0 + i * 60_000, lat, lon, src: 'owntracks', acc: 30, alt: 2600 + (i >= 21 && i < 30 ? 120 : 0) });
    }
    const r = processRiderDay(pts, [], null);
    expect(r.segments.map((s) => s.type)).toEqual(['idle']);
  });
});

describe('data arriving in stages', () => {
  it('splits the coarse live pings the same way as the detailed batch that replaces them', () => {
    const coarse = byName('coarse-pings');
    const detailed = byName('chairlift');
    const types = (sc: typeof coarse) => processRiderDay(sc.points, sc.events, sc.features).segments.filter((s) => s.type !== 'idle').map((s) => `${s.type} ${s.name}`);
    expect(types(coarse)).toEqual(types(detailed));
  });
});

describe('speed', () => {
  it('processes a 30k-fix day well under a second', { timeout: 60_000 }, () => {
    const sc = marathonDay();
    expect(sc.points.length).toBeGreaterThan(29_000);
    // Best of three: other work on the machine only ever adds time.
    let ms = Infinity;
    let r = processRiderDay(sc.points, sc.events, sc.features); // warm up the JIT
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      r = processRiderDay(sc.points, sc.events, sc.features);
      ms = Math.min(ms, performance.now() - t0);
    }
    console.log(`${sc.points.length} fixes, ${r.segments.length} segments, ${r.stats.run_count} runs in ${ms.toFixed(0)} ms`);
    expect(ms).toBeLessThan(1000);
    expect(r.stats.run_count).toBe(sc.truthStats.runs);
  });
});

describe('stops, short walks and lodges (0.9.17)', () => {
  const features = featureCollections();

  it('lists the stops of 15 s or more partway down a run, and none at its top or bottom', () => {
    for (const seed of [3, 4, 5]) {
      const r = new Rider(T0, [-905, 1320], seed);
      r.queue(60, LIFTS.eagle.pts[0]);
      r.ride(LIFTS.eagle);
      r.stand(40);
      r.ski(PISTES.juniper.pts, { name: 'Juniper', stops: [{ at: 0.3, dur: 40 }, { at: 0.7, dur: 8 }] });
      r.stand(60);
      const ph = phone(r, { seed: seed + 100 });
      const res = processRiderDay(ph.points, ph.events, features);
      const runs = res.segments.filter((s) => s.type === 'run');
      expect(runs, `seed ${seed}`).toHaveLength(1);
      const stops = runs[0].stops ?? [];
      expect(stops, `seed ${seed}`).toHaveLength(1);
      expect((stops[0].end - stops[0].start) / 1000).toBeGreaterThan(30);
      expect((stops[0].end - stops[0].start) / 1000).toBeLessThan(55);
    }
  });

  it('calls a minute of skating on one ski across the flat to the lift a walk', () => {
    const sc = byName('skate-to-lift');
    const res = processRiderDay(sc.points, sc.events, sc.features);
    const run = sc.truth.find((t) => t.type === 'run')!;
    const lift2 = sc.truth.filter((t) => t.type === 'lift')[1];
    const walks = res.segments.filter((s) => s.type === 'walk');
    expect(walks).toHaveLength(1);
    expect(walks[0].start).toBeGreaterThanOrEqual(run.end - 10_000);
    expect(walks[0].end).toBeLessThanOrEqual(lift2.start);
    expect((walks[0].end - walks[0].start) / 1000).toBeGreaterThan(30);
  });

  it('counts a beginner\'s slow runs, stopping every 20 s, as runs', () => {
    const sc = byName('beginner-laps');
    const res = processRiderDay(sc.points, sc.events, sc.features);
    expect(res.stats.run_count).toBe(2);
    expect(res.segments.filter((s) => s.type === 'walk' || s.type === 'hop')).toEqual([]);
  });

  /** Off the Eagle Express at its top (maybe in a lodge built around the station), then a walk of 65 m out across the slope. */
  function lodgeDay(seed: number, waitS: number, lodge: boolean) {
    const r = new Rider(T0, [-905, 1320], seed);
    r.queue(60, LIFTS.eagle.pts[0]);
    r.ride(LIFTS.eagle);
    r.stand(waitS);
    const t0 = r.t;
    r.walk([[-1000, 3300], [-935, 3300]], 1.1);
    const t1 = r.t;
    r.stand(300);
    const ph = phone(r, { seed: seed + 100 });
    const ring: XY[] = [[-1030, 3280], [-975, 3280], [-975, 3320], [-1030, 3320], [-1030, 3280]];
    const building: GeoJSON.Feature = { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [ring.map(([x, y]) => toLatLon(x, y).reverse())] } };
    const f: ResortFeatures = { ...features, ...(lodge ? { buildings: { type: 'FeatureCollection', features: [building] } } : {}) };
    return { res: processRiderDay(ph.points, ph.events, f), t0, t1 };
  }

  it('finds a short walk off a lift, also out of a station built into a lodge', () => {
    for (const seed of [3, 4, 5]) {
      for (const lodge of [false, true]) {
        const { res, t0, t1 } = lodgeDay(seed, 20, lodge);
        const walks = res.segments.filter((s) => s.type === 'walk');
        expect(walks, `seed ${seed} lodge ${lodge}`).toHaveLength(1);
        expect(overlapS(walks[0], t0, t1)).toBeGreaterThan((0.6 * (t1 - t0)) / 1000);
      }
    }
  });

  it('leaves moving about inside a lodge part of the break', () => {
    for (const seed of [3, 4, 5]) {
      expect(lodgeDay(seed, 600, false).res.segments.filter((s) => s.type === 'walk'), `seed ${seed}`).toHaveLength(1);
      expect(lodgeDay(seed, 600, true).res.segments.filter((s) => s.type === 'walk'), `seed ${seed}`).toEqual([]);
    }
  });

  it('keeps lunch whole: 10 min on a lodge deck, 70 m round to the door, a minute there, 15 min inside, then out (processing 5)', () => {
    const ring: XY[] = [[-900, 3200], [-860, 3200], [-860, 3240], [-900, 3240], [-900, 3200]];
    const building: GeoJSON.Feature = { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [ring.map(([x, y]) => toLatLon(x, y).reverse())] } };
    for (const seed of [1, 3, 5, 6, 7]) {
      for (const lodge of [false, true]) {
        const r = new Rider(T0, [-905, 1320], seed);
        r.queue(60, LIFTS.eagle.pts[0]);
        r.ride(LIFTS.eagle);
        r.stand(20);
        r.walk([[-1000, 3300], [-845, 3220]], 1.1);
        r.stand(600);
        const t0 = r.t;
        r.walk([[-845, 3220], [-845, 3255], [-880, 3255]], 1.1);
        const t1 = r.t;
        r.stand(60);
        r.walk([[-880, 3255], [-880, 3220]], 1.1);
        r.lodge(900);
        r.walk([[-880, 3220], [-880, 3255], [-1000, 3300]], 1.1);
        r.stand(30);
        const ph = phone(r, { seed: seed + 100 });
        const f: ResortFeatures = { ...features, ...(lodge ? { buildings: { type: 'FeatureCollection', features: [building] } } : {}) };
        const walks = processRiderDay(ph.points, ph.events, f).segments.filter((s) => s.type === 'walk');
        const round = walks.filter((w) => overlapS(w, t0, t1) > 0);
        if (lodge) expect(round, `seed ${seed}`).toEqual([]);
        else expect(round, `seed ${seed}`).toHaveLength(1);
      }
    }
  });
});
