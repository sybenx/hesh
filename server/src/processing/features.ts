// Resort features from the map package: OSM aerialways (lift lines) and
// downhill pistes (centerlines or areas), projected and indexed for matching.
import { GridIndex, Polygon, Polyline, projX, projY, segDist2, type Projection } from './geo.js';
import { HOLE, type Grid } from './grid.js';
import type { ResortFeatures } from './index.js';
import { P } from './params.js';

export interface LiftLine {
  idx: number;
  osmId: string | null;
  name: string | null;
  /** OSM aerialway value: chair_lift, gondola, t-bar, magic_carpet, ... */
  kind: string;
  line: Polyline;
}

export interface Piste {
  idx: number;
  osmId: string | null;
  name: string | null;
  difficulty: string | null;
  lines: Polyline[];
  areas: Polygon[];
}

interface SegRef {
  piste: number;
  ax: number;
  ay: number;
  bx: number;
  by: number;
}

export interface Features {
  lifts: LiftLine[];
  pistes: Piste[];
  segIndex: GridIndex<SegRef>;
  areaIndex: GridIndex<{ piste: number; poly: Polygon }>;
  /** Building footprints (contract 0.9.17). */
  buildings: Polygon[];
  buildingIndex: GridIndex<Polygon>;
}

type Props = Record<string, unknown>;

function str(v: unknown): string | null {
  if (typeof v === 'string') {
    const s = v.trim();
    return s ? s : null;
  }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

function osmIdOf(f: GeoJSON.Feature, pr: Props): string | null {
  return str(pr.osm_id) ?? str(pr['@id']) ?? str(pr.id) ?? str(f.id);
}

/** Line parts and polygon rings of a geometry, in [lon, lat] arrays. */
function parts(geom: GeoJSON.Geometry | null | undefined, lines: GeoJSON.Position[][], polys: GeoJSON.Position[][][]): void {
  if (!geom) return;
  switch (geom.type) {
    case 'LineString':
      lines.push(geom.coordinates);
      break;
    case 'MultiLineString':
      lines.push(...geom.coordinates);
      break;
    case 'Polygon':
      polys.push(geom.coordinates);
      break;
    case 'MultiPolygon':
      polys.push(...geom.coordinates);
      break;
    case 'GeometryCollection':
      for (const g of geom.geometries) parts(g, lines, polys);
      break;
    default:
      break;
  }
}

function toLine(pr: Projection, coords: GeoJSON.Position[]): Polyline | null {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const c of coords) {
    if (!Array.isArray(c) || !Number.isFinite(c[0]) || !Number.isFinite(c[1])) continue;
    xs.push(projX(pr, c[0]));
    ys.push(projY(pr, c[1]));
  }
  if (xs.length < 2) return null;
  const l = new Polyline(xs, ys);
  return l.valid ? l : null;
}

function toPolygon(pr: Projection, rings: GeoJSON.Position[][]): Polygon | null {
  const rs: Array<{ xs: number[]; ys: number[] }> = [];
  for (const ring of rings) {
    const xs: number[] = [];
    const ys: number[] = [];
    for (const c of ring ?? []) {
      if (!Array.isArray(c) || !Number.isFinite(c[0]) || !Number.isFinite(c[1])) continue;
      xs.push(projX(pr, c[0]));
      ys.push(projY(pr, c[1]));
    }
    rs.push({ xs, ys });
  }
  const poly = new Polygon(rs);
  return poly.valid ? poly : null;
}

function featuresOf(fc: GeoJSON.FeatureCollection | null | undefined): GeoJSON.Feature[] {
  return fc && Array.isArray(fc.features) ? fc.features.filter((f) => f && typeof f === 'object') : [];
}

export function loadFeatures(rf: ResortFeatures | null, pr: Projection): Features | null {
  if (!rf) return null;
  const lifts: LiftLine[] = [];
  for (const f of featuresOf(rf.lifts)) {
    const props = (f.properties ?? {}) as Props;
    const kind = str(props.aerialway) ?? 'unknown';
    if ((P.NOT_RIDES as readonly string[]).includes(kind)) continue;
    const lines: GeoJSON.Position[][] = [];
    parts(f.geometry, lines, []);
    for (const c of lines) {
      const line = toLine(pr, c);
      if (!line) continue;
      lifts.push({ idx: lifts.length, osmId: osmIdOf(f, props), name: str(props.name) ?? str(props.ref), kind, line });
    }
  }

  const pistes: Piste[] = [];
  for (const f of featuresOf(rf.runs)) {
    const props = (f.properties ?? {}) as Props;
    const type = str(props['piste:type']);
    if (type && (P.NOT_PISTES as readonly string[]).includes(type)) continue;
    const lines: GeoJSON.Position[][] = [];
    const polys: GeoJSON.Position[][][] = [];
    parts(f.geometry, lines, polys);
    const piste: Piste = {
      idx: pistes.length,
      osmId: osmIdOf(f, props),
      name: str(props['piste:name']) ?? str(props.name),
      difficulty: str(props['piste:difficulty']) ?? str(props.difficulty),
      lines: lines.map((c) => toLine(pr, c)).filter((l): l is Polyline => !!l),
      areas: polys.map((r) => toPolygon(pr, r)).filter((p): p is Polygon => !!p),
    };
    if (piste.lines.length || piste.areas.length) pistes.push(piste);
  }

  const segIndex = new GridIndex<SegRef>(250);
  const areaIndex = new GridIndex<{ piste: number; poly: Polygon }>(250);
  for (const p of pistes) {
    for (const l of p.lines) {
      for (let i = 0; i + 1 < l.xs.length; i++) {
        const ax = l.xs[i];
        const ay = l.ys[i];
        const bx = l.xs[i + 1];
        const by = l.ys[i + 1];
        segIndex.insert(Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by), { piste: p.idx, ax, ay, bx, by });
      }
    }
    for (const poly of p.areas) areaIndex.insert(poly.minX, poly.minY, poly.maxX, poly.maxY, { piste: p.idx, poly });
  }
  const buildings: Polygon[] = [];
  const buildingIndex = new GridIndex<Polygon>(250);
  for (const f of featuresOf(rf.buildings)) {
    const polys: GeoJSON.Position[][][] = [];
    parts(f.geometry, [], polys);
    for (const r of polys) {
      const poly = toPolygon(pr, r);
      if (!poly) continue;
      buildings.push(poly);
      buildingIndex.insert(poly.minX, poly.minY, poly.maxX, poly.maxY, poly);
    }
  }
  return { lifts, pistes, segIndex, areaIndex, buildings, buildingIndex };
}

export interface RunMatch {
  piste: Piste | null;
  /** Share of the run's distance on the chosen piste. */
  share: number;
  /** The trails the run went down, in order, each from the grid cell where the run got onto it (contract 0.9.17). */
  trails: Array<{ piste: Piste; k: number }>;
}

/**
 * Per grid cell: 1 on a mapped trail (within TRAIL_NEAR_R of a piste's
 * line, or inside its area), 0 off every trail.
 */
export function cellsOnTrail(g: Grid, F: Features): Uint8Array {
  const out = new Uint8Array(g.n);
  const segs: SegRef[] = [];
  const areas: Array<{ piste: number; poly: Polygon }> = [];
  const r2 = P.TRAIL_NEAR_R * P.TRAIL_NEAR_R;
  for (let k = 0; k < g.n; k++) {
    if (g.kind[k] === HOLE) continue;
    const x = g.x[k];
    const y = g.y[k];
    for (const s of F.segIndex.query(x, y, P.TRAIL_NEAR_R, segs)) {
      if (segDist2(x, y, s.ax, s.ay, s.bx, s.by) <= r2) {
        out[k] = 1;
        break;
      }
    }
    if (out[k]) continue;
    for (const it of F.areaIndex.query(x, y, 0, areas)) {
      if (it.poly.contains(x, y)) {
        out[k] = 1;
        break;
      }
    }
  }
  return out;
}

/**
 * The piste a run was on: every moving cell votes, with the distance it
 * covers, for the closest piste (centerlines beat areas they sit in; moving
 * against a piste's drawn direction costs a little). Named pistes count
 * fully, unnamed connectors half. Falls back to a loose match for open
 * bowls drawn as a single line.
 */
export function matchRun(g: Grid, a: number, b: number, F: Features): RunMatch {
  if (!F.pistes.length) return { piste: null, share: 0, trails: [] };
  const overlap = new Float64Array(F.pistes.length);
  const loose = new Float64Array(F.pistes.length);
  let total = 0;
  const segs: SegRef[] = [];
  const areas: Array<{ piste: number; poly: Polygon }> = [];
  const best = new Float64Array(F.pistes.length);
  const bestLoose = new Float64Array(F.pistes.length);
  // Each cell's closest piste, in order, for the trails the run went down.
  const seq: Array<{ k: number; piste: number; w: number }> = [];
  for (let k = a; k <= b; k++) {
    if (g.kind[k] === HOLE || !g.moving[k]) continue;
    const kn = Math.min(b, k + 1);
    const step = kn > k && g.kind[kn] !== HOLE ? Math.hypot(g.x[kn] - g.x[k], g.y[kn] - g.y[k]) : g.vh[k] * g.stepS;
    // Distance plus the drop, weighted: a run is named for where the skiing
    // happened, not for the cat track that took longest to cross.
    const drop = kn > k && Number.isFinite(g.z[k]) && Number.isFinite(g.z[kn]) ? Math.max(0, g.z[k] - g.z[kn]) : 0;
    // A fix that could be 40 m off says little about which trail it was on.
    const acc = Number.isFinite(g.accMed[k]) ? g.accMed[k] : g.acc[k];
    const wa = Number.isFinite(acc) ? Math.min(1, P.NAME_ACC_REF / Math.max(acc, 1)) : 1;
    const w = (step + P.NAME_DROP_WEIGHT * drop) * wa;
    if (w <= 0) continue;
    total += w;
    const x = g.x[k];
    const y = g.y[k];
    const r = P.RUN_MATCH_R + Math.min(g.acc[k], P.RUN_MATCH_ACC_CAP);
    const hv = g.vh[k] > 0.5 ? 1 / g.vh[k] : 0;
    const hx = g.vx[k] * hv;
    const hy = g.vy[k] * hv;
    best.fill(Infinity);
    bestLoose.fill(Infinity);
    for (const s of F.segIndex.query(x, y, P.BOWL_R, segs)) {
      const d = Math.sqrt(segDist2(x, y, s.ax, s.ay, s.bx, s.by));
      if (d < bestLoose[s.piste]) bestLoose[s.piste] = d;
      if (d > r) continue;
      const sl = Math.hypot(s.bx - s.ax, s.by - s.ay);
      const cos = sl > 0 && hv ? ((s.bx - s.ax) * hx + (s.by - s.ay) * hy) / sl : 1;
      const eff = d + (P.DIR_PENALTY * (1 - cos)) / 2;
      if (eff < best[s.piste]) best[s.piste] = eff;
    }
    for (const it of F.areaIndex.query(x, y, r, areas)) {
      const inside = it.poly.contains(x, y);
      const d = inside ? 0 : it.poly.edgeDist(x, y);
      if (d > r) continue;
      const eff = d + P.AREA_PENALTY;
      if (eff < best[it.piste]) best[it.piste] = eff;
      if (d < bestLoose[it.piste]) bestLoose[it.piste] = d;
    }
    let pick = -1;
    for (let i = 0; i < best.length; i++) if (best[i] < Infinity && (pick < 0 || best[i] < best[pick])) pick = i;
    if (pick >= 0) {
      overlap[pick] += w;
      seq.push({ k, piste: pick, w: (drop + P.TRAIL_DIST_WEIGHT * step) * wa });
    }
    let pickLoose = -1;
    for (let i = 0; i < bestLoose.length; i++) {
      if (bestLoose[i] <= P.BOWL_R && F.pistes[i].name && (pickLoose < 0 || bestLoose[i] < bestLoose[pickLoose])) pickLoose = i;
    }
    if (pickLoose >= 0) loose[pickLoose] += w;
  }
  if (total <= 0) return { piste: null, share: 0, trails: [] };
  let pick = -1;
  let pickScore = 0;
  for (let i = 0; i < overlap.length; i++) {
    if (overlap[i] < P.MIN_NAME_SHARE * total) continue;
    const score = overlap[i] * (F.pistes[i].name ? 1 : P.UNNAMED_WEIGHT);
    if (score > pickScore) {
      pick = i;
      pickScore = score;
    }
  }
  if (pick >= 0) return { piste: F.pistes[pick], share: overlap[pick] / total, trails: trailsOf(F, seq, F.pistes[pick], a, g.stepS) };
  let lp = -1;
  for (let i = 0; i < loose.length; i++) if (loose[i] > 0 && (lp < 0 || loose[i] > loose[lp])) lp = i;
  if (lp >= 0 && loose[lp] >= P.BOWL_MIN_SHARE * total) return { piste: F.pistes[lp], share: loose[lp] / total, trails: [{ piste: F.pistes[lp], k: a }] };
  return { piste: null, share: 0, trails: [] };
}

/**
 * The trails a run went down, in order (contract 0.9.17): the cells' closest
 * pistes in runs of the same trail (ways sharing a name are one trail),
 * weighed by the skiing done on them (drop, plus a little distance: a long
 * flat catwalk at the bottom is not what the run was). The smallest piece
 * goes, and the pieces either side join up when they are the same trail,
 * until every piece left holds TRAIL_MIN_SHARE of the run over TRAIL_MIN_S:
 * crossing another trail for a few seconds is not going down it. The run's main trail (the
 * one it is named for on its own, `piste`) always stays; each piece is told
 * by its biggest way.
 */
function trailsOf(F: Features, seq: Array<{ k: number; piste: number; w: number }>, main: Piste, a: number, stepS: number): Array<{ piste: Piste; k: number }> {
  const key = (i: number) => (F.pistes[i].name ? `n:${F.pistes[i].name}` : `i:${i}`);
  interface Piece { key: string; k: number; w: number; n: number; by: Map<number, number> }
  const pieces: Piece[] = [];
  let total = 0;
  for (const c of seq) {
    // Unnamed connectors count for less, as they do for the run's name.
    const w = c.w * (F.pistes[c.piste].name ? 1 : P.UNNAMED_WEIGHT);
    total += w;
    const kk = key(c.piste);
    let last = pieces[pieces.length - 1];
    if (!last || last.key !== kk) pieces.push((last = { key: kk, k: c.k, w: 0, n: 0, by: new Map() }));
    last.w += w;
    last.n++;
    last.by.set(c.piste, (last.by.get(c.piste) ?? 0) + w);
  }
  const merge = (into: Piece, from: Piece) => {
    into.w += from.w;
    into.n += from.n;
    for (const [i, w] of from.by) into.by.set(i, (into.by.get(i) ?? 0) + w);
  };
  const thr = P.TRAIL_MIN_SHARE * total;
  const mk = key(main.idx);
  const weak = (p: Piece) => p.w < thr || p.n * stepS < P.TRAIL_MIN_S;
  for (;;) {
    let small = -1;
    for (let i = 0; i < pieces.length; i++) if (pieces[i].key !== mk && weak(pieces[i]) && (small < 0 || pieces[i].w < pieces[small].w)) small = i;
    if (small < 0) break;
    const [p] = pieces.splice(small, 1);
    // The trails either side join up when they are the same one.
    const prev = pieces[small - 1];
    const next = pieces[small];
    if (!prev && next) next.k = p.k;
    if (prev && next && prev.key === next.key) {
      merge(prev, next);
      pieces.splice(small, 1);
    }
  }
  const out: Array<{ piste: Piste; k: number }> = [];
  for (const p of pieces) {
    let bi = -1;
    for (const [i, w] of p.by) if (bi < 0 || w > (p.by.get(bi) ?? 0)) bi = i;
    if (bi >= 0) out.push({ piste: F.pistes[bi], k: p.k });
  }
  // The main trail is told by its own way wherever it shows.
  for (let i = 0; i < out.length; i++) if (key(out[i].piste.idx) === mk) out[i] = { piste: main, k: out[i].k };
  if (!out.some((t) => t.piste === main)) return [{ piste: main, k: a }];
  out[0].k = a;
  return out;
}
