// Tiny stand-in for the Corduroy server, for developing the web map without it.
// Contract-shaped responses (schema/openapi.yaml v0.2.3) for a made-up resort,
// plus a live stream with a few simulated riders, chat, photos and a video,
// yesterday's day, and the join flow (group code POWDER). No dependencies.
//
//   node dev/mock-server.mjs            # http://localhost:8787, serves ../dist too
//   PORT=9000 node dev/mock-server.mjs
//   MOCK_SCENARIO=boundary-only         # package with no runs or lifts
//   MOCK_SCENARIO=3d                    # adds made-up terrain and imagery
//   MOCK_LOCAL_RESORT=<package dir>     # serve one real package from disk instead (read-only, no trips)
//   MOCK_LOCAL_TREES=<trees.geojson>    # with it: add this file as the package's trees
//   MOCK_INDOORS=<lon>,<lat>            # with it: today's trip there, the family at lunch in the
//                                       # building at that spot, at different heights (0.9.15)
//   MOCK_PING_MS=2000                   # how often riding riders ping (real: 45 s)
//   MOCK_STEP_MS=1000                   # track density (default one fix every 3 s)
//   MOCK_TRIPS=none                     # no trips yet (the "Nothing yet" screen)
//   MOCK_RESORTS=1                      # only Juniper Ridge (default: three resorts)
//   MOCK_LIFTS_ONLY=1                   # Jun rides the gondola up and down all day, no runs (#token=dev-token-jun signs in as Jun; =mixed adds a chairlift)
//   MOCK_PROXY=http://host:port         # serve dist/, but pass /api and /packages to a real server
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createHash, randomUUID, generateKeyPairSync } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildMockTiles } from './mock-tiles.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const DIST = join(here, '..', 'dist');
const PORT = Number(process.env.PORT || 8787);
const SCENARIO = process.env.MOCK_SCENARIO || 'full';
const PING_MS = Number(process.env.MOCK_PING_MS || 2000);
const TZ = 'America/Denver';

const GROUP_ID = '6f1c1b1e-1a2b-4c3d-8e9f-000000000001';
const RESORT_ID = '6f1c1b1e-1a2b-4c3d-8e9f-0000000000a1';
const TRIP_ID = '6f1c1b1e-1a2b-4c3d-8e9f-0000000000b1';

// ---------------------------------------------------------------- geometry
// A made-up resort, "Juniper Ridge", in empty backcountry. Base in the south,
// ridge in the north.
const BASE_ALT = 1900, TOP_ALT = 2720, LAT0 = 47.189, LAT1 = 47.2125;
const altAt = (lat) => Math.round(BASE_ALT + ((lat - LAT0) / (LAT1 - LAT0)) * (TOP_ALT - BASE_ALT));

function curve(a, b, amp, waves, n = 24) {
  const pts = [];
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len = Math.hypot(dx, dy);
  const nx = -dy / len, ny = dx / len;
  for (let i = 0; i <= n; i++) {
    const f = i / n;
    const w = Math.sin(f * Math.PI * waves) * amp * Math.sin(f * Math.PI);
    pts.push([+(a[0] + dx * f + nx * w).toFixed(6), +(a[1] + dy * f + ny * w).toFixed(6)]);
  }
  return pts;
}

const BASE_W = [-113.1015, 47.1893], BASE_E = [-113.0975, 47.1891];
const PEAK_W = [-113.1175, 47.2108], PEAK_E = [-113.0835, 47.2098];
const KIDS_BOT = [-113.1085, 47.1912], KIDS_TOP = [-113.1112, 47.1968];

const LIFTS = {
  express: { name: 'Juniper Express', aerialway: 'chair_lift', coords: [BASE_W, PEAK_W] },
  gondola: { name: 'Ridge Gondola', aerialway: 'gondola', coords: [BASE_E, PEAK_E] },
  bear: { name: 'Little Bear', aerialway: 'chair_lift', coords: [KIDS_BOT, KIDS_TOP] },
};
const RUNS = {
  whiskey: { name: 'Whiskey Jack', difficulty: 'advanced', coords: curve(PEAK_W, [-113.1135, 47.1902], 0.0028, 3) },
  longshot: { name: 'Long Shot', difficulty: 'intermediate', coords: curve(PEAK_W, BASE_W, -0.0032, 2) },
  lodgepole: { name: 'Lodgepole', difficulty: 'easy', coords: curve([-113.1165, 47.2101], [-113.1045, 47.1897], 0.0045, 4, 32) },
  thunder: { name: 'Thunder Bowl', difficulty: 'expert', coords: curve(PEAK_E, [-113.0862, 47.1935], 0.0016, 2) },
  kestrel: { name: 'Kestrel', difficulty: 'intermediate', coords: curve(PEAK_E, BASE_E, 0.0035, 3) },
  sunday: { name: 'Sunday Stroll', difficulty: 'easy', coords: curve([-113.0848, 47.2092], [-113.0955, 47.1895], -0.005, 3, 32) },
  glades: { name: 'Ptarmigan Glades', difficulty: 'freeride', coords: curve([-113.1005, 47.2116], [-113.0998, 47.1960], 0.0012, 5) },
  bunny: { name: 'Bunny Hop', difficulty: 'novice', coords: curve(KIDS_TOP, KIDS_BOT, 0.0009, 2) },
  // Connector from the bottom of Thunder Bowl back to the base.
  catwalk: { name: 'Lower Catwalk', difficulty: 'easy', coords: curve([-113.0862, 47.1935], BASE_E, 0.0006, 1, 10) },
  // Connector from the bottom of Whiskey Jack back to the base.
  traverse: { name: 'Elk Traverse', difficulty: 'easy', coords: curve([-113.1135, 47.1902], BASE_W, -0.0004, 1, 10) },
};

const BOUNDARY = [[
  [-113.1265, 47.1866], [-113.1102, 47.1849], [-113.0921, 47.1858], [-113.0776, 47.1890],
  [-113.0742, 47.1995], [-113.0768, 47.2112], [-113.0882, 47.2158], [-113.1031, 47.2149],
  [-113.1188, 47.2165], [-113.1297, 47.2083], [-113.1318, 47.1962], [-113.1265, 47.1866],
]];

const fc = (features) => ({ type: 'FeatureCollection', features });
{
  let n = 200000;
  for (const r of Object.values(RUNS)) r.osm_id = `way/${n++}`;
  for (const l of Object.values(LIFTS)) l.osm_id = `way/${n++}`;
}
const boundaryGeo = fc([{ type: 'Feature', properties: { name: 'Juniper Ridge' }, geometry: { type: 'Polygon', coordinates: BOUNDARY } }]);
let osm = 100000;
// Shaped like the pipeline's runs.geojson (contract 0.2.2): lines and areas,
// `piste:difficulty` plus a `difficulty` copy, `piste:type`.
const runFeature = (name, difficulty, geometry, type = 'downhill', rel = false) => ({
  type: 'Feature',
  properties: { osm_id: `${rel ? 'relation' : 'way'}/${osm++}`, name, 'piste:type': type, 'piste:difficulty': difficulty, difficulty },
  geometry,
});
const runsGeo = fc(SCENARIO === 'boundary-only' ? [] : [
  ...Object.values(RUNS).map((r) => ({ ...runFeature(r.name, r.difficulty, { type: 'LineString', coordinates: r.coords }), properties: { osm_id: r.osm_id, name: r.name, 'piste:type': 'downhill', 'piste:difficulty': r.difficulty, difficulty: r.difficulty } })),
  runFeature('Eagle Bowl', 'expert', { type: 'Polygon', coordinates: [[
    [-113.0905, 47.2128], [-113.0868, 47.2126], [-113.0846, 47.2072], [-113.0866, 47.2018], [-113.0905, 47.2022], [-113.0922, 47.2075], [-113.0905, 47.2128],
  ]] }, 'downhill', true),
  runFeature('Valley Loop', 'easy', { type: 'LineString', coordinates: curve([-113.1240, 47.1880], [-113.1250, 47.2040], 0.0018, 3) }, 'nordic'),
]);
const liftsGeo = fc(SCENARIO === 'boundary-only' ? [] : Object.values(LIFTS).map((l) => ({
  type: 'Feature', properties: { osm_id: l.osm_id, name: l.name, aerialway: l.aerialway }, geometry: { type: 'LineString', coordinates: l.coords },
})));

const tiles = SCENARIO === '3d'
  ? buildMockTiles({ bounds: [-113.1318, 47.1849, -113.0742, 47.2165], center: [-113.103, 47.2007], peaks: [[...PEAK_W, 520], [...PEAK_E, 480], [-113.1003, 47.2122, 300]] })
  : null;

// Woods between the runs (contract 0.7.1, optional): none in boundary-only.
const treesGeo = fc(SCENARIO === 'boundary-only' ? [] : [
  [[-113.1050, 47.1960], [-113.1005, 47.1945], [-113.0990, 47.2010], [-113.1010, 47.2075], [-113.1045, 47.2060], [-113.1060, 47.2000], [-113.1050, 47.1960]],
  [[-113.1275, 47.1900], [-113.1215, 47.1905], [-113.1200, 47.1990], [-113.1225, 47.2060], [-113.1270, 47.2040], [-113.1285, 47.1960], [-113.1275, 47.1900]],
  [[-113.0960, 47.1905], [-113.0905, 47.1900], [-113.0890, 47.1950], [-113.0935, 47.1975], [-113.0965, 47.1950], [-113.0960, 47.1905]],
].map((ring, i) => ({ type: 'Feature', properties: { osm_id: `way/30000${i}`, class: i === 1 ? 'forest' : 'wood' }, geometry: { type: 'Polygon', coordinates: [ring] } })));

const pkgFiles = {
  boundary: JSON.stringify(boundaryGeo),
  runs: JSON.stringify(runsGeo),
  lifts: JSON.stringify(liftsGeo),
  ...(SCENARIO === 'boundary-only' || process.env.MOCK_TREES === 'none' ? {} : { trees: JSON.stringify(treesGeo) }),
};

// ---------------------------------------------------------------- riders
const RIDERS = [
  { id: 'a0000000-0000-4000-8000-000000000001', name: 'Maya', color: '#e5484d', avatar_url: null, media_public: true, organizer: true, level: 'lots' },
  { id: 'a0000000-0000-4000-8000-000000000002', name: 'Theo', color: '#3e63dd', avatar_url: '/dev/avatars/theo.svg', media_public: true, organizer: false, level: 'lots' },
  { id: 'a0000000-0000-4000-8000-000000000003', name: 'Jun', color: '#30a46c', avatar_url: null, media_public: false, organizer: false, level: null },
  { id: 'a0000000-0000-4000-8000-000000000004', name: 'Ava', color: '#f76b15', avatar_url: null, media_public: true, organizer: false, level: 'a_few_times' },
  { id: 'a0000000-0000-4000-8000-000000000005', name: 'Leo', color: '#8e4ec6', avatar_url: null, media_public: true, organizer: false, level: 'first_time' },
];

function polyLen(c) {
  const seg = [];
  let total = 0;
  for (let i = 1; i < c.length; i++) {
    const dx = (c[i][0] - c[i - 1][0]) * 111320 * Math.cos((c[i][1] * Math.PI) / 180);
    const dy = (c[i][1] - c[i - 1][1]) * 110540;
    const d = Math.hypot(dx, dy);
    seg.push(d);
    total += d;
  }
  return { seg, total };
}
function along(c, d) {
  const { seg } = polyLen(c);
  for (let i = 0; i < seg.length; i++) {
    if (d <= seg[i]) {
      const f = seg[i] ? d / seg[i] : 0;
      return [c[i][0] + (c[i + 1][0] - c[i][0]) * f, c[i][1] + (c[i + 1][1] - c[i][1]) * f];
    }
    d -= seg[i];
  }
  return c[c.length - 1];
}

// A loop is a list of legs; each leg is a line ridden at a speed.
function leg(src, speed, type) {
  const len = polyLen(src.coords).total;
  const c = src.coords;
  return {
    coords: c, speed, len, dur: (len / speed) * 1000, type, name: src.name, difficulty: src.difficulty ?? null,
    osm_id: src.osm_id, vertical: Math.abs(altAt(c[c.length - 1][1]) - altAt(c[0][1])),
  };
}
const lift = (k, speed) => leg(LIFTS[k], speed, 'lift');
const run = (k, speed) => leg(RUNS[k], speed, 'run');
const LOOPS = {
  // Maya: Express up, Whiskey Jack + traverse down, Express up, Long Shot down.
  [RIDERS[0].id]: [lift('express', 2.6), run('whiskey', 8), run('traverse', 6), lift('express', 2.6), run('longshot', 7)],
  // Theo: Gondola up, Thunder Bowl + catwalk, Gondola up, Kestrel.
  [RIDERS[1].id]: [lift('gondola', 4.5), run('thunder', 9), run('catwalk', 5), lift('gondola', 4.5), run('kestrel', 8)],
  // Jun: Gondola up, Sunday Stroll.
  [RIDERS[2].id]: [lift('gondola', 4.5), run('sunday', 5)],
  // Ava: Express up, Lodgepole.
  [RIDERS[3].id]: [lift('express', 2.6), run('lodgepole', 6)],
  // Leo: Little Bear laps.
  [RIDERS[4].id]: [lift('bear', 1.8), run('bunny', 3)],
};
// A day with lift rides but no runs (someone riding the gondola with the kids).
if (process.env.MOCK_LIFTS_ONLY) {
  const down = { ...LIFTS.gondola, coords: [...LIFTS.gondola.coords].reverse() };
  LOOPS[RIDERS[2].id] = [lift('gondola', 4.5), leg(down, 4.5, 'lift')];
  // MOCK_LIFTS_ONLY=mixed: a chairlift ride up and down too.
  if (process.env.MOCK_LIFTS_ONLY === 'mixed') {
    const chairDown = { ...LIFTS.bear, coords: [...LIFTS.bear.coords].reverse() };
    LOOPS[RIDERS[2].id].push(lift('bear', 1.8), leg(chairDown, 1.8, 'lift'));
  }
}
const OFFSET = { [RIDERS[0].id]: 0, [RIDERS[1].id]: 410_000, [RIDERS[2].id]: 90_000, [RIDERS[3].id]: 250_000, [RIDERS[4].id]: 30_000 };

const START = Date.now();
// Riders who joined during a mock run have no simulated day.
const simulated = () => RIDERS.filter((r) => LOOPS[r.id]);
const dayStart = START - 3 * 3600_000; // everyone started three hours ago
// When each rider's tracker went quiet (null = still riding).
const STOP_AT = {
  [RIDERS[2].id]: START - 9 * 60_000, // Jun paused 9 min ago, still pinging
  [RIDERS[3].id]: START - 26 * 60_000, // Ava's phone went quiet 26 min ago
};
const PAUSED = new Set([RIDERS[2].id]);
const STALE = new Set([RIDERS[3].id]);

function posAt(riderId, t) {
  const loop = LOOPS[riderId];
  const cycle = loop.reduce((s, l) => s + l.dur, 0);
  const stop = STOP_AT[riderId];
  const tt = stop && t > stop ? stop : t;
  let x = ((tt - dayStart + OFFSET[riderId]) % cycle + cycle) % cycle;
  for (const l of loop) {
    if (x <= l.dur) {
      const [lon, lat] = along(l.coords, (x / l.dur) * l.len);
      const moving = !(stop && t > stop);
      return { lon, lat, spd: moving ? l.speed * (0.85 + 0.3 * Math.abs(Math.sin(t / 7000))) : 0 };
    }
    x -= l.dur;
  }
}

function point(riderId, t) {
  const p = posAt(riderId, t);
  // Riders wander a little off the mapped line, like real GPS tracks do.
  const k = RIDERS.findIndex((r) => r.id === riderId) + 1;
  const tt = Math.min(t, STOP_AT[riderId] ?? t);
  const dLon = Math.sin(tt / 41000 + k * 1.7) * 0.00016 + Math.sin(tt / 9000 + k) * 0.00004;
  const dLat = Math.cos(tt / 53000 + k * 2.3) * 0.0001 + Math.sin(tt / 7000 + k * 3) * 0.00003;
  const lat = p.lat + dLat, lon = p.lon + dLon;
  return { t, lat: +lat.toFixed(6), lon: +lon.toFixed(6), alt: altAt(lat), spd: +p.spd.toFixed(2), acc: 5 };
}

function battery(riderId, t) {
  const base = { 0: 92, 1: 61, 2: 88, 3: 22, 4: 77 }[RIDERS.findIndex((r) => r.id === riderId)];
  return Math.max(1, Math.round(base - ((t - dayStart) / 3600_000) * 6));
}

// MOCK_AROUND=1 (contract 0.9.24): three riders off the mountain, around town.
const AROUND = !!process.env.MOCK_AROUND;
// MOCK_AROUND=spots (0.9.25): the group's places, and who is at them. 'drive': towns on the way home.
const SPOTS = [];
const SKI_DAYS = [];
const SPOTS_ON = process.env.MOCK_AROUND === 'spots';
const DRIVE = process.env.MOCK_AROUND === 'drive';
if (SPOTS_ON) SPOTS.push({ id: '5a5a0000-0000-4000-8000-000000000001', name: 'Condo', lat: 47.1812, lon: -113.1010 }, { id: '5a5a0000-0000-4000-8000-000000000002', name: 'Clubhouse', lat: 47.1893, lon: -113.1068 });
// MOCK_AROUND=old: phones that checked in a minute ago with positions from a while ago.
const AROUND_OLD = process.env.MOCK_AROUND === 'old';
function aroundSeen(riderId, now) {
  const k = RIDERS.findIndex((r) => r.id === riderId);
  const base = { rider_id: riderId, t: now - 60_000, state: 'stopped', reason: 'boundary', state_since: now - 3 * 3600_000, batt: battery(riderId, now), stale: true };
  if (SPOTS_ON && k !== 1) {
    const [condo, club] = [{ id: SPOTS[0].id, name: 'Condo' }, { id: SPOTS[1].id, name: 'Clubhouse' }];
    const away = { t: now - 9 * 60_000, lat: 47.1812, lon: -113.1010, acc: 20 };
    if (k === 0 || k === 2) return { ...base, away, spot: condo, here_since: now - (k ? 40 : 95) * 60_000 };
    if (k === 3) return { ...base, away: { ...away, t: now - 20_000, lat: 47.1822, lon: -113.1025, acc: 180 }, spot: { ...condo, near: true } };
    return { ...base, t: now, stale: false, state: 'paused', reason: undefined, state_since: now - 12 * 60_000, resort_id: RESORT_ID, fix: { t: now - 8_000, lat: 47.1893, lon: -113.1068, acc: 8 }, spot: club };
  }
  if (DRIVE && !(process.env.MOCK_ONE_SKIING && k === 1)) {
    const at = [[-106.097, 39.574], [-106.094, 39.576], [-106.0, 39.67], [-105.513, 39.742], [-110.45, 38.95]][k];
    const place = (name, inside, dt, m = 60_000) => ({ lat: at[1], lon: at[0], t: now - dt, ...(name ? { name, name_m: inside ? 0 : 4000, inside } : {}), resort_id: RESORT_ID, resort_m: m });
    return { ...base, stale: false, t: now, place: [place('Frisco', true, 20_000), place('Frisco', true, 40_000), place('Silverthorne', false, 30_000), place('Idaho Springs', true, 11 * 60_000), place(null, false, 30_000, 140_000)][k] };
  }
  if (AROUND_OLD) {
    const p = point(riderId, dayStart + 3600_000);
    if (k === 0) return { ...base, stale: false, fix: { ...p, t: now - 290 * 60_000 } };
    if (k === 1) return { ...base, fix: { ...p, t: now - 280 * 60_000 } };
    if (k === 2) return { ...base, away: { t: now - 12 * 60_000, lat: +(p.lat - 0.012).toFixed(6), lon: p.lon, acc: 35 } };
    if (k === 3) return { ...base, place: { t: now - 14 * 60_000, name: 'Avon', name_m: 600, resort_id: RESORT_ID, resort_m: 9800 } };
    return { ...base, t: now, stale: false, state: 'paused', reason: undefined, state_since: now - 25 * 60_000, fix: { ...p, t: now - 6 * 60_000 } };
  }
  if (k === 2) {
    const p = point(riderId, dayStart + 3600_000);
    return { ...base, away: { t: now - 60_000, lat: +(p.lat - 0.012).toFixed(6), lon: p.lon, acc: 35 } };
  }
  if (k === 3) return { ...base, place: { t: now - 60_000, name: 'Avon', name_m: 600, resort_id: RESORT_ID, resort_m: 9800 } };
  if (k === 4) return { ...base, stale: false, heading: { direction: 'back', resort_id: RESORT_ID, t: now - 30_000, distance_m: 25_700, eta_s: 1500 } };
  return null;
}

/** As the server does: who is at a named place is for the group only. */
const forReader = (ls, member) => { if (member) return ls; const { spot, here_since, ...rest } = ls; if (rest.place) { const { lat, lon, ...p } = rest.place; rest.place = p; } return rest; };

function lastSeen(riderId, now = Date.now()) {
  if (AROUND) { const a = aroundSeen(riderId, now); if (a) return a; }
  const stop = STOP_AT[riderId];
  const stale = STALE.has(riderId);
  const t = stale ? stop : now;
  const batt = battery(riderId, t);
  return {
    rider_id: riderId,
    t,
    state: PAUSED.has(riderId) ? 'paused' : 'riding',
    state_since: PAUSED.has(riderId) ? STOP_AT[riderId] : dayStart,
    low_power: batt <= 20 || undefined,
    batt,
    stale,
    fix: point(riderId, stale ? stop : Math.min(now, stop ?? now)),
  };
}

function trackFor(riderId, from, to, step = Number(process.env.MOCK_STEP_MS || 3000)) {
  const tr = { rider_id: riderId, t: [], lat: [], lon: [], alt: [], spd: [], src: [] };
  // MOCK_AROUND=old: no track newer than the old position.
  const old = SPOTS_ON ? Date.now() - 100 * 60_000 : AROUND_OLD || DRIVE ? Date.now() - 300 * 60_000 : to;
  const end = Math.min(to, old, STOP_AT[riderId] ?? to);
  for (let t = Math.ceil(from / step) * step; t <= end; t += step) {
    const p = point(riderId, t);
    tr.t.push(t); tr.lat.push(p.lat); tr.lon.push(p.lon); tr.alt.push(p.alt); tr.spd.push(p.spd); tr.src.push(0);
  }
  return tr;
}

// ---------------------------------------------------------------- trip + day
function localDate(ms, tz = TZ) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
}
function addDays(date, n) {
  const d = new Date(date + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const resort = { id: RESORT_ID, name: 'Juniper Ridge', timezone: TZ, lifts_close: '16:00', buffer_m: 200, package_version: 'dev-1', status_url: '/dev/status-page' };
// Two more made-up resorts with only a boundary, elsewhere in the backcountry.
const OTHER_RESORTS = process.env.MOCK_RESORTS === '1' ? [] : [
  { id: '6f1c1b1e-1a2b-4c3d-8e9f-0000000000a2', name: 'Cedar Basin', timezone: TZ, lifts_close: '16:00', buffer_m: 200, package_version: 'dev-1', shift: [0.62, -0.21] },
  { id: '6f1c1b1e-1a2b-4c3d-8e9f-0000000000a3', name: 'Silver Fork', timezone: TZ, lifts_close: '15:30', buffer_m: 200, package_version: 'dev-1', shift: [-0.48, 0.33] },
];
const RESORTS = [resort, ...OTHER_RESORTS.map(({ shift, ...r }) => r)];
const resortById = (id) => RESORTS.find((r) => r.id === id);

// Trips build themselves from ride days (contract 0.5): the simulated trip
// (yesterday and today here) and an older one at Cedar Basin.
const OLD_TRIP_ID = '6f1c1b1e-1a2b-4c3d-8e9f-0000000000b2';
const TRIPS = process.env.MOCK_TRIPS === 'none' ? [] : (() => {
  const today = localDate(Date.now());
  const list = [{ id: TRIP_ID, resort_id: RESORT_ID, days: [addDays(today, -1), today] }];
  if (OTHER_RESORTS.length) list.push({ id: OLD_TRIP_ID, resort_id: OTHER_RESORTS[0].id, days: [addDays(today, -10), addDays(today, -9)] });
  return list;
})();
function tripOut(t) {
  const today = localDate(Date.now());
  return {
    id: t.id, group_id: GROUP_ID, resort: resortById(t.resort_id), start_date: t.days[0], end_date: t.days[t.days.length - 1],
    days: t.days, status: t.days.includes(today) ? 'current' : 'past',
    tv_hidden: TV_HIDDEN.get(t.id) ?? [],
  };
}
/** The simulated trip (the one with tracks). */
function trip() {
  const t = TRIPS.find((x) => x.id === TRIP_ID);
  return t ? tripOut(t) : null;
}
const currentTrip = () => TRIPS.map(tripOut).find((t) => t.status === 'current');
function otherBoundary(r) {
  const ring = BOUNDARY[0].map(([x, y]) => [+(x + r.shift[0]).toFixed(5), +(y + r.shift[1]).toFixed(5)]);
  return JSON.stringify(fc([{ type: 'Feature', properties: { name: r.name }, geometry: { type: 'Polygon', coordinates: [ring] } }]));
}
const group = { id: GROUP_ID, name: 'The Test Crew', riders: RIDERS };
const CODE = { value: 'POWDER' };
const HIDDEN = new Set();
const isOrganizer = (id) => !!RIDERS.find((r) => r.id === id)?.organizer;

// Run and lift status (contract 0.7), as if shared from the resort's page.
const norm = (n) => n.toLowerCase().replace(/\s+-\s+(upper|lower|middle).*$/, '').replace(/\s*#\d+$/, '').trim();
function matchStatus(input) {
  const runIds = (name) => Object.values(RUNS).filter((r) => norm(r.name) === norm(name)).map((r) => r.osm_id);
  const liftIds = (name) => Object.values(LIFTS).filter((l) => norm(l.name) === norm(name)).map((l) => l.osm_id);
  return {
    resort_id: RESORT_ID, source_time: input.source_time, received_at: Date.now(), shared_by: input.shared_by ?? null,
    lifts: input.lifts.map((l) => ({ ...l, osm_ids: liftIds(l.name) })),
    runs: input.runs.map((r) => ({ ...r, osm_ids: runIds(r.name) })),
  };
}
let STATUS = process.env.MOCK_STATUS === 'none' ? null : matchStatus({
  source_time: Date.now() - 2 * 3600_000, shared_by: 'a0000000-0000-4000-8000-000000000002',
  lifts: [
    { name: 'Juniper Express', status: 'open', area: 'Front Side' },
    { name: 'Ridge Gondola #7', status: 'hold', area: 'East Ridge' },
    { name: 'Little Bear', status: 'closed', area: 'Front Side' },
    { name: 'Summit Platter', status: 'scheduled', area: 'East Ridge' },
  ],
  runs: [
    { name: 'Whiskey Jack', open: false, difficulty: 'black', area: 'Front Side' },
    { name: 'Long Shot', open: true, groomed: true, difficulty: 'blue', area: 'Front Side' },
    { name: 'Lodgepole', open: true, groomed: true, difficulty: 'green', area: 'Front Side' },
    { name: 'Elk Traverse', open: true, difficulty: 'green', area: 'Front Side' },
    { name: 'Bunny Hop', open: false, difficulty: 'green', area: 'Front Side' },
    { name: 'Thunder Bowl', open: false, difficulty: 'double_black', area: 'East Ridge' },
    { name: 'Kestrel - Upper', open: true, groomed: true, difficulty: 'blue', area: 'East Ridge' },
    { name: 'Sunday Stroll', open: true, difficulty: 'green', area: 'East Ridge' },
    { name: 'Lower Catwalk', open: true, difficulty: 'green', area: 'East Ridge' },
    { name: 'Ptarmigan Glades', open: true, difficulty: 'black', area: 'East Ridge' },
    { name: 'Hidden Chute', open: false, difficulty: 'double_black', area: 'East Ridge' },
  ],
});

// Local wall time in the resort zone to UTC ms.
function zoned(date, hh, mm) {
  const guess = Date.parse(`${date}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00Z`);
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(guess);
  const g = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  const asLocal = Date.parse(`${g.year}-${g.month}-${g.day}T${g.hour}:${g.minute}:00Z`);
  return guess + (guess - asLocal);
}

/** The stretch of a date each rider was out: today since this morning, yesterday a full day. */
function dayWindow(date, now = Date.now()) {
  const today = localDate(now);
  if (date === today) return [dayStart, now];
  if (date === addDays(today, -1)) return [zoned(date, 9, 20), zoned(date, 15, 45)];
  return null;
}

/** Runs and lifts each rider did, straight from the simulation. */
function segmentsFor(riderId, from, to) {
  const loop = LOOPS[riderId];
  const cycle = loop.reduce((s, l) => s + l.dur, 0);
  const stop = STOP_AT[riderId];
  if (stop && stop < to && stop > from) to = stop;
  let x = ((from - dayStart + OFFSET[riderId]) % cycle + cycle) % cycle;
  let i = 0;
  while (x > loop[i].dur) { x -= loop[i].dur; i = (i + 1) % loop.length; }
  const out = [];
  let t = from - x;
  while (t < to) {
    const l = loop[i];
    const start = Math.max(t, from), end = Math.min(t + l.dur, to);
    if (end - start > 30_000) {
      const frac = (end - start) / l.dur;
      out.push({
        rider_id: riderId, type: l.type, start: Math.round(start), end: Math.round(end), osm_id: l.osm_id, name: l.name,
        difficulty: l.type === 'run' ? l.difficulty : null,
        vertical_m: Math.round(l.vertical * frac), distance_m: Math.round(l.len * frac), top_speed_mps: +(l.speed * (l.type === "run" ? 1.8 : 1)).toFixed(1),
      });
    }
    t += l.dur;
    i = (i + 1) % loop.length;
  }
  return out;
}

function eventsFor(riderId, segs) {
  const ev = [];
  if (riderId === RIDERS[1].id) {
    segs.filter((s) => s.type === 'run' && s.name === 'Thunder Bowl').forEach((s, n) => {
      ev.push({ id: `e${riderId.slice(-2)}${s.start}`, rider_id: riderId, t: s.start + 40_000, type: 'jump', airtime_ms: 420 + ((n * 173) % 500) });
    });
  }
  if (STOP_AT[riderId] && PAUSED.has(riderId) && segs.length && segs[segs.length - 1].end >= STOP_AT[riderId] - 60_000) {
    ev.push({ id: `p${riderId.slice(-2)}`, rider_id: riderId, t: STOP_AT[riderId], type: 'state', state: 'paused' });
  }
  return ev;
}

function statsFor(riderId, segs, events) {
  const runs = segs.filter((s) => s.type === 'run');
  const named = [];
  for (const r of runs) if (r.name && !named.includes(r.name)) named.push(r.name);
  const air = events.filter((e) => e.type === 'jump').map((e) => e.airtime_ms);
  return {
    rider_id: riderId,
    vertical_m: runs.reduce((s, r) => s + r.vertical_m, 0),
    distance_m: segs.reduce((s, r) => s + r.distance_m, 0),
    top_speed_mps: runs.reduce((m, r) => Math.max(m, r.top_speed_mps), 0),
    run_count: runs.length,
    named_runs: named,
    biggest_air_ms: air.length ? Math.max(...air) : null,
    // 0.8.0: runs and lifts plus short waits between them
    on_snow_ms: segs.filter((s) => s.type !== 'idle').reduce((s, r) => s + (r.end - r.start), 0),
  };
}

/**
 * Phone vs watch (0.8.4) for the first rider, as if she wore a watch too: the
 * phone misses one run and reads a little low, the watch misses one lift
 * (its runs are the day's own, since the day uses the watch where it has data).
 */
function compareFor(riderId, segs) {
  const mine = segs.filter((s) => s.type !== 'idle');
  if (riderId !== RIDERS[0].id || mine.length < 6) return null;
  const runs = mine.filter((s) => s.type === 'run'), lifts = mine.filter((s) => s.type === 'lift');
  const phoneMiss = runs[2], watchMiss = lifts[1];
  const phoneSegs = mine.filter((s) => s !== phoneMiss).map((s) => ({ ...s, start: s.start + 25_000, end: s.end + 9_000, vertical_m: Math.round(s.vertical_m * 0.95), distance_m: Math.round(s.distance_m * 0.97), top_speed_mps: +(s.top_speed_mps - 1.1).toFixed(1) }));
  const watchSegs = mine.filter((s) => s !== watchMiss).map((s) => ({ ...s, start: s.start - 6_000, end: s.end + 4_000 }));
  return {
    rider_id: riderId,
    phone: { stats: statsFor(riderId, phoneSegs, []), segments: phoneSegs },
    watch: { stats: statsFor(riderId, watchSegs, []), segments: watchSegs },
  };
}

// ---------------------------------------------------------------- chat
const TOKENS = new Map([['dev-token', RIDERS[0].id]]);
// MOCK_LIFTS_ONLY: sign in as Jun with #token=dev-token-jun.
if (process.env.MOCK_LIFTS_ONLY) TOKENS.set('dev-token-jun', RIDERS[2].id);
const riderFor = (req) => {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  return m ? TOKENS.get(m[1]) ?? null : null;
};
const MESSAGES = [];
// Contract 0.9.20: "did something new" notes, and what the TV leaves out, per trip.
const NOTES = [];
const TV_HIDDEN = new Map();
function seedMessages() {
  const today = localDate(START);
  const y = addDays(today, -1);
  const add = (r, t, text) => MESSAGES.push({ id: randomUUID(), rider_id: RIDERS[r].id, t: Math.round(t), text, trip_id: TRIP_ID });
  add(0, zoned(y, 9, 41), 'First chair. It is so quiet up here');
  add(1, zoned(y, 12, 5), 'Lunch at the base lodge?');
  add(3, zoned(y, 12, 7), 'Yes! Grab a table by the window');
  add(0, dayStart + 38 * 60_000, 'Fresh snow on Whiskey Jack, come over');
  add(1, dayStart + 95 * 60_000, 'Meet at the gondola at noon?');
  add(2, dayStart + 99 * 60_000, 'See you there');
  add(4, dayStart + 130 * 60_000, 'I did the Bunny Hop five times!!');
  add(0, START - 12 * 60_000, 'Anyone up for Thunder Bowl?');
  add(1, START - 4 * 60_000, 'On my way up the gondola');
  MESSAGES.sort((a, b) => a.t - b.t);
}
seedMessages();

// ---------------------------------------------------------------- media
const MEDIA = [];
function seedMedia() {
  const today = localDate(START);
  const y = addDays(today, -1);
  const add = (r, t, kind, hue, extra = {}) => {
    const rider = RIDERS[r];
    const p = point(rider.id, t);
    const id = randomUUID();
    const pub = rider.media_public;
    const sig = pub ? '' : '?sig=dev';
    MEDIA.push({
      id, rider_id: rider.id, trip_id: TRIP_ID, kind, taken_at: Math.round(t), lat: p.lat, lon: p.lon, position_source: 'exif',
      duration_ms: kind === 'video' ? 4000 : null, width: 1600, height: 1200, file_name: kind === 'video' ? `VID_${String(MEDIA.length + 1).padStart(4, '0')}.webm` : `IMG_${String(MEDIA.length + 1).padStart(4, '0')}.svg`,
      public: pub, preview_url: `/dev/media/${id}/preview.svg${sig}`, original_url: kind === 'video' ? `/dev/media/${id}/original.webm${sig}` : `/dev/media/${id}/original.svg${sig}`,
      hue, ...extra,
    });
  };
  add(0, zoned(y, 10, 15), 'photo', 205);
  add(1, zoned(y, 13, 40), 'photo', 30);
  // More of Theo's from yesterday, for the photos on his card (the whole trip).
  [[9, 40, 190], [10, 5, 60], [11, 20, 340], [11, 55, 120], [12, 30, 15], [14, 10, 260], [15, 0, 95]]
    .forEach(([h, mi, hue], k) => add(1, zoned(y, h, mi), k === 3 ? 'video' : 'photo', hue));
  add(0, dayStart + 52 * 60_000, 'photo', 210);
  add(1, dayStart + 101 * 60_000, 'video', 190);
  add(2, dayStart + 128 * 60_000, 'photo', 150);
  add(0, dayStart + 134 * 60_000, 'photo', 230, { width: 1200, height: 1600 }); // held upright
  add(4, dayStart + 140 * 60_000, 'photo', 280);
  add(3, START - 31 * 60_000, 'photo', 20);
}
seedMedia();
if (OTHER_RESORTS.length) {
  // The older trip's, for the Photos page.
  const mine = MEDIA.filter((m) => m.rider_id !== undefined).slice(0, 5);
  mine.forEach((m, k) => { const id = randomUUID(); MEDIA.push({ ...m, id, trip_id: OLD_TRIP_ID, lat: null, lon: null, taken_at: m.taken_at - (k < 2 ? 9 : 8) * 86_400_000, hue: 40 * k, preview_url: m.preview_url.replace(m.id, id), original_url: m.original_url.replace(m.id, id) }); });
}
const visibleMedia = (req) => MEDIA.filter((m) => m.public || riderFor(req)).map(({ hue, ...m }) => m);

function photoSvg(hue, label, tall = false) {
  if (tall) {
    // Held upright: the same scene with a taller sky, so a squashed or stretched view is easy to spot.
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 1600" width="1200" height="1600">
<defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="hsl(${hue} 70% 62%)"/><stop offset="1" stop-color="hsl(${hue} 60% 88%)"/></linearGradient></defs>
<rect width="1200" height="1600" fill="url(#s)"/><circle cx="600" cy="600" r="300" fill="none" stroke="#fff" stroke-width="24"/>
<path d="M0 1100 L300 760 L600 980 L900 700 L1200 900 L1200 1600 L0 1600Z" fill="#fff"/>
<text x="60" y="1540" font-family="sans-serif" font-size="44" fill="#56606e">${label}</text></svg>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 1200" width="1600" height="1200">
<defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="hsl(${hue} 70% 62%)"/><stop offset="1" stop-color="hsl(${hue} 60% 88%)"/></linearGradient></defs>
<rect width="1600" height="1200" fill="url(#s)"/><circle cx="1240" cy="260" r="90" fill="#fff6d0" opacity=".9"/>
<path d="M0 820 L360 420 L560 640 L860 300 L1240 760 L1600 560 L1600 1200 L0 1200Z" fill="#fff"/>
<path d="M360 420 L430 500 L390 495 L360 470 L320 520Z M860 300 L960 430 L900 420 L860 390 L800 440Z" fill="#d5deea"/>
<path d="M0 1000 Q400 880 800 980 T1600 940 L1600 1200 L0 1200Z" fill="#eef2f7"/>
<g fill="hsl(150 25% 28%)">${[120, 220, 1380, 1480].map((x) => `<path d="M${x} 1010 l40 -150 l40 150Z"/>`).join('')}</g>
<text x="60" y="1140" font-family="sans-serif" font-size="44" fill="#56606e">${label}</text></svg>`;
}
const CLIP = join(here, 'fixtures', 'clip.webm');

function zipEmpty() { const b = Buffer.alloc(22); b.writeUInt32LE(0x06054b50, 0); return b; }

// ---------------------------------------------------------------- join
const PALETTE = ['#e5484d', '#f76b15', '#ffc53d', '#30a46c', '#12a594', '#0090ff', '#3e63dd', '#8e4ec6', '#d6409f', '#8d8d86'];
const DEVICES = new Map();
let joinN = 0;
function joinScreen() {
  return { group, palette: PALETTE.map((color) => ({ color, taken_by: RIDERS.find((r) => r.color === color)?.id ?? null })) };
}
const VAPID = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'jwk' });
const vapidRaw = Buffer.concat([Buffer.from([4]), Buffer.from(VAPID.x, 'base64url'), Buffer.from(VAPID.y, 'base64url')]).toString('base64url');

function readRaw(req) {
  return new Promise((resolve) => {
    const parts = [];
    req.on('data', (d) => parts.push(d));
    req.on('end', () => resolve(Buffer.concat(parts)));
  });
}

// Pictures riders set (PUT /api/me/avatar) and watch files already added.
const AVATARS = new Map();
let avatarN = 0;
const FIT_SEEN = new Map();
// Bookmarks (contract 0.9.13): sent ones, plus two of Maya's and one of Theo's each day.
const BOOKMARKS = [];
function seededBookmarks(segs) {
  const out = [];
  for (const [rid, picks] of [[RIDERS[0].id, [1, 4]], [RIDERS[1].id, [2]]]) {
    const runs = segs.filter((g) => g.rider_id === rid && g.type === 'run');
    for (const k of picks) {
      const g = runs[k];
      if (g) out.push({ id: `b0000000-0000-4000-8000-${String(g.start).slice(-12)}`, rider_id: rid, t: Math.round((g.start + g.end) / 2), type: 'bookmark' });
    }
  }
  return out;
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => { try { resolve(JSON.parse(b || 'null')); } catch { resolve(undefined); } });
  });
}

function day(date, since, req) {
  const now = Date.now();
  const t = trip();
  const today = localDate(now);
  const isToday = date === today;
  const win = dayWindow(date, now);
  const from = since ? Number(since) : win ? win[0] : 0;
  const tracks = win ? simulated().map((r) => trackFor(r.id, Math.max(from + 1, win[0]), win[1])).filter((tr) => tr.t.length) : [];
  const segs = win ? simulated().flatMap((r) => segmentsFor(r.id, win[0], win[1])) : [];
  const events = win ? simulated().flatMap((r) => eventsFor(r.id, segs.filter((s) => s.rider_id === r.id))) : [];
  if (win) events.push(...seededBookmarks(segs).filter((e) => e.t <= now), ...BOOKMARKS.filter((e) => localDate(e.t) === date && (!since || e.t > Number(since))));
  const stats = win ? simulated().map((r) => statsFor(r.id, segs.filter((s) => s.rider_id === r.id), events.filter((e) => e.rider_id === r.id))) : [];
  const compare = win ? simulated().map((r) => compareFor(r.id, segs.filter((s) => s.rider_id === r.id))).filter(Boolean) : [];
  const inDay = (ms) => localDate(ms) === date;
  const media = visibleMedia(req).filter((m) => inDay(m.taken_at) && (!since || m.taken_at > Number(since)));
  return {
    trip: t,
    date,
    cursor: String(now),
    riders: RIDERS,
    tracks,
    segments: segs,
    events,
    media,
    ...(since ? { removed_media: [] } : {}),
    messages: MESSAGES.filter((m) => inDay(m.t) && (!since || m.t > Number(since))),
    stats,
    ...(compare.length ? { compare } : {}),
    ...(isToday ? { last_seen: simulated().map((r) => forReader(lastSeen(r.id, now), !!riderFor(req))) } : {}),
    processed_until: now - 15 * 60_000,
    moments: MOMENTS.filter((m) => inDay(m.t)),
    notes: NOTES.filter((n) => inDay(n.t)).sort((a, b) => a.t - b.t),
    // The whole day's zip, also on a top-up (the contract: the day's originals, not just the new ones).
    media_zip_url: visibleMedia(req).some((m) => inDay(m.taken_at)) ? `/api/trips/${TRIP_ID}/days/${date}/media.zip${visibleMedia(req).some((m) => !m.public) ? '?sig=dev' : ''}` : null,
  };
}

// ---------------------------------------------------------------- http
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.pbf': 'application/x-protobuf', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2', '.geojson': 'application/geo+json' };

function json(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}
const err = (res, code, error, message) => json(res, code, { error, message });

const AVATAR = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#9ec5ff"/><stop offset="1" stop-color="#e8f1ff"/></linearGradient></defs><rect width="96" height="96" fill="url(#g)"/><path d="M0 78 L30 40 L46 58 L62 34 L96 76 L96 96 L0 96Z" fill="#fff"/><path d="M30 40 L38 50 L34 50 L30 46 L26 52Z M62 34 L70 46 L64 44 L60 48 L56 42Z" fill="#c9d6e8"/><circle cx="72" cy="22" r="9" fill="#ffd36e"/></svg>`;

const clients = new Set();
// Test controls (POST /dev/control): freeze open streams (a dead line that
// still looks open), fail page loads with a status, or slow every API call.
const frozen = new WeakSet();
const CONTROL = { navigateStatus: 0, slowMs: 0 };
/** Streams opened with the group's token. */
const members = new WeakSet();
function send(res, type, data) {
  if (frozen.has(res)) return;
  res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
}

const PROXY = process.env.MOCK_PROXY ? new URL(process.env.MOCK_PROXY) : null;
function proxy(req, res) {
  // Read-only use against a real server: only GET and HEAD pass through.
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  const send = PROXY.protocol === 'https:' ? httpsRequest : httpRequest;
  const { authorization, cookie, ...headers } = req.headers;
  const up = send({ host: PROXY.hostname, port: PROXY.port || (PROXY.protocol === 'https:' ? 443 : 80), path: req.url, method: req.method, headers: { ...headers, host: PROXY.host } }, (r) => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  res.on('close', () => up.destroy());
  req.pipe(up);
}

// One real resort package from a local folder (read-only), no trips: for
// looking at real data, e.g. MOCK_LOCAL_RESORT=~/corduroy-data/packages/vail.
const LOCAL = process.env.MOCK_LOCAL_RESORT ? { dir: process.env.MOCK_LOCAL_RESORT, trees: process.env.MOCK_LOCAL_TREES } : null;

// Lunch indoors (MOCK_INDOORS, with MOCK_LOCAL_RESORT): everyone around one
// building, each phone with a recent barometer reading (contract 0.9.15).
// You are Maya on the floor above the entrance; Theo upstairs, Jun at the
// door below, Ava outside on the snow, Leo skiing past.
const INDOORS = LOCAL && process.env.MOCK_INDOORS ? process.env.MOCK_INDOORS.split(',').map(Number) : null;
const indoorClients = new Set();
/** hPa at a height above the entrance (standard atmosphere, about 0.09 hPa a meter up here). */
const P_ENTRANCE = 703.0;
const A_ENTRANCE = 44330 * (1 - Math.pow(P_ENTRANCE / 1013.25, 1 / 5.255));
const pAt = (m) => +(1013.25 * Math.pow(1 - (A_ENTRANCE + m) / 44330, 5.255)).toFixed(3);
function indoorLastSeen(now = Date.now()) {
  const [lon, lat] = INDOORS;
  const at = (dx, dy) => ({ lon: +(lon + dx / (111320 * Math.cos((lat * Math.PI) / 180))).toFixed(6), lat: +(lat + dy / 111320).toFixed(6) });
  const still = (i, dx, dy, upM, acc, mins) => ({
    rider_id: RIDERS[i].id, t: now - 20_000, state: 'paused', state_since: now - mins * 60_000, batt: 64 - i * 7, stale: false,
    fix: { t: now - 90_000, ...at(dx, dy), acc, spd: 0 },
    pressure: { t: now - 40_000 - i * 9_000, p: pAt(upM) },
  });
  return [
    still(0, -6, 4, 3.6, 18, 25), // you, one floor up
    still(1, 5, -3, 10.7, 22, 31), // Theo, two floors above you
    still(2, -9, -6, 0, 15, 12), // Jun, at the entrance
    still(3, 30, 95, -1.2, 8, 6), // Ava, on the snow outside: no height on her tag
    { rider_id: RIDERS[4].id, t: now - 5_000, state: 'riding', batt: 80, stale: false, speed_mps: 9.4,
      fix: { t: now - 6_000, ...at(160, -240), acc: 5, spd: 9.4 }, pressure: { t: now - 6_000, p: pAt(-60) } },
  ];
}
function indoorRoute(req, res, p, man) {
  const today = localDate(Date.now());
  const tripOut = { id: TRIP_ID, group_id: GROUP_ID, resort: man.resort, start_date: today, end_date: today, days: [today], status: 'current' };
  if (p === '/api/trips') { json(res, 200, { trips: [tripOut] }); return true; }
  const d = p.match(/^\/api\/trips\/([^/]+)\/days\/(\d{4}-\d{2}-\d{2})$/);
  if (d) {
    const now = Date.now();
    json(res, 200, {
      trip: tripOut, date: d[2], cursor: String(now), riders: RIDERS, tracks: [], segments: [], events: [], media: [], messages: [],
      stats: [], ...(d[2] === today ? { last_seen: indoorLastSeen(now) } : {}), processed_until: now, moments: [], media_zip_url: null,
    });
    return true;
  }
  if (p === '/api/stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    send(res, 'snapshot', { server_time: Date.now(), trip: tripOut, riders: RIDERS, last_seen: indoorLastSeen() });
    indoorClients.add(res);
    req.on('close', () => indoorClients.delete(res));
    return true;
  }
  return false;
}
if (INDOORS) setInterval(() => { for (const c of indoorClients) c.write(': keepalive\n\n'); }, 20_000);
const localCache = new Map();
const localFile = (path) => { if (!localCache.has(path)) localCache.set(path, readFileSync(path)); return localCache.get(path); };
function localRoute(req, res, p) {
  const man = JSON.parse(localFile(join(LOCAL.dir, 'manifest.json')));
  const id = man.resort.id;
  const path = (name) => (name === 'trees.geojson' && LOCAL.trees ? LOCAL.trees : join(LOCAL.dir, name));
  if (p === '/api/resorts') { json(res, 200, { resorts: [man.resort] }); return true; }
  if (INDOORS && indoorRoute(req, res, p, man)) return true;
  if (p === '/api/trips') { json(res, 200, { trips: [] }); return true; }
  if (p === `/api/resorts/${id}/package`) {
    const files = {};
    for (const [k, f] of Object.entries(man.files)) files[k] = { ...f, url: `/packages/${id}/${f.url}` };
    if (LOCAL.trees && !files.trees) {
      const b = localFile(LOCAL.trees);
      files.trees = { url: `/packages/${id}/trees.geojson`, bytes: b.length, sha256: createHash('sha256').update(b).digest('hex') };
    }
    json(res, 200, { ...man, files }); return true;
  }
  if (p === `/api/resorts/${id}/status`) { err(res, 404, 'not_found', 'none'); return true; }
  const m = p.match(/^\/packages\/([^/]+)\/([a-z-]+\.(geojson|pmtiles))$/);
  if (m && m[1] === id) {
    let buf;
    try { buf = localFile(path(m[2])); } catch { err(res, 404, 'not_found', 'no such file'); return true; }
    if (m[3] === 'pmtiles') sendRange(req, res, buf);
    else { res.writeHead(200, { 'content-type': 'application/geo+json' }); res.end(buf); }
    return true;
  }
  return false;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  if (PROXY && (p.startsWith('/api/') || p.startsWith('/packages/'))) return proxy(req, res);
  if (LOCAL && localRoute(req, res, p)) return;
  if (p === '/dev/control' && req.method === 'POST') {
    const b = (await readBody(req)) || {};
    if (b.freeze) for (const c of clients) frozen.add(c);
    if ('navigate_status' in b) CONTROL.navigateStatus = Number(b.navigate_status) || 0;
    if ('slow_ms' in b) CONTROL.slowMs = Number(b.slow_ms) || 0;
    res.writeHead(204); return res.end();
  }
  if (CONTROL.slowMs && p.startsWith('/api/') && p !== '/api/stream') await new Promise((r) => setTimeout(r, CONTROL.slowMs));
  try {
    if (p === '/api/health') return json(res, 200, { ok: true, version: '0.6.0' });
    // The group's palette rides along (requested for the contract), so the
    // "You" sheet can offer the right colors.
    if (p === '/api/group' && req.method === 'GET') return json(res, 200, { ...group, palette: PALETTE });
    if (p === '/api/me' && req.method === 'PATCH') {
      const who = riderFor(req);
      if (!who) return err(res, 401, 'unauthorized', 'no token');
      const b = (await readBody(req)) || {};
      const me = RIDERS.find((r) => r.id === who);
      if (b.name !== undefined) {
        const name = String(b.name).trim();
        if (!name || name.length > 32) return err(res, 422, 'invalid', 'name');
        if (RIDERS.some((r) => r.id !== who && r.name.toLowerCase() === name.toLowerCase())) return err(res, 409, 'name_taken', 'name taken');
      }
      if (b.color !== undefined) {
        if (!PALETTE.includes(b.color)) return err(res, 422, 'invalid', 'Pick one of the group colors.');
        if (RIDERS.some((r) => r.id !== who && r.color === b.color)) return err(res, 409, 'color_taken', 'color taken');
      }
      if (b.name !== undefined) me.name = String(b.name).trim();
      if (b.color !== undefined) me.color = b.color;
      if (b.media_public !== undefined) me.media_public = !!b.media_public;
      if (b.level !== undefined) me.level = b.level;
      for (const c of clients) send(c, 'rider', { rider: me });
      return json(res, 200, me);
    }
    if (p === '/api/me/avatar' && (req.method === 'PUT' || req.method === 'DELETE')) {
      const who = riderFor(req);
      if (!who) return err(res, 401, 'unauthorized', 'no token');
      const me = RIDERS.find((r) => r.id === who);
      if (req.method === 'DELETE') {
        AVATARS.delete(who);
        me.avatar_url = null;
        for (const c of clients) send(c, 'rider', { rider: me });
        res.writeHead(204); return res.end();
      }
      const buf = await readRaw(req);
      if (buf.length > 10 * 1024 * 1024) return err(res, 413, 'too_large', 'too big');
      if (!/^image\/(jpeg|png|webp)$/.test(req.headers['content-type'] || '')) return err(res, 422, 'invalid', 'not a picture');
      AVATARS.set(who, { buf, type: req.headers['content-type'] });
      me.avatar_url = `/dev/avatars/${who}?v=${++avatarN}`;
      for (const c of clients) send(c, 'rider', { rider: me });
      return json(res, 200, me);
    }
    if (p === '/api/import/fit' && req.method === 'POST') {
      const who = riderFor(req);
      if (!who) return err(res, 401, 'unauthorized', 'no token');
      const buf = await readRaw(req);
      if (buf.length < 14 || buf.subarray(8, 12).toString('latin1') !== '.FIT') return err(res, 422, 'invalid', 'not a FIT file');
      const key = createHash('sha256').update(buf).digest('hex');
      if (FIT_SEEN.has(key)) return json(res, 200, { ...FIT_SEEN.get(key), duplicate: true });
      const now = Date.now();
      const outside = buf.includes('NORESORT');
      const result = {
        import_id: randomUUID(), points: outside ? 0 : 21_600, dropped: outside ? 9_000 : 120,
        start: now - 6 * 3600_000 - 10 * 60_000, end: now - 10 * 60_000, duplicate: false,
        // 0.8.0: the ride days the file went to, with the watch's own numbers
        days: outside ? [] : [{ trip_id: TRIP_ID, date: localDate(now), run_count: 16, vertical_m: 6675 }],
      };
      FIT_SEEN.set(key, result);
      return json(res, 200, result);
    }
    if (p === '/api/trips') {
      const org = isOrganizer(riderFor(req));
      return json(res, 200, { trips: TRIPS.filter((t) => org || !HIDDEN.has(t.resort_id)).map(tripOut).sort((a, b) => b.end_date.localeCompare(a.end_date)) });
    }
    if (p === '/api/resorts' && req.method === 'GET') {
      // Hidden areas only for organizers (then flagged).
      const org = isOrganizer(riderFor(req));
      return json(res, 200, { resorts: RESORTS.filter((r) => org || !HIDDEN.has(r.id)).map((r) => (org ? { ...r, hidden: HIDDEN.has(r.id) } : r)) });
    }
    const rm = p.match(/^\/api\/resorts\/([^/]+)$/);
    if (rm && req.method === 'PATCH') {
      const who = riderFor(req);
      if (!who) return err(res, 401, 'unauthorized', 'no token');
      if (!isOrganizer(who)) return err(res, 403, 'forbidden', 'organizers only');
      const r = resortById(rm[1]);
      if (!r) return err(res, 404, 'not_found', 'no such resort');
      const b = (await readBody(req)) || {};
      if (b.hidden) HIDDEN.add(r.id); else HIDDEN.delete(r.id);
      return json(res, 200, { ...r, hidden: HIDDEN.has(r.id) });
    }
    const stm = p.match(/^\/api\/resorts\/([^/]+)\/status$/);
    if (stm) {
      if (stm[1] !== RESORT_ID) return err(res, 404, 'not_found', 'no status');
      if (req.method === 'GET') return STATUS ? json(res, 200, STATUS) : err(res, 404, 'not_found', 'nobody shared one yet');
      if (req.method === 'POST') {
        const who = riderFor(req);
        if (!who) return err(res, 401, 'unauthorized', 'no token');
        const b = await readBody(req);
        if (!b || typeof b.source_time !== 'number' || !Array.isArray(b.lifts) || !Array.isArray(b.runs)) return err(res, 422, 'invalid', 'bad status');
        if (!STATUS || b.source_time > STATUS.source_time) {
          STATUS = matchStatus({ ...b, shared_by: who });
          for (const c of clients) send(c, 'resort_status', { resort_id: RESORT_ID });
        }
        return json(res, 200, STATUS);
      }
    }
    if (p === '/dev/status-page') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><meta name=viewport content="width=device-width"><title>Juniper Ridge lifts and terrain</title><h1>Juniper Ridge: lifts and terrain</h1><p>A stand-in for the resort\'s own status page.</p>');
    }
    if (p === '/api/group/phones') {
      const who = riderFor(req);
      if (!who) return err(res, 401, 'unauthorized', 'no token');
      const now = Date.now(), min = 60_000, day = 86_400_000;
      const ready = url.searchParams.get('ready') === '1' || process.env.PHONES_READY === '1';
      const phone = (i, o) => ({ rider_id: RIDERS[i].id, platform: 'android', app_version: '0.6.1', heard_at: now - 12 * min, checked_at: now - 12 * min, problems: [], ...(ready ? {} : o) });
      return json(res, 200, { phones: [
        phone(0, {}), phone(1, { problems: ['only_while_open'] }),
        phone(2, { platform: 'ios', heard_at: now - 5 * day, checked_at: now - 5 * day, works_until: now - 2 * day }),
        phone(3, { heard_at: now - 4 * day }), phone(4, { problems: ['background_limited', 'notifications_off'] }),
      ] });
    }
    if (p === '/api/group' && req.method === 'PATCH') {
      const who = riderFor(req);
      if (!who) return err(res, 401, 'unauthorized', 'no token');
      if (!isOrganizer(who)) return err(res, 403, 'forbidden', 'organizers only');
      const b = (await readBody(req)) || {};
      if (b.name !== undefined) { if (!String(b.name).trim()) return err(res, 422, 'invalid', 'name'); group.name = String(b.name).trim(); }
      if (b.code !== undefined) { if (String(b.code).trim().length < 4) return err(res, 422, 'invalid', 'code too short'); CODE.value = String(b.code).trim().toUpperCase(); }
      return json(res, 200, group);
    }
    const rdm = p.match(/^\/api\/riders\/([^/]+)$/);
    if (rdm && (req.method === 'PATCH' || req.method === 'DELETE')) {
      const who = riderFor(req);
      if (!who) return err(res, 401, 'unauthorized', 'no token');
      const target = RIDERS.find((r) => r.id === rdm[1]);
      if (!target) return err(res, 404, 'not_found', 'no such rider');
      const self = target.id === who;
      if (req.method === 'PATCH') {
        // How much someone has skied: anyone in the group can say (0.9.20).
        const b = (await readBody(req)) || {};
        if (b.level !== undefined && b.organizer === undefined) {
          target.level = b.level;
          for (const c of clients) send(c, 'rider', { rider: target });
          return json(res, 200, target);
        }
        req.mockBody = b;
      }
      if (!isOrganizer(who) && !(self && req.method === 'DELETE')) return err(res, 403, 'forbidden', 'organizers only');
      const organizers = RIDERS.filter((r) => r.organizer);
      if (req.method === 'PATCH') {
        const b = req.mockBody || {};
        if (b.level !== undefined) target.level = b.level;
        if (!b.organizer && target.organizer && organizers.length === 1) return err(res, 422, 'last_organizer', 'The group needs an organizer.');
        target.organizer = !!b.organizer;
        for (const c of clients) send(c, 'rider', { rider: target });
        return json(res, 200, target);
      }
      if (target.organizer && organizers.length === 1) return err(res, 422, 'last_organizer', 'The group needs an organizer.');
      RIDERS.splice(RIDERS.indexOf(target), 1);
      for (const [tok, rid] of TOKENS) if (rid === target.id) TOKENS.delete(tok);
      for (let i = MESSAGES.length - 1; i >= 0; i--) if (MESSAGES[i].rider_id === target.id) MESSAGES.splice(i, 1);
      for (let i = MEDIA.length - 1; i >= 0; i--) if (MEDIA[i].rider_id === target.id) MEDIA.splice(i, 1);
      res.writeHead(204); return res.end();
    }
    const tvh = p.match(/^\/api\/trips\/([^/]+)\/tv-hidden$/);
    if (tvh && req.method === 'PUT') {
      if (!riderFor(req)) return err(res, 401, 'unauthorized', 'no token');
      const t = TRIPS.find((x) => x.id === tvh[1]);
      if (!t) return err(res, 404, 'not_found', 'no such trip');
      const b = (await readBody(req)) || {};
      if (!Array.isArray(b.keys)) return err(res, 422, 'invalid', 'keys');
      TV_HIDDEN.set(t.id, b.keys.map(String));
      for (const c of clients) send(c, 'day_updated', { trip_id: t.id, date: t.days[t.days.length - 1], rider_id: riderFor(req) });
      return json(res, 200, tripOut(t));
    }
    if (p === '/api/spots' && req.method === 'POST') {
      if (!riderFor(req)) return err(res, 401, 'unauthorized', 'no token');
      const b = (await readBody(req)) || {};
      if (!String(b.name ?? '').trim()) return err(res, 422, 'invalid', 'name');
      const s = { id: b.id, name: b.name.trim(), lat: b.lat, lon: b.lon };
      const i = SPOTS.findIndex((x) => x.id === s.id);
      if (i >= 0) SPOTS[i] = s; else SPOTS.push(s);
      return json(res, 200, s);
    }
    if (p.startsWith('/api/spots/') && req.method === 'DELETE') {
      const i = SPOTS.findIndex((x) => x.id === p.slice(11));
      if (i >= 0) SPOTS.splice(i, 1);
      res.writeHead(204); return res.end();
    }
    // Ski days (0.9.32). dev/check-ski-days.mjs walks them on the real server.
    if (p === '/api/ski-days' && req.method === 'POST') {
      if (!riderFor(req)) return err(res, 401, 'unauthorized', 'no token');
      const b = (await readBody(req)) || {};
      const i = SKI_DAYS.findIndex((x) => x.id === b.id);
      if (i >= 0) SKI_DAYS[i] = b; else SKI_DAYS.push(b);
      return json(res, 200, b);
    }
    if (p.startsWith('/api/ski-days/') && req.method === 'DELETE') {
      const i = SKI_DAYS.findIndex((x) => x.id === p.slice(14));
      if (i >= 0) SKI_DAYS.splice(i, 1);
      res.writeHead(204); return res.end();
    }
    if (p.startsWith('/api/me/drives/')) return json(res, 200, {});
    if (p === '/api/notes' && req.method === 'POST') {
      const who = riderFor(req);
      if (!who) return err(res, 401, 'unauthorized', 'no token');
      const b = (await readBody(req)) || {};
      if (!RIDERS.some((r) => r.id === b.rider_id)) return err(res, 404, 'not_found', 'no such rider');
      const text = String(b.text ?? '').trim();
      if (!text || text.length > 80) return err(res, 422, 'invalid', 'text');
      let n = NOTES.find((x) => x.id === b.id);
      if (!n) { n = { id: b.id, rider_id: b.rider_id, author_id: who, t: Number(b.t), text }; NOTES.push(n); }
      for (const c of clients) send(c, 'day_updated', { trip_id: TRIP_ID, date: localDate(n.t), rider_id: n.rider_id });
      return json(res, 200, n);
    }
    const ndm = p.match(/^\/api\/notes\/([^/]+)$/);
    if (ndm && req.method === 'DELETE') {
      const i = NOTES.findIndex((x) => x.id === ndm[1]);
      if (i < 0) return err(res, 404, 'not_found', 'no such note');
      NOTES.splice(i, 1);
      res.writeHead(204); return res.end();
    }
    const tdm = p.match(/^\/api\/trips\/([^/]+)$/);
    if (tdm && req.method === 'DELETE') {
      const who = riderFor(req);
      if (!who) return err(res, 401, 'unauthorized', 'no token');
      if (!isOrganizer(who)) return err(res, 403, 'forbidden', 'organizers only');
      const t = TRIPS.find((x) => x.id === tdm[1]);
      if (!t) return err(res, 404, 'not_found', 'no such trip');
      TRIPS.splice(TRIPS.indexOf(t), 1);
      res.writeHead(204); return res.end();
    }
    if (p === '/api/me') {
      const who = riderFor(req);
      if (!who) return err(res, 401, 'unauthorized', 'no token');
      return json(res, 200, { rider: RIDERS.find((r) => r.id === who), device_id: 'd0000000-0000-4000-8000-000000000001', platform: 'web', group, group_code: CODE.value });
    }
    if (p === `/api/resorts/${RESORT_ID}/package`) {
      const files = {};
      for (const [k, body] of Object.entries(pkgFiles)) {
        files[k] = { url: `/packages/${RESORT_ID}/${k}.geojson?v=dev-1`, bytes: Buffer.byteLength(body), sha256: createHash('sha256').update(body).digest('hex') };
      }
      if (tiles) {
        for (const k of ['terrain', 'imagery']) {
          files[k] = {
            url: `/packages/${RESORT_ID}/${k}.pmtiles?v=dev-1`, bytes: tiles[k].length, sha256: createHash('sha256').update(tiles[k]).digest('hex'),
            tile_size: 256, minzoom: 10, maxzoom: k === 'terrain' ? 13 : 14, ...(k === 'terrain' ? { encoding: 'mapbox' } : {}),
          };
        }
      }
      return json(res, 200, {
        resort, version: 'dev-1', built_at: START,
        bbox: [-113.1318, 47.1849, -113.0742, 47.2165], center: [-113.103, 47.2007],
        files, attribution: ['© OpenStreetMap contributors'],
      });
    }
    let pm = p.match(/^\/api\/resorts\/([^/]+)\/package$/);
    const other = pm && OTHER_RESORTS.find((r) => r.id === pm[1]);
    if (other) {
      const body = otherBoundary(other);
      const empty = JSON.stringify(fc([]));
      const f = (k, b) => ({ url: `/packages/${other.id}/${k}.geojson?v=dev-1`, bytes: Buffer.byteLength(b), sha256: createHash('sha256').update(b).digest('hex') });
      return json(res, 200, {
        resort: resortById(other.id), version: 'dev-1', built_at: START,
        bbox: [-113.1318 + other.shift[0], 47.1849 + other.shift[1], -113.0742 + other.shift[0], 47.2165 + other.shift[1]], center: [-113.103 + other.shift[0], 47.2007 + other.shift[1]],
        files: { boundary: f('boundary', body), runs: f('runs', empty), lifts: f('lifts', empty) }, attribution: [],
      });
    }
    if (pm && pm[1] !== RESORT_ID) return err(res, 404, 'not_found', 'no such resort');
    pm = p.match(/^\/packages\/([^/]+)\/(boundary|runs|lifts)\.geojson$/);
    const otherPkg = pm && OTHER_RESORTS.find((r) => r.id === pm[1]);
    if (otherPkg) {
      res.writeHead(200, { 'content-type': 'application/geo+json' });
      return res.end(pm[2] === 'boundary' ? otherBoundary(otherPkg) : JSON.stringify(fc([])));
    }
    let m = p.match(/^\/packages\/([^/]+)\/(terrain|imagery)\.pmtiles$/);
    if (m && tiles && m[1] === RESORT_ID) return sendRange(req, res, tiles[m[2]]);
    m = p.match(/^\/packages\/([^/]+)\/(boundary|runs|lifts|trees)\.geojson$/);
    if (m && m[1] === RESORT_ID && pkgFiles[m[2]]) {
      res.writeHead(200, { 'content-type': 'application/geo+json', 'cache-control': 'public, max-age=60' });
      return res.end(pkgFiles[m[2]]);
    }
    m = p.match(/^\/api\/trips\/([^/]+)\/days\/(\d{4}-\d{2}-\d{2})$/);
    if (m) {
      const tr = TRIPS.find((x) => x.id === m[1]);
      if (!tr) return err(res, 404, 'not_found', 'no such trip');
      if (m[1] !== TRIP_ID) {
        // An older trip with no simulated tracks: an empty day.
        return json(res, 200, { trip: tripOut(tr), date: m[2], cursor: String(Date.now()), riders: RIDERS, tracks: [], segments: [], events: [], media: [], messages: [], stats: [], processed_until: Date.now(), media_zip_url: null });
      }
      return json(res, 200, day(m[2], url.searchParams.get('since'), req));
    }
    // A trip's photos and videos, everyone's or one rider's (0.9.28).
    m = p.match(/^\/api\/trips\/([^/]+)\/media$/);
    if (m) {
      const who = url.searchParams.get('rider');
      const list = visibleMedia(req).filter((x) => x.trip_id === m[1] && (!who || x.rider_id === who)).sort((a, b) => a.taken_at - b.taken_at);
      const q = new URLSearchParams(who ? { rider: who } : {});
      if (list.some((x) => !x.public)) q.set('sig', 'dev');
      return json(res, 200, { media: list, zip_url: list.some((x) => x.original_url) ? `/api/trips/${m[1]}/media.zip${q.size ? `?${q}` : ''}` : null });
    }
    if (/^\/api\/trips\/[^/]+\/media\.zip$/.test(p)) {
      res.writeHead(200, { 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="Hesh.zip"' });
      return res.end(zipEmpty());
    }
    m = p.match(/^\/api\/trips\/([^/]+)\/days\/(\d{4}-\d{2}-\d{2})\/media\.zip$/);
    if (m) {
      res.writeHead(200, { 'content-type': 'application/zip', 'content-disposition': `attachment; filename="corduroy-${m[2]}.zip"` });
      return res.end(zipEmpty());
    }
    if (p === '/api/messages' && req.method === 'GET') {
      const before = Number(url.searchParams.get('before') || Infinity);
      const limit = Math.min(200, Number(url.searchParams.get('limit') || 50));
      return json(res, 200, { messages: MESSAGES.filter((x) => x.t < before).sort((a, b) => b.t - a.t).slice(0, limit) });
    }
    if (p === '/api/events' && req.method === 'POST') {
      const who = riderFor(req);
      if (!who) return err(res, 401, 'unauthorized', 'no token');
      const body = await readBody(req);
      let accepted = 0, duplicates = 0, rejected = 0;
      for (const e of body?.events ?? []) {
        if (!e?.id || typeof e.t !== 'number' || !['jump', 'state', 'bookmark'].includes(e.type)) { rejected++; continue; }
        if (e.type !== 'bookmark') { accepted++; continue; }
        if (BOOKMARKS.some((x) => x.id === e.id)) { duplicates++; continue; }
        const ev = { id: e.id, rider_id: who, t: e.t, type: 'bookmark' };
        BOOKMARKS.push(ev);
        accepted++;
        for (const c of clients) send(c, 'event', { event: ev });
      }
      return json(res, 200, { accepted, duplicates, dropped: 0, rejected });
    }
    if (p === '/api/messages' && req.method === 'POST') {
      const who = riderFor(req);
      if (!who) return err(res, 401, 'unauthorized', 'no token');
      const body = await readBody(req);
      if (!body || typeof body.text !== 'string' || !body.text.trim() || !body.id || typeof body.t !== 'number') return err(res, 422, 'invalid', 'bad message');
      const old = MESSAGES.find((x) => x.id === body.id);
      if (old) return json(res, 200, old);
      const msg = { id: body.id, rider_id: who, t: body.t, text: body.text.slice(0, 2000), trip_id: TRIP_ID };
      MESSAGES.push(msg);
      for (const c of clients) send(c, 'message', { message: msg });
      return json(res, 200, msg);
    }
    if (p === '/api/group/riders') {
      if ((url.searchParams.get('code') || '').trim().toUpperCase() !== CODE.value) return err(res, 403, 'bad_code', 'wrong code');
      return json(res, 200, joinScreen());
    }
    if (p === '/api/join' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body || (body.code || '').trim().toUpperCase() !== CODE.value) return err(res, 403, 'bad_code', 'wrong code');
      if (DEVICES.has(body.device_id)) return json(res, 200, DEVICES.get(body.device_id));
      let rider;
      if (body.rider_id) {
        rider = RIDERS.find((r) => r.id === body.rider_id);
        if (!rider) return err(res, 422, 'invalid', 'no such rider');
      } else {
        if (!body.name || !body.color) return err(res, 422, 'invalid', 'name and color');
        if (RIDERS.some((r) => r.name.toLowerCase() === body.name.trim().toLowerCase())) return err(res, 409, 'name_taken', 'name taken');
        if (RIDERS.some((r) => r.color === body.color)) return err(res, 409, 'color_taken', 'color taken');
        rider = { id: randomUUID(), name: body.name.trim(), color: body.color, avatar_url: null, media_public: true, organizer: false, level: null };
        RIDERS.push(rider);
        for (const c of clients) send(c, 'rider', { rider });
      }
      const token = `dev-token-${++joinN}`;
      TOKENS.set(token, rider.id);
      const out = { token, rider, device_id: body.device_id, group, group_code: CODE.value };
      DEVICES.set(body.device_id, out);
      return json(res, 200, out);
    }
    if (p === '/api/tracker/config') {
      const who = riderFor(req);
      if (!who) return err(res, 401, 'unauthorized', 'no token');
      return json(res, 200, {
        rider_id: who, server_time: Date.now(), ...(currentTrip() ? { trip: currentTrip() } : {}),
        resorts: [{ resort, boundary: boundaryGeo.features[0].geometry }, ...OTHER_RESORTS.map((r) => ({ resort: resortById(r.id), boundary: JSON.parse(otherBoundary(r)).features[0].geometry }))],
        tunables: { fix_interval_ms: 1000, pause_after_still_s: 120, outside_stop_s: 300, outside_min_accuracy_m: 50, day_over_after_min: 90, live_interval_s: 45, stale_after_s: 180, battery_low_pct: 20, battery_low_fix_interval_ms: 30000, battery_stop_pct: 10, jump_min_airtime_ms: 250, batch_max_points: 3600, max_chunk_bytes: 8388608 },
      });
    }
    if (p === '/api/push/vapid-key') return json(res, 200, { public_key: vapidRaw });
    if (p === '/api/device/push') {
      if (!riderFor(req)) return err(res, 401, 'unauthorized', 'no token');
      await readBody(req);
      res.writeHead(204); return res.end();
    }
    m = p.match(/^\/dev\/media\/([^/]+)\/(preview|original)\.(svg|webm)$/);
    if (m) {
      const item = MEDIA.find((x) => x.id === m[1]);
      if (!item || (!item.public && url.searchParams.get('sig') !== 'dev')) return err(res, 404, 'not_found', 'no media');
      const dl = url.searchParams.get('download') === '1' ? { 'content-disposition': `attachment; filename="${item.file_name}"` } : {};
      if (m[3] === 'webm') {
        if (!existsSync(CLIP)) return err(res, 404, 'not_found', 'run node dev/make-clip.mjs');
        return sendRange(req, res, readFileSync(CLIP), 'video/webm', dl);
      }
      const who = RIDERS.find((r) => r.id === item.rider_id)?.name ?? '';
      res.writeHead(200, { 'content-type': 'image/svg+xml', ...dl });
      return res.end(photoSvg(item.hue, `${who}, ${new Date(item.taken_at).toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' })}`, item.height > item.width));
    }
    if (p === '/api/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      const cur = currentTrip();
      send(res, 'snapshot', { server_time: Date.now(), ...(cur ? { trip: cur } : {}), riders: RIDERS, ...(riderFor(req) ? { spots: SPOTS, ski_days: SKI_DAYS } : {}), last_seen: cur && cur.id === TRIP_ID ? simulated().map((r) => forReader(lastSeen(r.id), !!riderFor(req))) : [] });
      clients.add(res);
      if (riderFor(req)) members.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    const av = p.match(/^\/dev\/avatars\/([0-9a-f-]{36})$/);
    if (av && AVATARS.has(av[1])) {
      const a = AVATARS.get(av[1]);
      res.writeHead(200, { 'content-type': a.type, 'cache-control': 'no-cache' });
      return res.end(a.buf);
    }
    if (p === '/dev/avatars/theo.svg') {
      res.writeHead(200, { 'content-type': 'image/svg+xml' });
      return res.end(AVATAR);
    }
    if (p.startsWith('/api/')) return err(res, 404, 'not_found', 'not in the mock');
    return serveStatic(p, res);
  } catch (e) {
    console.error(e);
    err(res, 500, 'server_error', String(e));
  }
});

function sendRange(req, res, buf, type = 'application/vnd.pmtiles', extra = {}) {
  const r = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const head = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'public, max-age=60', ...extra };
  if (!r) { res.writeHead(200, { ...head, 'content-length': buf.length }); return res.end(buf); }
  const start = +r[1];
  const end = Math.min(r[2] ? +r[2] : buf.length - 1, buf.length - 1);
  if (start >= buf.length) { res.writeHead(416, { 'content-range': `bytes */${buf.length}` }); return res.end(); }
  res.writeHead(206, { ...head, 'content-range': `bytes ${start}-${end}/${buf.length}`, 'content-length': end - start + 1 });
  res.end(buf.subarray(start, end + 1));
}

async function serveStatic(p, res) {
  const rel = normalize(decodeURIComponent(p)).replace(/^(\.\.[/\\])+/, '');
  let file = join(DIST, rel);
  try {
    if (!(await stat(file)).isFile()) throw new Error('dir');
  } catch {
    file = join(DIST, 'index.html'); // SPA fallback
  }
  if (CONTROL.navigateStatus && file.endsWith('index.html')) {
    res.writeHead(CONTROL.navigateStatus, { 'content-type': 'text/plain' });
    return res.end('Bad gateway');
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Run `npm run build` first, or use `npm run dev` for the hot-reload server.');
  }
}

// Live pings: riding riders every PING_MS, the paused one every 45 s.
let tick = 0;
setInterval(() => {
  tick++;
  const now = Date.now();
  for (const r of simulated()) {
    if (STALE.has(r.id)) continue;
    if (PAUSED.has(r.id) && tick % Math.round(45000 / PING_MS) !== 0) continue;
    const ping = lastSeen(r.id, now);
    for (const c of clients) send(c, 'ping', { ping: forReader(ping, members.has(c)) });
  }
}, PING_MS);
setInterval(() => { for (const c of clients) if (!frozen.has(c)) c.write(': keepalive\n\n'); }, Number(process.env.MOCK_KEEPALIVE_MS || 20_000));
// Late data now and then, so the map tops up the day.
setInterval(() => {
  const r = RIDERS[Math.floor(Math.random() * 2)];
  for (const c of clients) send(c, 'day_updated', { trip_id: TRIP_ID, date: localDate(Date.now()), rider_id: r.id });
}, Number(process.env.MOCK_DAY_UPDATED_MS || 30_000));

// Moments (0.9.8), with MOCK_MOMENT_MS: one card-worthy moment that often, each kind in turn.
const MOMENTS = [];
const MOMENT_KINDS = [
  { kind: 'air', riders: [1], value: 1200, place: 'Juniper Bowl' },
  { kind: 'first', riders: [3, 4], what: 'intermediate', place: 'Lodgepole' },
  { kind: 'top_speed', riders: [0], value: 16.1, place: 'Juniper Bowl' },
  { kind: 'made_it_down', riders: [3], value: 350, place: 'Lodgepole' },
  { kind: 'met_up', riders: [0, 2], value: 40 * 60_000, place: 'Summit Express' },
  { kind: 'milestone', riders: [1], what: 'vertical', value: 1524, place: 'Juniper Bowl' },
];
// Two wrecks (0.9.23) earlier today, as found from the motion files: never a card.
for (const [i, ago] of [[0, 50 * 60_000], [2, 22 * 60_000]]) {
  const t = Date.now() - ago;
  const id = RIDERS[i].id;
  const pnt = point(id, t);
  MOMENTS.push({ id: randomUUID(), kind: 'wreck', t, start: t - 10_000, end: t + 20_000, rider_ids: [id], lat: pnt.lat, lon: pnt.lon, place: 'Juniper Bowl', what: null, value: 140, feed: false });
}
if (Number(process.env.MOCK_MOMENT_MS)) {
  let k = 0;
  setInterval(() => {
    const spec = MOMENT_KINDS[k++ % MOMENT_KINDS.length];
    const t = Date.now() - 20_000;
    const ids = spec.riders.map((i) => RIDERS[i].id);
    const pnt = point(ids[0], t);
    const m = { id: randomUUID(), kind: spec.kind, t, start: t - 60_000, end: t + 5_000, rider_ids: ids, lat: pnt.lat, lon: pnt.lon, place: spec.place ?? null, what: spec.what ?? null, value: spec.value ?? null, feed: true };
    MOMENTS.push(m);
    for (const c of clients) send(c, 'moment', { moment: m, trip_id: TRIP_ID, date: localDate(t) });
  }, Number(process.env.MOCK_MOMENT_MS));
}

// A new photo shows up live a little after start.
setTimeout(() => {
  const r = RIDERS[0];
  const t = Date.now() - 20_000;
  const pnt = point(r.id, t);
  const id = randomUUID();
  const item = { id, rider_id: r.id, trip_id: TRIP_ID, kind: 'photo', taken_at: t, lat: pnt.lat, lon: pnt.lon, position_source: 'exif', duration_ms: null, width: 1600, height: 1200, file_name: 'IMG_LIVE.svg', public: true, preview_url: `/dev/media/${id}/preview.svg`, original_url: null, hue: 330 };
  MEDIA.push(item);
  const { hue, ...pub } = item;
  for (const c of clients) send(c, 'media', { media: pub });
}, Number(process.env.MOCK_LIVE_MEDIA_MS || 25_000));

server.listen(PORT, () => console.log(`mock Corduroy server on http://localhost:${PORT} (${SCENARIO})`));
