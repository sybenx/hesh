import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join as pjoin } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createResort } from '../src/packages.js';
import { circle, compact, SkiAreaIndex } from '../src/skiareas.js';
import { DEFAULT_PALETTE } from '../src/store.js';
import { IN, join, setup, type T } from './helpers.js';

// A made-up Powder Mountain: a square around 41.38, -111.78, plus a point-only area and one for cross country only.
const POWDER = { type: 'Polygon', coordinates: [[[-111.80, 41.36], [-111.76, 41.36], [-111.76, 41.40], [-111.80, 41.40], [-111.80, 41.36]]] };
const FEED = {
  type: 'FeatureCollection',
  features: [
    { type: 'Feature', properties: { id: 'osm-powder', name: 'Powder Mountain', activities: ['downhill'], status: 'operating' }, geometry: POWDER },
    { type: 'Feature', properties: { id: 'pt-beaver', name: 'Beaver Mountain', activities: ['downhill'] }, geometry: { type: 'Point', coordinates: [-111.544, 41.968] } },
    { type: 'Feature', properties: { id: 'xc-only', name: 'Nordic Place', activities: ['nordic'] }, geometry: POWDER },
    { type: 'Feature', properties: { id: 'no-name', activities: ['downhill'] }, geometry: POWDER },
  ],
};

describe('ski area index', () => {
  it('keeps named downhill areas, polygons and points', () => {
    const a = compact(FEED);
    expect(a.map((x) => x.id)).toEqual(['osm-powder', 'pt-beaver']);
    expect(a[1].geometry).toBeNull();
  });

  it('draws a closed circle for a point-only area', () => {
    const c = circle(-111.5, 41.9, 1500) as { coordinates: number[][][] };
    const ring = c.coordinates[0];
    expect(ring[0]).toEqual(ring[ring.length - 1]);
    expect(ring.length).toBeGreaterThan(20);
  });

  it('reaches past the boundary to the base: the nearest boundary, a containing area first', () => {
    const idx = new SkiAreaIndex('/nonexistent', null);
    idx.set(compact(FEED));
    // About 1 km south of Powder's edge (the base, the ticket booth): only with reach.
    expect(idx.at(41.351, -111.78)?.id).toBeUndefined();
    expect(idx.at(41.351, -111.78, 3500)?.id).toBe('osm-powder');
    // About 5 km south: past the reach.
    expect(idx.at(41.315, -111.78, 3500)).toBeNull();
    // A point-only area's boundary is a circle of 1500 m: 4.4 km off is 2.9 km past it.
    expect(idx.at(42.008, -111.544, 3500)?.id).toBe('pt-beaver');
    expect(idx.at(42.008, -111.544, 2000)).toBeNull();
    expect(idx.at(42.03, -111.544, 3500)).toBeNull();
    // Inside Powder and within reach of Beaver's circle too: the containing area wins.
    idx.set(compact({ type: 'FeatureCollection', features: [...FEED.features, { type: 'Feature', properties: { id: 'pt-near', name: 'Near', activities: ['downhill'] }, geometry: { type: 'Point', coordinates: [-111.78, 41.395] } }] }));
    expect(idx.at(41.399, -111.78, 3500)?.id).toBe('osm-powder');
  });
});

describe('At <ski area>? (0.9.0)', () => {
  let t: T;
  beforeEach(async () => {
    t = await setup();
    t.ctx.skiAreas!.set(compact(FEED));
  });
  afterEach(async () => { await t.close(); });

  it('names the ski area at a spot, and a resort already there', async () => {
    const a = await join(t, 'Aaron', DEFAULT_PALETTE[0]);
    const at = (lat: number, lon: number) => t.app.inject({ method: 'GET', url: `/api/ski-areas/here?lat=${lat}&lon=${lon}`, headers: a.auth });
    expect((await at(41.38, -111.78)).json()).toEqual({ ski_area: { id: 'osm-powder', name: 'Powder Mountain' }, resort_id: null, near_m: 1500 });
    // Near a point-only area counts; far from everything is nothing.
    expect((await at(41.97, -111.55)).json().ski_area?.id).toBe('pt-beaver');
    // The base and ticket booth, about 1 km outside the boundary, count (buffer plus auto start margin).
    expect((await at(41.351, -111.78)).json().ski_area?.id).toBe('osm-powder');
    expect((await at(40, -100)).json().ski_area).toBeNull();
    // Inside one of the server's resorts.
    expect((await at(IN.lat, IN.lon)).json().resort_id).toBe(t.resort.id);
    expect((await t.app.inject({ method: 'GET', url: '/api/ski-areas/here?lat=x&lon=1', headers: a.auth })).statusCode).toBe(422);
    expect((await t.app.inject({ method: 'GET', url: '/api/ski-areas/here?lat=41&lon=-111' })).statusCode).toBe(401);
  });

  it('makes a resort for everyone at once, and imports the full map when the host has built it', async () => {
    const a = await join(t, 'Aaron', DEFAULT_PALETTE[0]);
    const res = await t.app.inject({ method: 'POST', url: '/api/ski-areas/osm-powder/resort', headers: a.auth });
    expect(res.statusCode).toBe(201);
    const made = res.json();
    expect(made.resort).toMatchObject({ name: 'Powder Mountain', timezone: 'America/Denver', lifts_close: '16:00', buffer_m: 500, map_building: true, ski_area_id: 'osm-powder' });
    expect(made.boundary).toEqual(POWDER);
    const id = made.resort.id as string;

    // In every tracker config, so auto start covers it.
    const cfg = (await t.app.inject({ method: 'GET', url: '/api/tracker/config', headers: a.auth })).json();
    expect(cfg.resorts.map((r: { resort: { id: string } }) => r.resort.id)).toContain(id);
    // Asking again: the same resort.
    const again = await t.app.inject({ method: 'POST', url: '/api/ski-areas/osm-powder/resort', headers: a.auth });
    expect(again.statusCode).toBe(200);
    expect(again.json().resort.id).toBe(id);
    expect((await t.app.inject({ method: 'GET', url: '/api/ski-areas/here?lat=41.38&lon=-111.78', headers: a.auth })).json().resort_id).toBe(id);

    // The request the host's build script picks up.
    const builds = t.ctx.mapBuilds!;
    const req = JSON.parse(readFileSync(pjoin(builds.requests, `${id}.json`), 'utf8'));
    expect(req).toMatchObject({ id, name: 'Powder Mountain', geofabrik_region: 'auto', boundary: { file: `${id}.boundary.geojson` }, terrain: { enabled: true } });
    expect(existsSync(pjoin(builds.requests, `${id}.boundary.geojson`))).toBe(true);

    // The host built it: a package with runs, and a result.
    const out = pjoin(builds.out, req.slug);
    mkdirSync(out, { recursive: true });
    writeFileSync(pjoin(out, 'boundary.geojson'), JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: POWDER }] }));
    writeFileSync(pjoin(out, 'runs.geojson'), JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: { osm_id: 'way/1', name: 'Sundown' }, geometry: { type: 'LineString', coordinates: [[-111.79, 41.39], [-111.78, 41.37]] } }] }));
    writeFileSync(pjoin(out, 'manifest.json'), JSON.stringify({ version: 'v-built', name: 'Powder Mountain', timezone: 'America/Denver', lifts_close: '16:00', buffer_m: 500, files: { boundary: 'boundary.geojson', runs: 'runs.geojson' } }));
    writeFileSync(pjoin(builds.requests, `${id}.result.json`), JSON.stringify({ ok: true, slug: req.slug }));
    builds.poll();
    const r = t.ctx.store.getResort(id)!;
    expect(r.map_building).toBe(0);
    expect(r.package_version).toBe('v-built');
    expect(r.ski_area_id).toBe('osm-powder');
    expect(existsSync(pjoin(builds.requests, `${id}.json`))).toBe(false);
    expect(existsSync(out)).toBe(false);
  });

  it('keeps the boundary-only map when a build fails', async () => {
    const a = await join(t, 'Aaron', DEFAULT_PALETTE[0]);
    const id = (await t.app.inject({ method: 'POST', url: '/api/ski-areas/pt-beaver/resort', headers: a.auth })).json().resort.id as string;
    const builds = t.ctx.mapBuilds!;
    writeFileSync(pjoin(builds.requests, `${id}.result.json`), JSON.stringify({ ok: false, error: 'no OSM area' }));
    builds.poll();
    const r = t.ctx.store.getResort(id)!;
    expect(r.map_building).toBe(0);
    expect(JSON.parse(r.boundary).type).toBe('Polygon');
  });

  it('treats a ski area that is already a resort as that resort (0.9.2)', async () => {
    // Powder Mountain added by the map pipeline: its own, slightly different outline, no ski area linked.
    const outline = { type: 'Polygon', coordinates: [[[-111.805, 41.362], [-111.765, 41.362], [-111.765, 41.402], [-111.805, 41.402], [-111.805, 41.362]]] };
    const powder = createResort(t.ctx.store, t.cfg.packagesDir, { name: 'Powder Mountain', timezone: 'America/Denver', liftsClose: '16:00', bufferM: 500 }, outline);
    // A neighbor that only touches Powder's east edge is a different place.
    createResort(t.ctx.store, t.cfg.packagesDir, { name: 'Next Door', timezone: 'America/Denver', liftsClose: '16:00', bufferM: 500 }, { type: 'Polygon', coordinates: [[[-111.76, 41.36], [-111.72, 41.36], [-111.72, 41.40], [-111.76, 41.40], [-111.76, 41.36]]] });
    const count = t.ctx.store.listResorts().length;
    const a = await join(t, 'Aaron', DEFAULT_PALETTE[0]);
    // The base, past Powder's buffer but within the ski area's reach: nothing to add.
    const base = (await t.app.inject({ method: 'GET', url: '/api/ski-areas/here?lat=41.345&lon=-111.79', headers: a.auth })).json();
    expect(base).toMatchObject({ ski_area: { id: 'osm-powder' }, resort_id: powder.id });
    // Add anyway (an older app): the same resort, now linked, and no second map build.
    const res = await t.app.inject({ method: 'POST', url: '/api/ski-areas/osm-powder/resort', headers: a.auth });
    expect(res.statusCode).toBe(200);
    expect(res.json().resort.id).toBe(powder.id);
    expect(t.ctx.store.listResorts().length).toBe(count);
    expect(t.ctx.store.getResort(powder.id)!.ski_area_id).toBe('osm-powder');
    expect(t.ctx.store.getResort(powder.id)!.map_building).toBe(0);
    expect(existsSync(pjoin(t.ctx.mapBuilds!.requests, `${powder.id}.json`))).toBe(false);
  });

  it('says so for an unknown ski area', async () => {
    const a = await join(t, 'Aaron', DEFAULT_PALETTE[0]);
    expect((await t.app.inject({ method: 'POST', url: '/api/ski-areas/nope/resort', headers: a.auth })).statusCode).toBe(404);
  });
});
