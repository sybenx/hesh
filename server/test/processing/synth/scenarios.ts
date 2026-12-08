// Scripted ski days on Test Peak, one per behaviour the processing must get
// right, each with the segments a person would say happened.
import type { ProcEvent, ProcPoint, ResortFeatures } from '../../../src/processing/index.js';
import { Rider, type Sample, type TruthSeg } from './rider.js';
import { garmin, owntracks, phone, type PhoneOpts } from './sensors.js';
import { along, BOWL_LINE, featureCollections, LIFTS, OFFPISTE, pathLength, PISTES, RIDGE_WALK, ROADS, TO_EAGLE, toLatLon, type LiftDef, type XY } from './world.js';

export interface Scenario {
  name: string;
  about: string;
  points: ProcPoint[];
  events: ProcEvent[];
  features: ResortFeatures | null;
  truth: TruthSeg[];
  /** The rider's true 1 Hz trajectory (local meters, true altitude). */
  track: Sample[];
  /** Boundary tolerance, seconds. */
  tolS: number;
  truthStats: { runs: number; vertical: number; distance: number; topSpeed: number; biggestAir: number | null };
  /** Vertical is checked within this share (null: not checked, e.g. no altitude). */
  vertTol: number | null;
  /** Top speed is checked within this share (null: not checked). */
  speedTol: number | null;
  /** Distance skied is checked within this share (null: not checked). */
  distTol: number | null;
  /** Runs that may be missed (and counted short) where the data cannot show them all. */
  runSlack: number;
  /** Share of the time that must carry the right type (default by tolerance). */
  timeFloor?: number;
}

/** 2026-12-08 09:00 at a resort on UTC-7. */
export const DAY0 = Date.UTC(2026, 11, 8, 16, 0, 0);
const FEATURES = featureCollections();

const L = LIFTS;

/** Two halves of the lower Corduroy Lane, a beginner's slope of about 15%. */
const BEGINNER: [XY[], XY[]] = [
  [[-150, 700], [-120, 520]],
  [[-120, 520], [-60, 220]],
];

/** A beginner's run: walking pace with a stop every 20 s, and one short faster bit. */
function beginnerRun(r: Rider, path: XY[]): void {
  const L0 = pathLength(path);
  const a = along(path, 0.4 * L0).p;
  const b = along(path, 0.58 * L0).p;
  r.move([path[0], a], 1.3, { type: 'run', pauseEvery: 20, pauseS: 25 });
  r.move([a, b], 2.6, { type: 'run' });
  r.move([b, path[path.length - 1]], 1.3, { type: 'run', pauseEvery: 20, pauseS: 25 });
}
const bottom = (l: { pts: XY[] }): XY => l.pts[0];
const MID = 1718.3 / 3569; // Gondola One mid-station, as a share of its length
/** Big Dipper from where the connector joins it. */
const BD_LOWER: XY[] = [[500, 1980], [560, 1800], [420, 1100], [200, 500], [20, 30]];

function finish(
  name: string,
  about: string,
  r: Rider,
  o: {
    phone?: PhoneOpts | false;
    extra?: ProcPoint[];
    features?: ResortFeatures | null;
    tolS?: number;
    vertTol?: number | null;
    speedTol?: number | null;
    distTol?: number | null;
    runSlack?: number;
    timeFloor?: number;
    events?: ProcEvent[];
    clip?: [number, number];
    /** The phone recorded nothing in these windows. */
    silent?: Array<[number, number]>;
  } = {},
): Scenario {
  const ph = o.phone === false ? { points: [], events: [] } : phone(r, o.phone ?? { seed: 7 + K });
  let truth = r.truth.map((t) => ({ ...t }));
  if (o.clip) {
    const [a, b] = o.clip;
    truth = truth.filter((t) => t.end >= a && t.start <= b).map((t) => ({ ...t, start: Math.max(t.start, a), end: Math.min(t.end, b) }));
  }
  const features = o.features === undefined ? FEATURES : o.features;
  // With no resort package nothing can be named.
  if (!features) for (const t of truth) if (t.type !== 'idle') t.name = null;
  const inClip = (t: number) => !o.clip || (t >= o.clip[0] && t <= o.clip[1]);
  const jumps: ProcEvent[] = r.jumps.filter((j) => inClip(j.t)).map((j) => ({ t: j.t, type: 'jump' as const, airtime_ms: j.airtime_ms }));
  const heard = (t: number) => !(o.silent ?? []).some(([a, b]) => t >= a && t <= b);
  const events: ProcEvent[] = [...ph.events.filter((e) => heard(e.t)), ...jumps, ...(o.events ?? [])];
  const runs = truth.filter((t) => t.type === 'run');
  // Real air: a jump inside a run, of a length a person can fly.
  const airs = events
    .filter((e) => e.type === 'jump' && e.airtime_ms! <= 3000 && runs.some((s) => e.t >= s.start && e.t <= s.end))
    .map((e) => e.airtime_ms!);
  return {
    name,
    about,
    points: [...ph.points, ...(o.extra ?? [])].filter((p) => heard(p.t)),
    events,
    features,
    truth,
    track: r.samples,
    tolS: o.tolS ?? 20,
    truthStats: {
      runs: runs.length,
      vertical: r.runVertical(truth),
      distance: r.runDistance(truth),
      topSpeed: r.topRunSpeed(o.clip),
      biggestAir: airs.length ? Math.max(...airs) : null,
    },
    vertTol: o.vertTol === undefined ? 0.05 : o.vertTol,
    speedTol: o.speedTol === undefined ? 0.12 : o.speedTol,
    distTol: o.distTol === undefined ? 0.1 : o.distTol,
    runSlack: o.runSlack ?? 0,
    timeFloor: o.timeFloor,
  };
}

// ---------------------------------------------------------------- building blocks

function eagleLap(r: Rider, o: { queue?: number; topStand?: number; stallAt?: number; stallS?: number; ski?: Parameters<Rider['ski']>[1] } = {}): void {
  r.queue(o.queue ?? 90, bottom(L.eagle));
  r.ride(L.eagle, { stallAt: o.stallAt, stallS: o.stallS });
  if (o.topStand) r.stand(o.topStand, o.topStand < 20 ? { type: 'run' } : {});
  r.ski(PISTES.juniper.pts, { name: 'Juniper', ...o.ski });
}

function chairDay(seed: number): Rider {
  const r = new Rider(DAY0, [-905, 1320], seed);
  eagleLap(r, { queue: 90, topStand: 60 });
  eagleLap(r, { queue: 150, topStand: 15, ski: { name: 'Juniper', stops: [{ at: 0.35, dur: 30 }, { at: 0.7, dur: 40 }], jumps: [{ at: 0.5, air: 800 }] } });
  r.stand(90);
  return r;
}

function gondolaFromVillage(r: Rider, queue = 240): void {
  r.walk([[r.x, r.y], [-20, -60], [0, -8]]);
  r.queue(queue, bottom(L.gondola));
  r.ride(L.gondola);
}

// ---------------------------------------------------------------- scenarios

/** Seed offset: scenarios(k) replays every script with new rider and device randomness. */
let K = 0;

export function scenarios(k = 0): Scenario[] {
  K = 1000 * k;
  const out: Scenario[] = [];

  {
    const r = chairDay(11 + K);
    out.push(finish('chairlift', 'Two laps on a detachable chair: lift lines, a stop at the top, stops mid-run, a jump.', r));
  }

  {
    const r = new Rider(DAY0, [-60, -150], 12 + K);
    gondolaFromVillage(r);
    r.stand(120);
    r.ski(PISTES.bigDipper.pts, { name: 'Big Dipper', vBase: 12 });
    r.stand(60);
    out.push(finish('gondola', 'Walk from the village, long line, a 10 min gondola through its mid-station, one long run.', r));
  }

  {
    const r = new Rider(DAY0, [-405, 2715], 13 + K);
    for (let i = 0; i < 2; i++) {
      r.queue(i ? 45 : 60, bottom(L.tbar));
      r.ride(L.tbar);
      r.ski(PISTES.cornice.pts, { name: 'Cornice' });
    }
    r.stand(60);
    out.push(finish('t-bar', 'Surface lift that follows the snow, with a flat bench part way up.', r));
  }

  {
    const r = new Rider(DAY0, [300, -112], 14 + K);
    for (let i = 0; i < 4; i++) {
      r.queue(30, bottom(L.carpet));
      r.ride(L.carpet);
      r.ski(PISTES.bunny.pts, { name: 'Bunny Hill', vBase: 3, turnA: 4, turnL: 20 });
    }
    r.stand(60);
    out.push(finish('magic-carpet', 'Kids on the bunny hill: four magic carpet laps of 10 m each.', r, { vertTol: 0.25 }));
    // GPS altitude cannot see a 10 m drop; 30 s fixes see a lap as a handful of points (review fix 4).
    out.push(
      finish('magic-carpet-no-baro', 'The same laps on a phone without a barometer: each return to the carpet is a run.', r, {
        phone: { seed: 24 + K, baro: false },
        vertTol: null,
        speedTol: 0.25,
        distTol: 0.15,
      }),
    );
    out.push(
      finish('magic-carpet-saver', 'The same laps on battery saver (one fix per 30 s): laps stay apart.', r, {
        phone: { seed: 25 + K, lowPowerFrom: DAY0 },
        tolS: 45,
        vertTol: null,
        speedTol: null,
        distTol: null,
        // A 60 s slide is one or two fixes: one lap in four may not show.
        runSlack: 1,
        timeFloor: 0.8,
      }),
    );
  }

  {
    const r = new Rider(DAY0, [-905, 1320], 15 + K);
    eagleLap(r, { queue: 60, stallAt: 0.4, stallS: 100, topStand: 30 });
    eagleLap(r, { queue: 60, stallAt: 0.6, stallS: 360, topStand: 30 });
    r.stand(60);
    out.push(finish('lift-stall', 'Chair stops 100 s, then 6 min (the phone pauses and goes silent on the chair).', r));
  }

  {
    // The phone says nothing from a minute before boarding the second chair
    // to a minute after unloading (review fix 2): two runs, not one, and the
    // ride is still there, named when the silence starts at a lift's bottom.
    const r = new Rider(DAY0, [-905, 1320], 32 + K);
    for (let i = 0; i < 3; i++) eagleLap(r, { queue: 90, topStand: 15 });
    r.stand(60);
    const lift = r.truth.filter((t) => t.type === 'lift')[1];
    const silent: [number, number] = [lift.start - 60_000, lift.end + 60_000];
    // The first minute of the next run is in the silence too: its distance is not there to measure.
    const tol = { tolS: 75, distTol: 0.15, silent: [silent] };
    out.push(finish('silent-lift', 'No fixes from a minute before the second chair to a minute after it.', r, { phone: { seed: 26 + K }, ...tol }));
    out.push(finish('silent-lift-no-baro', 'The same silence on a phone without a barometer.', r, { phone: { seed: 27 + K, baro: false }, ...tol, vertTol: 0.1 }));
    out.push(
      finish('silent-lift-paused', 'The same, with tracking paused for the silence.', r, {
        phone: { seed: 28 + K },
        ...tol,
        events: [
          { t: silent[0], type: 'state', state: 'paused' },
          { t: silent[1], type: 'state', state: 'riding' },
        ],
      }),
    );
    out.push(finish('silent-lift-no-package', 'The same silence with no resort package: the ride is there, unnamed.', r, { phone: { seed: 29 + K }, ...tol, features: null }));
  }

  {
    const r = new Rider(DAY0, [-60, -150], 16 + K);
    gondolaFromVillage(r, 120);
    r.stand(180);
    r.ride(L.gondola, { from: 1, to: 0 });
    r.walk([[0, 0], [-30, -60], [-80, -120]]);
    out.push(finish('download', 'Up the gondola, photos at the top, ride it back down.', r));
  }

  {
    // Skiing straight down under the gondola at its own 6 m/s on a phone
    // that reports speeds: ordinary turns, then a very even skier. A cabin
    // whose line slows now and then is let through on speed that is flat
    // within seconds; skiers' speed swings through every turn. Runs.
    const under = [...L.gondola.pts].reverse();
    const r = new Rider(DAY0, [-60, -150], 44 + K);
    gondolaFromVillage(r, 120);
    r.stand(15);
    r.ski(under, { steady: 6 });
    r.queue(60, bottom(L.gondola));
    r.ride(L.gondola);
    r.stand(15);
    r.ski(under, { steady: 6, turnA: 3, turnL: 80, speedMod: 0.1 });
    r.stand(60);
    out.push(finish('under-gondola', 'Down under the gondola at its speed with reported speeds, ordinary turns then very even ones: runs, not rides down.', r));
  }

  {
    // Skiing straight down under the chair at the chair's own 5 m/s, on a
    // phone that reports no speeds (review fix 5): runs, not rides down.
    const under = [...L.eagle.pts].reverse();
    const r = new Rider(DAY0, [-905, 1320], 34 + K);
    r.queue(60, bottom(L.eagle));
    r.ride(L.eagle);
    r.stand(15);
    r.ski(under, { steady: 5, turnA: 2, turnL: 25, speedMod: 0.05 });
    r.queue(60, bottom(L.eagle));
    r.ride(L.eagle);
    r.stand(15);
    r.ski(under, { steady: 5, turnA: 0, speedMod: 0 });
    r.stand(60);
    const no = { distTol: 0.15, speedTol: 0.25 };
    out.push(finish('under-chair-no-speed', 'Down under the chair at its speed, small turns then a straight tuck; no reported speeds.', r, { phone: { seed: 34 + K, spdMissing: 1 }, ...no }));
    out.push(finish('under-chair-no-speed-gps', 'The same without a barometer.', r, { phone: { seed: 35 + K, spdMissing: 1, baro: false }, ...no, vertTol: 0.1 }));
  }

  {
    // Two lifts out of one base, 18 m apart and parallel for 1.8 km: a chair
    // that stops there and a gondola that goes on 900 m (review fix 3). The
    // ride is the lift whose top the rider got off at.
    const chair: LiftDef = { name: 'Lionside Express', osm_id: 'way/2101', kind: 'chair_lift', pts: [[1800, 300], [1830, 2130]], speed: 5, detachable: true };
    const gondola: LiftDef = { name: 'Valley Gondola', osm_id: 'way/2102', kind: 'gondola', pts: [[1782, 296], [1830, 3010]], speed: 6, detachable: true };
    const down = (from: XY): XY[] => [from, [1960, from[1] - 120], [2010, 1900], [1990, 1100], [1940, 500], [1795, 290]];
    const r = new Rider(DAY0, [1790, 240], 33 + K);
    for (const l of [chair, chair, gondola]) {
      r.queue(60, bottom(l));
      r.ride(l);
      r.stand(15);
      r.ski(down(l.pts[l.pts.length - 1]));
    }
    r.stand(60);
    const base = featureCollections();
    const features = {
      runs: base.runs,
      lifts: {
        ...base.lifts,
        features: [
          ...base.lifts.features,
          ...[chair, gondola].map((l) => ({
            type: 'Feature' as const,
            properties: { osm_id: l.osm_id, name: l.name, aerialway: l.kind },
            geometry: { type: 'LineString' as const, coordinates: l.pts.map(([x, y]) => [...toLatLon(x, y)].reverse()) },
          })),
        ],
      },
    };
    const par = { features, distTol: 0.15 };
    out.push(finish('parallel-lifts', 'A chair and a gondola side by side: twice up the chair, once up the gondola.', r, { phone: { seed: 30 + K }, ...par }));
    out.push(finish('parallel-lifts-noisy', 'The same without a barometer and twice the GPS error.', r, { phone: { seed: 31 + K, baro: false, noise: 2 }, ...par, vertTol: 0.1, speedTol: 0.2 }));
    out.push(finish('parallel-lifts-saver', 'The same on battery saver (one fix per 30 s).', r, { phone: { seed: 32 + K, lowPowerFrom: DAY0 }, ...par, tolS: 45, vertTol: 0.1, speedTol: null, distTol: null }));
    out.push(finish('parallel-lifts-coarse', 'The same from coarse live pings only.', r, { phone: { seed: 33 + K, coarse: true }, ...par, tolS: 60, vertTol: 0.1, speedTol: null, distTol: null }));
  }

  {
    const r = new Rider(DAY0, [-60, -150], 17 + K);
    r.walk([[-60, -150], [-20, -60], [0, -8]]);
    r.queue(90, bottom(L.gondola));
    r.ride(L.gondola, { to: MID });
    r.stand(60);
    r.ski(PISTES.corduroy.pts, { name: 'Corduroy Lane' });
    r.walk([[10, 40], [0, -5]]);
    r.queue(60, bottom(L.gondola));
    r.ride(L.gondola);
    r.stand(30);
    r.ski(PISTES.bigDipper.pts, { name: 'Big Dipper' });
    r.stand(60);
    out.push(finish('mid-station', 'Gondola to the mid-station and ski from there; then a full ride through the mid-station.', r));
  }

  {
    const r = new Rider(DAY0, [905, 915], 18 + K);
    r.queue(60, bottom(L.ptarmigan));
    r.ride(L.ptarmigan);
    r.ski(PISTES.liftLine.pts, { name: 'Lift Line', vBase: 9, turnA: 6 });
    r.queue(60, bottom(L.ptarmigan));
    r.ride(L.ptarmigan);
    // A very even skier straight down under the chair, at about chair speed.
    r.ski(PISTES.liftLine.pts, { name: 'Lift Line', vBase: 6, turnA: 3, turnL: 80, speedMod: 0.1 });
    r.stand(60);
    out.push(finish('under-lift', 'Skiing straight down under a chair (once fast, once slow and even): runs, not rides down.', r));
  }

  {
    const r = new Rider(DAY0, [-905, 1320], 19 + K);
    r.queue(60, bottom(L.eagle));
    r.ride(L.eagle);
    r.ski([[-990, 3280], [-840, 2800], [-1056, 2350]], { name: 'Big Dipper', endStop: false });
    r.ski(PISTES.ridgeRoad.pts, { endStop: false, turnA: 1, turnL: 40 });
    r.ski(PISTES.connector.pts, { endStop: false });
    r.ski(BD_LOWER, {});
    // Named for the trails it went down, in order (0.9.15), not the flat cat track between them.
    r.expectName('Juniper, then Big Dipper');
    r.stand(60);
    out.push(finish('cat-track', 'One run down two named pistes joined by a 1.6 km flat cat track; named for both, in order.', r));
  }

  {
    const r = new Rider(DAY0, [-905, 1320], 20 + K);
    r.queue(60, bottom(L.eagle));
    r.ride(L.eagle);
    r.ski([[-990, 3280], [-840, 2800], [-1056, 2350]], { name: 'Juniper' });
    r.stand(20, { type: 'run' });
    r.move([[-1056, 2350], [-920, 2375]], 2.6, { type: 'run' }); // skate up a rise
    r.move([[-920, 2375], [-920, 2440]], 0.45, { type: 'run', pauseEvery: 30, pauseS: 6 }); // bootpack
    r.ski([[-920, 2440], [-1000, 2200], [-890, 1800], [-905, 1320]], {});
    r.stand(60);
    out.push(finish('skate-hike', 'Mid-run skate up a rise and a 3 min bootpack beside the chair: still one run.', r));
  }

  {
    const r = new Rider(DAY0, [905, 915], 21 + K);
    r.queue(480, bottom(L.ptarmigan));
    r.ride(L.ptarmigan);
    r.ski(PISTES.ptarmigan.pts, { name: 'Ptarmigan' });
    r.stand(150); // still long enough for the phone to pause
    r.queue(90, bottom(L.ptarmigan));
    r.ride(L.ptarmigan);
    r.ski(PISTES.ptarmigan.pts, { name: 'Ptarmigan' });
    r.stand(60);
    out.push(finish('lift-line', 'An 8 min line, then a line where the phone pauses: idle between run and lift.', r));
  }

  {
    const r = new Rider(DAY0, [-60, -150], 22 + K);
    gondolaFromVillage(r, 60);
    r.ski(PISTES.bigDipper.pts, { name: 'Big Dipper' });
    r.walk([[20, 30], [0, -8]]);
    r.queue(60, bottom(L.gondola));
    r.ride(L.gondola);
    r.ski(PISTES.bigDipper.pts, { name: 'Big Dipper' });
    r.walk([[20, 30], [-60, -40], [-110, -90]]);
    r.gap(75 * 60);
    r.walk([[-110, -90], [-40, -40], [0, -8]]);
    r.queue(60, bottom(L.gondola));
    r.ride(L.gondola);
    r.ski(PISTES.bigDipper.pts, { name: 'Big Dipper' });
    r.stand(60);
    out.push(finish('lunch', 'Lunch indoors with the phone paused for 75 min between laps.', r));
  }

  {
    const r = new Rider(DAY0, [-60, -150], 23 + K);
    gondolaFromVillage(r, 60);
    r.stand(30);
    r.ski(BOWL_LINE, { name: 'Sunrise Bowl', vBase: 11, turnA: 12, turnL: 50 });
    r.queue(60, bottom(L.bowl));
    r.ride(L.bowl);
    r.stand(12, { type: 'run' });
    r.ski(OFFPISTE, { name: null, env: 'trees' });
    r.stand(60);
    out.push(finish('bowl-offpiste', 'An open bowl mapped as an area, then a long off-piste line through trees (no name).', r));
  }

  {
    const r = new Rider(DAY0, along(L.gondola.pts, 0.3 * pathLength(L.gondola.pts)).p, 24 + K);
    r.ride(L.gondola, { from: 0.3 });
    r.stand(30);
    r.ski(PISTES.bigDipper.pts, { name: 'Big Dipper' });
    const from = r.samples[0].t;
    const until = r.truth[r.truth.length - 1].start + 200_000;
    out.push(finish('day-edges', 'Tracking starts on the gondola and the data stops mid-run.', r, { phone: { seed: 9 + K, from, until }, clip: [from, until] }));
  }

  {
    const r = new Rider(DAY0, ROADS.valley[0], 25 + K);
    r.drive(ROADS.valley, { speed: 11, stops: [0.3, 0.65] });
    r.walk([[-40, -120], [-20, -60], [0, -8]]);
    r.queue(60, bottom(L.gondola));
    r.ride(L.gondola);
    r.ski(PISTES.bigDipper.pts, { name: 'Big Dipper' });
    r.walk([[20, 30], [60, -60]]);
    r.drive(ROADS.upperLot, { speed: 9 });
    r.stand(30);
    out.push(finish('car', 'A bus along the valley road before and a car up a switchback road after: idle, not lifts or runs.', r));
  }

  {
    const r = new Rider(DAY0, BEGINNER[0][0], 40 + K);
    r.stand(60);
    beginnerRun(r, BEGINNER[0]);
    r.expectName('Corduroy Lane');
    r.stand(360);
    beginnerRun(r, BEGINNER[1]);
    r.expectName('Corduroy Lane');
    r.stand(60);
    out.push(finish('beginner-laps', 'A beginner\'s two slow runs of about 40 m down a gentle slope, mostly at walking pace, stopping every 20 s, with a 6 min rest between: two runs.', r, { tolS: 45, vertTol: 0.15, speedTol: null, distTol: 0.2 }));
  }

  {
    const r = new Rider(DAY0, bottom(L.gondola), 41 + K);
    r.queue(60, bottom(L.gondola));
    r.ride(L.gondola);
    r.ski([...PISTES.bigDipper.pts.slice(0, -1), [60, 80]], { name: 'Big Dipper' });
    // Skating on one ski across the flat at the bottom to the gondola: idle (a walk).
    r.move([[60, 80], [20, 20], [0, 0]], 1.5, { type: 'idle', wobble: 0.3 });
    r.queue(60, bottom(L.gondola));
    r.ride(L.gondola);
    r.stand(60);
    out.push(finish('skate-to-lift', 'A run, then a minute skating on one ski across the flat to the lift: idle between run and lift.', r));
  }

  {
    const r = chairDay(26 + K);
    const ride2 = r.truth.filter((t) => t.type === 'lift')[1];
    const until = ride2.start + 200_000;
    out.push(finish('open-lift', 'Data up to "now", 200 s into a chair ride: the last segment is an open lift.', r, { phone: { seed: 9 + K, until }, clip: [DAY0, until] }));
  }

  {
    const r = chairDay(27 + K);
    const run2 = r.truth.filter((t) => t.type === 'run')[1];
    const until = run2.start + 120_000;
    out.push(finish('open-run', 'Data up to "now", 2 min into a run: the last segment is an open run.', r, { phone: { seed: 9 + K, until }, clip: [DAY0, until] }));
  }

  {
    const r = chairDay(28 + K);
    out.push(finish('coarse-pings', 'Only the live-ping fixes (every ~45 s) before the detailed batch arrives.', r, { phone: { seed: 10 + K, coarse: true }, tolS: 60, vertTol: 0.08, speedTol: null, distTol: 0.2 }));
  }

  {
    const r = new Rider(DAY0, [-60, -150], 29 + K);
    gondolaFromVillage(r, 120);
    r.stand(60);
    r.ski(PISTES.bigDipper.pts, { name: 'Big Dipper' });
    r.walk([[20, 30], [0, -8]]);
    r.queue(60, bottom(L.gondola));
    r.ride(L.gondola);
    r.ski(PISTES.bigDipper.pts, { name: 'Big Dipper' });
    r.stand(60);
    out.push(finish('coarse-gondola', 'Coarse live pings only, gondola laps.', r, { phone: { seed: 11 + K, coarse: true }, tolS: 60, vertTol: 0.08, speedTol: null, distTol: 0.2 }));
  }

  {
    const r = chairDay(30 + K);
    const lap2 = r.truth.filter((t) => t.type === 'lift')[1].start - 60_000;
    out.push(finish('battery-saver', 'Battery guardrail: one fix per 30 s from the second lap on.', r, { phone: { seed: 12 + K, lowPowerFrom: lap2 }, tolS: 45, vertTol: 0.08, speedTol: null }));
  }

  {
    const r = new Rider(DAY0, [-60, -150], 31 + K);
    gondolaFromVillage(r, 120);
    r.stand(60);
    r.ski(PISTES.bigDipper.pts, { name: 'Big Dipper' });
    r.walk([[20, 30], [0, -8]]);
    r.queue(60, bottom(L.gondola));
    r.ride(L.gondola);
    r.ski(PISTES.bigDipper.pts, { name: 'Big Dipper' });
    r.stand(60);
    const lifts = r.truth.filter((t) => t.type === 'lift');
    const from = lifts[0].start + 300_000;
    const to = r.truth[r.truth.length - 1].end - 400_000;
    const g = garmin(r, { seed: 5 + K, from, to, altBias: 18 });
    out.push(finish('garmin-overlay', 'A Garmin watch over the middle of the day: Garmin preferred, phone fills the ends, altitudes lined up.', r, { phone: { seed: 13 + K, baro: false }, extra: g }));
  }

  {
    const r = chairDay(32 + K);
    out.push(finish('owntracks', 'Stock OwnTracks only: sparse, irregular, no altitude, speed mostly 0.', r, { phone: false, extra: owntracks(r, { seed: 6 + K, withAlt: false }), tolS: 90, vertTol: null, speedTol: null, distTol: 0.25 }));
  }

  {
    const r = chairDay(33 + K);
    out.push(finish('owntracks-alt', 'OwnTracks with GPS altitude.', r, { phone: false, extra: owntracks(r, { seed: 6 + K, withAlt: true }), tolS: 90, vertTol: 0.2, speedTol: null, distTol: 0.25 }));
  }

  {
    const r = chairDay(34 + K);
    out.push(finish('no-features', 'Same chair day with no resort package: still split, no names.', r, { features: null }));
  }

  {
    const r = new Rider(DAY0, [905, 915], 35 + K);
    r.queue(60, bottom(L.ptarmigan));
    r.ride(L.ptarmigan);
    r.ski(PISTES.liftLine.pts, { name: 'Lift Line', vBase: 6, turnA: 3, turnL: 80, speedMod: 0.1 });
    r.stand(60);
    out.push(finish('under-lift-no-features', 'Even skier under the chair, no package: a run.', r, { features: null }));
  }

  {
    const r = chairDay(36 + K);
    out.push(
      finish('bad-fixes', 'Ten times the spikes, hops, cell fixes, duplicates and altitude spikes, out of order.', r, {
        phone: { seed: 14 + K, spikeRate: 0.02, hopRate: 0.02, badAccRate: 0.03, dupRate: 0.02, altSpikeRate: 0.02, spdGlitch: 0.01 },
      }),
    );
  }

  {
    const r = chairDay(37 + K);
    const ride1 = r.truth.filter((t) => t.type === 'lift')[0];
    const runs = r.truth.filter((t) => t.type === 'run');
    out.push(
      finish('jumps', 'Jumps in runs, a phone dropped on the chair (2.6 s "air"), and an impossible 6 s.', r, {
        events: [
          { t: ride1.start + 120_000, type: 'jump', airtime_ms: 2600 },
          { t: runs[0].start + 60_000, type: 'jump', airtime_ms: 1200 },
          { t: runs[0].start + 90_000, type: 'jump', airtime_ms: 6000 },
        ],
      }),
    );
  }

  {
    const r = new Rider(DAY0, [-60, -150], 38 + K);
    gondolaFromVillage(r, 60);
    r.stand(30);
    r.ski(BOWL_LINE, { name: 'Sunrise Bowl', vBase: 11, turnA: 12, turnL: 50 });
    r.queue(60, bottom(L.bowl));
    r.ride(L.bowl);
    r.ski(OFFPISTE, { name: null, env: 'trees' });
    out.push(finish('no-baro', 'A phone without a barometer: GPS altitude only.', r, { phone: { seed: 15 + K, baro: false }, vertTol: 0.1 }));
  }

  {
    // The detailed batch has arrived for the first lap only; the rest is live pings.
    const r = chairDay(39 + K);
    const cut = r.truth.filter((t) => t.type === 'run')[0].end;
    const dense = phone(r, { seed: 17 + K, until: cut });
    const coarse = phone(r, { seed: 18 + K, coarse: true, from: cut + 1000 });
    out.push(
      finish('mixed-density', 'Detailed batch for the morning, only live pings after: one day, two densities.', r, {
        phone: false,
        extra: [...dense.points, ...coarse.points],
        events: [...dense.events, ...coarse.events],
        tolS: 60,
        vertTol: 0.08,
        speedTol: null,
      }),
    );
  }

  {
    const r = chairDay(41 + K);
    out.push(finish('garmin-only', 'Only a Garmin watch: 1 s fixes, barometric altitude, no accuracy.', r, { phone: false, extra: garmin(r, { seed: 19 + K, altBias: -12 }) }));
  }

  {
    // The phone tracker misbehaved after the first lap; the rider switched to OwnTracks.
    const r = chairDay(42 + K);
    const cut = r.truth.filter((t) => t.type === 'lift')[1].start - 100_000;
    const ph = phone(r, { seed: 20 + K, until: cut });
    const ot = owntracks(r, { seed: 21 + K, withAlt: true }).filter((p) => p.t > cut - 600_000);
    out.push(
      finish('phone-then-owntracks', 'Phone for the first lap, OwnTracks after (overlapping by 10 min): phone preferred, OwnTracks fills in.', r, {
        phone: false,
        extra: [...ph.points, ...ot],
        events: ph.events,
        tolS: 90,
        vertTol: 0.15,
        speedTol: null,
      }),
    );
  }

  // Lunch in a lodge with the tracker still recording: indoor GPS wanders by
  // ~22 m and rarely looks still, so the phone never pauses (review fix 1).
  for (const [tag, o, about] of [
    ['lodge-lunch', { indoorDrop: 0.6 }, 'barometer, most indoor fixes lost'],
    ['lodge-lunch-all-fixes', { indoorDrop: 0 }, 'barometer, every indoor fix arrives'],
    ['lodge-lunch-no-baro', { indoorDrop: 0.6, baro: false }, 'GPS altitude only (it wanders ~65 m indoors)'],
    ['lodge-lunch-no-baro-all-fixes', { indoorDrop: 0, baro: false }, 'GPS altitude only, every indoor fix'],
    ['lodge-lunch-2x-noise', { indoorDrop: 0, noise: 2 }, 'barometer, twice the GPS error everywhere'],
    ['lodge-lunch-2x-noise-no-baro', { indoorDrop: 0, noise: 2, baro: false }, 'GPS altitude only, twice the error'],
  ] as Array<[string, Partial<PhoneOpts>, string]>) {
    const r = lodgeDay(43 + K);
    const noisy = (o.noise ?? 1) > 1;
    out.push(
      finish(tag, `A lap, 40 min lunch in a lodge with the phone tracking, a run down: ${about}.`, r, {
        phone: { seed: 22 + K, noPause: true, ...o },
        vertTol: o.baro === false ? (noisy ? 0.15 : 0.1) : 0.05,
        speedTol: noisy ? 0.2 : 0.12,
        distTol: noisy ? 0.2 : 0.1,
      }),
    );
  }

  out.push(fullDay(40 + K));
  return out;
}

/** One lap, lunch in a lodge 60 m from the Eagle Express top, then Juniper down. */
function lodgeDay(seed: number): Rider {
  const r = new Rider(DAY0, [-905, 1320], seed);
  eagleLap(r, { queue: 60, topStand: 30 });
  r.queue(60, bottom(L.eagle));
  r.ride(L.eagle);
  r.walk([[-1000, 3300], [-950, 3330]]);
  r.lodge(40 * 60);
  r.walk([[-950, 3330], [-990, 3283]]);
  r.ski(PISTES.juniper.pts, { name: 'Juniper' });
  r.stand(60);
  return r;
}

/** A phone left in a lodge all day, tracking, GPS altitude only. */
export function phoneInLodge(o: Partial<PhoneOpts> = {}): Scenario {
  const r = new Rider(DAY0, [-950, 3330], 44);
  r.lodge(Math.round(8.3 * 3600));
  return finish('phone-in-lodge', 'A phone left on a lodge table for 8.3 h, tracking: nothing but idle.', r, { phone: { seed: 23, noPause: true, baro: false, ...o } });
}

/** A long day of laps with no pauses: about 30k fixes, for timing. */
export function marathonDay(seed = 50): Scenario {
  const r = new Rider(DAY0, [-905, 1320], seed);
  while (r.t < DAY0 + 8.4 * 3_600_000) eagleLap(r, { queue: 40, topStand: 10 });
  r.stand(60);
  return finish('marathon', 'Eagle Express laps from 9:00 to 17:30 with short lines.', r, { phone: { seed: seed + 1, pauseAfterS: 10_000 } });
}

/** A whole day: bus in, 9 rides on 5 lifts, a stall, lunch, a bowl, off-piste, a cat track, bus out. */
export function fullDay(seed = 40, phoneOpts: Partial<PhoneOpts> = {}): Scenario {
  const r = new Rider(DAY0 - 10 * 60_000, ROADS.valley[0], seed);
  r.drive(ROADS.valley, { speed: 11, stops: [0.3, 0.65] });
  r.walk([[-40, -120], [-20, -60], [0, -8]]);
  r.queue(300, bottom(L.gondola));
  r.ride(L.gondola);
  r.stand(60);
  r.ski(PISTES.bigDipper.pts, { name: 'Big Dipper', vBase: 12, jumps: [{ at: 0.4, air: 650 }] });
  r.walk([[20, 30], [0, -8]]);
  r.queue(180, bottom(L.gondola));
  r.ride(L.gondola);
  r.stand(120);
  r.ski(BOWL_LINE, { name: 'Sunrise Bowl', vBase: 11, turnA: 12, turnL: 50 });
  r.queue(120, bottom(L.bowl));
  r.ride(L.bowl);
  r.stand(12, { type: 'run' });
  r.ski(OFFPISTE, { name: null, env: 'trees', jumps: [{ at: 0.6, air: 1100 }] });
  r.queue(90, bottom(L.ptarmigan));
  r.ride(L.ptarmigan);
  r.ski(PISTES.liftLine.pts, { name: 'Lift Line', vBase: 9 });
  r.queue(60, bottom(L.ptarmigan));
  r.ride(L.ptarmigan, { stallAt: 0.5, stallS: 150 });
  r.ski(PISTES.ptarmigan.pts, { name: 'Ptarmigan', stops: [{ at: 0.5, dur: 90 }] });
  r.walk([[910, 920], [985, 925]]); // along the slope to the lodge
  r.gap(55 * 60);
  r.walk([[985, 925], [910, 905]]);
  r.stand(12, { type: 'run' });
  r.ski(PISTES.lowerMain.pts, { name: 'Lower Main' });
  r.walk([[25, 35], [0, -8]]);
  r.queue(120, bottom(L.gondola));
  r.ride(L.gondola);
  r.move(RIDGE_WALK, 2.8, { type: 'run' });
  r.ski(PISTES.cornice.pts, { endStop: true });
  r.expectName('Cornice');
  r.queue(90, bottom(L.tbar));
  r.ride(L.tbar);
  r.ski(PISTES.cornice.pts, { name: 'Cornice', endStop: false });
  r.ski(TO_EAGLE, {});
  r.queue(120, bottom(L.eagle));
  r.ride(L.eagle);
  r.stand(60);
  r.ski(PISTES.juniper.pts, { name: 'Juniper', vBase: 13 });
  r.queue(60, bottom(L.eagle));
  r.ride(L.eagle);
  r.ski([[-990, 3280], [-840, 2800], [-1056, 2350]], { endStop: false });
  r.ski(PISTES.ridgeRoad.pts, { endStop: false, turnA: 1, turnL: 40 });
  r.ski(PISTES.connector.pts, { endStop: false });
  r.ski(BD_LOWER, {});
  r.expectName('Juniper, then Big Dipper');
  r.walk([[20, 30], [-20, -60], [-40, -120]]);
  r.drive([...ROADS.valley].reverse(), { speed: 11, stops: [0.5] });
  return finish('full-day', 'A full day (4 h 20 min of it riding): bus, 9 rides on 5 lifts (gondola, chairs, T-bar), stall, lunch, bowl, off-piste, cat track.', r, { phone: { seed: 16 + seed, ...phoneOpts } });
}
