import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { NameMatcher, matchStatus, type ResortStatusIn } from '../src/status.js';
import type { ResortFeatures } from '../src/processing/index.js';

// Park City's status page against its map, both as they were on 14 December 2026.
type Named = { osm_id: string; name?: string; aerialway?: string };
const x = JSON.parse(readFileSync(new URL('./fixtures/park-city-status-2026-12-14.json', import.meta.url), 'utf8')) as {
  lifts: ResortStatusIn['lifts']; runs: Array<{ name: string; open: boolean; area: string }>; map: { lifts: Named[]; runs: Named[] };
};
const fc = (list: Named[]) => ({ type: 'FeatureCollection', features: list.map((p) => ({ type: 'Feature', properties: p, geometry: { type: 'LineString', coordinates: [[0, 0], [0, 0]] } })) });
const m = matchStatus(
  { source_time: 1, lifts: x.lifts, runs: x.runs.map((r) => ({ ...r, groomed: false, difficulty: 'unknown' as const })) } as ResortStatusIn,
  { lifts: fc(x.map.lifts), runs: fc(x.map.runs) } as unknown as ResortFeatures,
);
const nameOf = new Map(x.map.lifts.map((l) => [l.osm_id, l.name]));
const lift = (name: string) => [...new Set(m.lifts.find((l) => l.name === name)!.osm_ids.map((id) => nameOf.get(id)))];

it('finds every Park City lift but the unnamed beginner carpets', () => {
  expect(m.lifts.filter((l) => !l.osm_ids.length).map((l) => l.name)).toEqual(['Silver Lining', 'Sweet Pea', 'Mine Cart', 'Mule Train']);
  expect(lift('Bonanza Lift')).toEqual(['Bonanza Hi-Speed Six-Pack']);
  expect(lift('9990 Express')).toEqual(['Ninety-Nine 90 Express']);
  expect(lift('Skyway Gondola')).toEqual(['Canyons Village Skyway']);
  expect(lift('Quicksilver CV Side')).toEqual(['Quicksilver Gondola']);
  expect(lift('Quicksilver MV Side')).toEqual(['Quicksilver Gondola']);
});

it('finds more than nine in ten Park City runs', () => {
  expect(m.runs.filter((r) => r.osm_ids.length).length / m.runs.length).toBeGreaterThan(0.9);
});

it('reads a part in brackets like a part after a dash', () => {
  const n = new NameMatcher([{ osm_id: 'a', name: 'Homerun' }, { osm_id: 'b', name: 'Lower Harmony' }]);
  expect(n.match('Homerun (Full)')).toEqual(['a']);
  expect(n.match('Harmony (Lower)')).toEqual(['b']);
});
