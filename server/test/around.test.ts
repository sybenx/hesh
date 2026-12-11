import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AroundPlaces, nearPlace } from '../src/around.js';
import { placesInTown } from '../src/town.js';
import { BOUNDARY } from './helpers.js';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { packageDir } from '../src/packages.js';

const boundary = BOUNDARY.features[0].geometry;
const resort = { row: { id: 'r1', buffer_m: 200, package_version: 'v1' }, boundary, box: [-31, 44, -29, 46] };

function places(list: Array<{ name: string; cls: string; lat: number; lon: number }>) {
  const dir = mkdtempSync(join(tmpdir(), 'around-'));
  mkdirSync(packageDir(dir, 'r1'), { recursive: true });
  writeFileSync(join(packageDir(dir, 'r1'), 'town.pmtiles'), '');
  return new AroundPlaces(dir, { resorts: () => [resort as never] }, () => list);
}

describe('towns on the drive home (0.9.25)', () => {
  const away = places([]);
  const at = (lon: number, lat: number) => { const w = away.where(lon, lat, 12_000)!; return { name: w.place?.name, inside: w.place?.inside }; };
  it('names the town a car is in, from its limits', () => {
    expect(at(-106.097, 39.574)).toEqual({ name: 'Frisco', inside: true });
    expect(at(-105.513, 39.742)).toEqual({ name: 'Idaho Springs', inside: true });
    expect(at(-104.99, 39.74)).toEqual({ name: 'Denver', inside: true });
    // The airport is far from the middle of Denver, and in it.
    expect(at(-104.674, 39.85)).toEqual({ name: 'Denver', inside: true });
  });
  it('between towns says the nearest, and nothing where there is none', () => {
    const tunnel = at(-105.92, 39.68);
    expect(tunnel.name).toBeTruthy();
    expect(tunnel.inside).not.toBe(true);
    expect(at(-30, 46.5).name).toBeUndefined();
  });
  it('never measures from a hidden test area', () => {
    const a = new AroundPlaces('/nowhere', { resorts: () => [{ ...resort, row: { ...resort.row, hidden: 1 } } as never] });
    expect(a.where(-30, 45, 5000)).toBeNull();
  });
});

describe('around town places (0.9.24)', () => {
  it('names the nearest town outside the mountain, within reach', () => {
    const a = places([
      { name: 'Upper Bowl', cls: 'neighbourhood', lat: 45.0, lon: -30.0 },
      { name: 'Avon', cls: 'town', lat: 45.07, lon: -30.0 },
      { name: 'Minturn', cls: 'village', lat: 45.07, lon: -30.05 },
    ]);
    const w = a.where(-30.0, 45.072, 5000)!;
    expect(w.resortId).toBe('r1');
    expect(w.place?.name).toBe('Avon');
    expect(w.place!.m).toBeLessThan(300);
    expect(nearPlace(w, 1)).toMatchObject({ name: 'Avon', resort_id: 'r1', t: 1 });
    // A named bowl on the mountain is never the answer.
    expect(a.where(-30.0, 45.025, 6000)!.place?.name).toBe('Avon');
    // Nothing within reach: distance only.
    expect(a.where(-30.0, 45.3, 5000)!.place).toBeUndefined();
  });

  const vail = join(homedir(), 'corduroy-data', 'packages', 'vail', 'town.pmtiles');
  it.skipIf(!existsSync(vail))('reads the place names of a real town map', () => {
    const names = placesInTown(vail).map((p) => p.name);
    expect(names).toContain('Avon');
    expect(names).toContain('West Vail');
  });
});
