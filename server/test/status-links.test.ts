// Links (contract 0.9.21): the short closed stretch between two open runs.
import { describe, expect, it } from 'vitest';
import { findLinks, LINK_MAX_M } from '../src/status-links.js';
import { matchStatus } from '../src/status.js';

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
