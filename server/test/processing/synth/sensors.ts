// What devices report for a simulated rider. Error models follow common
// phone GNSS behaviour: horizontal error that wanders over tens of seconds
// (Gauss-Markov) plus white noise, worse in gondola cabins and trees;
// occasional teleport spikes; GPS altitude off by tens of meters with its
// own slow wander; Doppler speed good to a few tenths; barometer precise but
// riding the weather. The tracker pauses GPS after 2 minutes still.
import type { ProcEvent, ProcPoint } from '../../../src/processing/index.js';
import { Rng, type Env, type Rider, type Sample } from './rider.js';
import { toLatLon } from './world.js';

// Horizontal error by place, times the open-sky sigma (3.5 m): indoors a
// phone that keeps tracking wanders by ~22 m and reports 26-48 m accuracy.
const ENV_SIGMA: Record<Env, number> = { open: 1, trees: 1.7, cabin: 2.3, indoor: 6.3 };
// GPS altitude error by place, times 8 m: indoors it wanders by ~65 m.
const ENV_ALT: Record<Env, number> = { open: 1, trees: 1.3, cabin: 1.3, indoor: 8 };

class GaussMarkov {
  v = 0;
  constructor(private rng: Rng, private sigma: number, private tauS: number) {
    this.v = rng.normal() * sigma;
  }
  step(dtS: number, sigma = this.sigma): number {
    const phi = Math.exp(-dtS / this.tauS);
    this.v = phi * this.v + Math.sqrt(1 - phi * phi) * sigma * this.rng.normal();
    return this.v;
  }
}

/** Default weather: pressure falling 2.5 hPa over 8 h with a slow wobble. */
export function weatherFrom(t0: number): (t: number) => number {
  return (t) => {
    const h = (t - t0) / 3_600_000;
    return -2.5 * (h / 8) + 0.6 * Math.sin((2 * Math.PI * h) / 5);
  };
}

export function pressureAt(z: number, seaLevelOffset: number): number {
  return (1013.25 + seaLevelOffset) * Math.pow(1 - z / 44330.77, 5.25588);
}

export interface PhoneOpts {
  seed: number;
  baro?: boolean;
  /** Open-sky horizontal error sigma, m. */
  sigma?: number;
  /** Teleport spikes (80-400 m, 1-3 fixes) per fix. */
  spikeRate?: number;
  /** Single-fix jumps of 40-80 m per fix. */
  hopRate?: number;
  /** Fixes from a cell/wifi fallback (acc 80-200 m) per fix. */
  badAccRate?: number;
  altMissing?: number;
  spdMissing?: number;
  spdGlitch?: number;
  altSpikeRate?: number;
  dupRate?: number;
  /** Deliver batches out of order. */
  shuffle?: boolean;
  /** From this time on, one fix per 30 s (battery guardrail). */
  lowPowerFrom?: number;
  /** Only the coarse live-ping fixes, every ~45 s. */
  coarse?: boolean;
  pauseAfterS?: number;
  baroBiasHpa?: number;
  /** GPS altitude bias (Android reports height above the ellipsoid). */
  altBias?: number;
  weather?: (t: number) => number;
  /** Keep only fixes up to this time ("now"). */
  until?: number;
  /** Start recording at this time. */
  from?: number;
  /** Share of indoor fixes lost (phones lose most fixes inside). */
  indoorDrop?: number;
  /** The tracker never decides it is still (indoor GPS rarely looks still to it). */
  noPause?: boolean;
  /** Multiplier on every horizontal and altitude error. */
  noise?: number;
  /**
   * A phone whose fixes jump about: this share of fixes (default half) lands
   * this many meters (sigma) off, each on its own, and says so in its
   * accuracy. Nessa's phone on 2026-12-07 wandered 30-70 m like that.
   */
  jitter?: number;
  jitterShare?: number;
}

export function phone(r: Rider, o: PhoneOpts): { points: ProcPoint[]; events: ProcEvent[] } {
  const rng = new Rng(o.seed);
  const sigma = o.sigma ?? 3.5;
  const ex = new GaussMarkov(rng, sigma, 40);
  const ey = new GaussMarkov(rng, sigma, 40);
  const ez = new GaussMarkov(rng, 8, 150);
  const weather = o.weather ?? weatherFrom(r.samples[0]?.t ?? 0);
  const pauseAfter = (o.pauseAfterS ?? 120) * 1000;
  const points: ProcPoint[] = [];
  const events: ProcEvent[] = [];
  let paused = false;
  let stillSince = -1;
  let lastFix = -Infinity;
  let nextCoarse = -Infinity;
  let spikeUntil = -1;
  let spikeDx = 0;
  let spikeDy = 0;
  const k = o.noise ?? 1;
  for (const s of r.samples) {
    if (o.from !== undefined && s.t < o.from) continue;
    if (o.until !== undefined && s.t > o.until) break;
    const sig = sigma * ENV_SIGMA[s.env] * k;
    const nx = ex.step(1, sig);
    const ny = ey.step(1, sig);
    const nz = ez.step(1, 8 * ENV_ALT[s.env] * k);
    // Spikes last 1-3 seconds of GPS time, whatever the fix rate.
    let spike: [number, number] = [0, 0];
    if (s.t < spikeUntil) spike = [spikeDx, spikeDy];
    else if (rng.chance(o.spikeRate ?? 0.003)) {
      spikeUntil = s.t + Math.floor(rng.range(1, 4)) * 1000;
      const m = rng.range(80, 400);
      const a = rng.range(0, 2 * Math.PI);
      spikeDx = m * Math.cos(a);
      spikeDy = m * Math.sin(a);
      spike = [spikeDx, spikeDy];
    } else if (rng.chance(o.hopRate ?? 0.002)) {
      const m = rng.range(40, 80);
      const a = rng.range(0, 2 * Math.PI);
      spike = [m * Math.cos(a), m * Math.sin(a)];
    }
    // Tracker state: pause after 2 minutes still, resume on movement.
    if (s.v < 0.5) {
      if (stillSince < 0) stillSince = s.t;
    } else stillSince = -1;
    const wantPause = s.off || (!o.noPause && stillSince >= 0 && s.t - stillSince >= pauseAfter);
    if (wantPause && !paused) {
      paused = true;
      events.push({ t: s.t, type: 'state', state: 'paused' });
    } else if (!wantPause && paused && (s.off === false && (s.v >= 0.5 || stillSince < 0))) {
      paused = false;
      events.push({ t: s.t, type: 'state', state: 'riding' });
    }
    if (paused) continue;
    const low = o.lowPowerFrom !== undefined && s.t >= o.lowPowerFrom;
    if (o.coarse) {
      if (s.t < nextCoarse) continue;
      nextCoarse = s.t + Math.round(rng.range(41, 49)) * 1000;
    } else if (s.t - lastFix < (low ? 30_000 : 1000)) continue;
    if (s.env === 'indoor' && rng.chance(o.indoorDrop ?? 0)) continue;
    lastFix = s.t;
    points.push(...phoneFix(rng, s, o, nx, ny, nz, sig, weather, spike));
  }
  return { points: deliver(rng, points, o), events };
}

function phoneFix(
  rng: Rng,
  s: Sample,
  o: PhoneOpts,
  nx: number,
  ny: number,
  nz: number,
  sig: number,
  weather: (t: number) => number,
  spike: [number, number],
): ProcPoint[] {
  let [dx, dy] = spike;
  let acc = Math.min(120, Math.max(3, 1.5 * sig * Math.exp(0.2 * rng.normal())));
  if (dx || dy) {
    if (rng.chance(0.5)) acc *= 3;
  } else if (rng.chance(o.badAccRate ?? 0.002)) {
    acc = rng.range(80, 200);
    dx = acc * rng.normal() * 0.7;
    dy = acc * rng.normal() * 0.7;
  }
  if (o.jitter && rng.chance(o.jitterShare ?? 0.5)) {
    dx += o.jitter * rng.normal();
    dy += o.jitter * rng.normal();
    acc = Math.max(acc, Math.min(120, o.jitter * Math.exp(0.2 * rng.normal())));
  }
  const x = s.x + nx + 0.8 * rng.normal() + dx;
  const y = s.y + ny + 0.8 * rng.normal() + dy;
  const [lat, lon] = toLatLon(x, y);
  const p: ProcPoint = { t: s.t, lat, lon, src: 'phone', acc: round(acc, 1) };
  if (!rng.chance(o.altMissing ?? 0.01)) {
    let alt = s.z + (o.altBias ?? -15) + nz + 2.5 * rng.normal();
    if (rng.chance(o.altSpikeRate ?? 0.002)) alt += (rng.chance(0.5) ? 1 : -1) * rng.range(40, 100);
    p.alt = round(alt, 1);
  }
  if (!rng.chance(o.spdMissing ?? 0.02)) {
    p.spd = round(rng.chance(o.spdGlitch ?? 0.001) ? rng.range(25, 60) : Math.max(0, s.v + 0.2 * rng.normal()), 2);
  }
  if (o.baro !== false) p.p = round(pressureAt(s.z, weather(s.t)) + (o.baroBiasHpa ?? 1.5) + 0.03 * rng.normal(), 2);
  const out = [p];
  if (rng.chance(o.dupRate ?? 0.003)) out.push({ ...p, acc: round(acc + 1, 1) });
  return out;
}

/** Batches arrive in any order, and lines within a batch are not guaranteed sorted. */
function deliver(rng: Rng, points: ProcPoint[], o: PhoneOpts): ProcPoint[] {
  if (o.shuffle === false) return points;
  const batches: ProcPoint[][] = [];
  for (let i = 0; i < points.length; i += 3600) batches.push(points.slice(i, i + 3600));
  for (let i = batches.length - 1; i > 0; i--) {
    const j = Math.floor(rng.next() * (i + 1));
    [batches[i], batches[j]] = [batches[j], batches[i]];
  }
  for (const b of batches) {
    for (let k = 0; k < b.length / 200; k++) {
      const i = Math.floor(rng.next() * b.length);
      const j = Math.floor(rng.next() * b.length);
      [b[i], b[j]] = [b[j], b[i]];
    }
  }
  return batches.flat();
}

export interface GarminOpts {
  seed: number;
  from?: number;
  to?: number;
  /** Watch altitude bias vs truth (its own barometric calibration). */
  altBias?: number;
}

/** Garmin watch: 1 s fixes, barometric altitude, Doppler speed, no accuracy or pressure. */
export function garmin(r: Rider, o: GarminOpts): ProcPoint[] {
  const rng = new Rng(o.seed);
  const ex = new GaussMarkov(rng, 2.5, 40);
  const ey = new GaussMarkov(rng, 2.5, 40);
  const out: ProcPoint[] = [];
  const t0 = r.samples[0]?.t ?? 0;
  for (const s of r.samples) {
    if (o.from !== undefined && s.t < o.from) continue;
    if (o.to !== undefined && s.t > o.to) break;
    const sig = 2.5 * ENV_SIGMA[s.env];
    const [lat, lon] = toLatLon(s.x + ex.step(1, sig), s.y + ey.step(1, sig));
    const drift = 4 * Math.sin((s.t - t0) / 7_200_000);
    out.push({
      t: s.t,
      lat,
      lon,
      src: 'garmin',
      alt: round(s.z + (o.altBias ?? 18) + drift + 0.25 * rng.normal(), 1),
      spd: round(Math.max(0, s.v + 0.12 * rng.normal()), 2),
    });
  }
  return out;
}

export interface OwnTracksOpts {
  seed: number;
  withAlt?: boolean;
}

/** Stock OwnTracks in move mode: sparse, irregular, speed usually missing (stored as 0). */
export function owntracks(r: Rider, o: OwnTracksOpts): ProcPoint[] {
  const rng = new Rng(o.seed);
  const ex = new GaussMarkov(rng, 6, 40);
  const ey = new GaussMarkov(rng, 6, 40);
  const out: ProcPoint[] = [];
  let next = r.samples[0]?.t ?? 0;
  for (const s of r.samples) {
    const nx = ex.step(1, 6 * ENV_SIGMA[s.env]);
    const ny = ey.step(1, 6 * ENV_SIGMA[s.env]);
    const still = s.v < 0.5;
    // Movement wakes it up: a report follows soon after the rider sets off.
    if (!still && !s.off && next - s.t > 60_000) next = s.t + Math.round(rng.range(10, 30)) * 1000;
    if (s.t < next) continue;
    next = s.t + Math.round(still || s.off ? rng.range(120, 600) : rng.range(15, 60)) * 1000;
    const [lat, lon] = toLatLon(s.x + nx, s.y + ny);
    const p: ProcPoint = { t: s.t, lat, lon, src: 'owntracks', acc: Math.round(Math.min(65, Math.max(5, 9 * ENV_SIGMA[s.env] * Math.exp(0.3 * rng.normal())))) };
    if (o.withAlt) p.alt = Math.round(s.z - 15 + 10 * rng.normal());
    // OwnTracks omits vel when zero; the server stores missing as 0.
    p.spd = rng.chance(0.7) ? 0 : Math.round(s.v * 3.6) / 3.6;
    out.push(p);
  }
  return out;
}

function round(v: number, d: number): number {
  const f = 10 ** d;
  return Math.round(v * f) / f;
}
