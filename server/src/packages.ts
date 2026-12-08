// Resort map packages: a folder per resort under <data>/packages/<id>/ with
// boundary.geojson, runs.geojson, lifts.geojson, optional trees.geojson, terrain and
// imagery PMTiles, and manifest.json. Served as static files.
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { GeoJsonPolygon, ResortPackage } from './contract.js';
import { bbox, extractBoundary } from './geo.js';
import type { ResortFeatures } from './processing/index.js';
import type { ResortRow, Store } from './store.js';
import { isValidTimezone } from './time.js';
import { computeAccess } from './access.js';
import { buildingsInTown } from './town.js';

const FILE_KEYS = ['boundary', 'runs', 'lifts', 'trees', 'access', 'terrain', 'imagery', 'town'] as const;
type FileKey = (typeof FILE_KEYS)[number];
const DEFAULT_NAMES: Record<FileKey, string> = {
  boundary: 'boundary.geojson',
  runs: 'runs.geojson',
  lifts: 'lifts.geojson',
  trees: 'trees.geojson',
  access: 'access.json',
  terrain: 'terrain.pmtiles',
  imagery: 'imagery.pmtiles',
  town: 'town.pmtiles',
};

interface Manifest {
  version?: string;
  built_at?: number | string;
  name?: string;
  timezone?: string;
  lifts_close?: string;
  buffer_m?: number;
  resort?: { id?: string; name?: string; timezone?: string; lifts_close?: string; buffer_m?: number };
  bbox?: number[];
  center?: number[];
  attribution?: string[];
  files?: Partial<Record<FileKey, string | ManifestFile>>;
}

export function packageDir(packagesDir: string, resortId: string): string {
  return join(packagesDir, resortId);
}

function readManifest(dir: string): Manifest {
  const p = join(dir, 'manifest.json');
  if (!existsSync(p)) return {};
  return JSON.parse(readFileSync(p, 'utf8')) as Manifest;
}

function fileName(m: Manifest, key: FileKey): string {
  const f = m.files?.[key];
  if (typeof f === 'string') return basename(f.split('?')[0]);
  if (f && typeof f === 'object') {
    const v = f.path ?? f.url;
    if (v) return basename(v.split('?')[0]);
  }
  return DEFAULT_NAMES[key];
}

interface ManifestFile { url?: string; path?: string; tile_size?: unknown; minzoom?: unknown; maxzoom?: unknown; encoding?: unknown }

/** Tile metadata the pipeline writes for terrain and imagery (contract 0.2.2). */
function tileMeta(f: string | ManifestFile | undefined): Record<string, number | string> {
  const out: Record<string, number | string> = {};
  if (!f || typeof f !== 'object') return out;
  if (f.tile_size === 256 || f.tile_size === 512) out.tile_size = f.tile_size;
  if (Number.isInteger(f.minzoom)) out.minzoom = f.minzoom as number;
  if (Number.isInteger(f.maxzoom)) out.maxzoom = f.maxzoom as number;
  if (f.encoding === 'mapbox') out.encoding = f.encoding;
  return out;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const EMPTY_FC = { type: 'FeatureCollection', features: [] };
const LIFTS_CLOSE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

export interface ResortInput {
  id?: string;
  name: string;
  timezone: string;
  liftsClose: string;
  bufferM: number;
}

function checkInput(r: ResortInput): void {
  if (!r.name) throw new Error('resort name is required');
  if (!isValidTimezone(r.timezone)) throw new Error(`unknown timezone ${r.timezone}`);
  if (!LIFTS_CLOSE.test(r.liftsClose)) throw new Error('lifts close must be HH:MM (24 hour)');
  if (!(r.bufferM >= 0)) throw new Error('buffer must be 0 or more meters');
}

/** A new resort from a boundary alone: empty runs and lifts. */
export function createResort(store: Store, packagesDir: string, input: ResortInput, boundaryJson: unknown): ResortRow {
  checkInput(input);
  const boundary = extractBoundary(boundaryJson);
  const id = input.id ?? randomUUID();
  const builtAt = Date.now();
  const version = `b${builtAt}`;
  const staging = join(packagesDir, `.staging-${id}-${builtAt}`);
  mkdirSync(staging, { recursive: true });
  writeFileSync(join(staging, 'boundary.geojson'), JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: { name: input.name }, geometry: boundary }] }));
  writeFileSync(join(staging, 'runs.geojson'), JSON.stringify(EMPTY_FC));
  writeFileSync(join(staging, 'lifts.geojson'), JSON.stringify(EMPTY_FC));
  const manifest: Manifest = {
    version,
    built_at: builtAt,
    name: input.name,
    timezone: input.timezone,
    lifts_close: input.liftsClose,
    buffer_m: input.bufferM,
    attribution: [],
    files: { boundary: 'boundary.geojson', runs: 'runs.geojson', lifts: 'lifts.geojson' },
  };
  writeFileSync(join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  swapIn(packagesDir, id, staging);
  return store.upsertResort({ id, name: input.name, timezone: input.timezone, lifts_close: input.liftsClose, buffer_m: input.bufferM, boundary: JSON.stringify(boundary), package_version: version });
}

/**
 * Imports a pipeline-built package folder. Resort fields come from its
 * manifest unless given; an existing resort keeps its id and trips.
 */
export function importPackage(store: Store, packagesDir: string, srcDir: string, over: Partial<ResortInput> = {}): ResortRow {
  const m = readManifest(srcDir);
  // The pipeline's stable resort id, so a rebuilt package lands on the same resort.
  const manifestId = m.resort?.id && UUID_RE.test(m.resort.id) ? m.resort.id.toLowerCase() : undefined;
  over = { ...over, id: over.id ?? manifestId };
  const existing = over.id ? store.getResort(over.id) : undefined;
  const input: ResortInput = {
    id: over.id,
    name: over.name ?? m.resort?.name ?? m.name ?? existing?.name ?? '',
    timezone: over.timezone ?? m.resort?.timezone ?? m.timezone ?? existing?.timezone ?? '',
    liftsClose: over.liftsClose ?? m.resort?.lifts_close ?? m.lifts_close ?? existing?.lifts_close ?? '',
    bufferM: over.bufferM ?? m.resort?.buffer_m ?? m.buffer_m ?? existing?.buffer_m ?? 200,
  };
  checkInput(input);
  const bPath = join(srcDir, fileName(m, 'boundary'));
  if (!existsSync(bPath)) throw new Error(`no boundary file at ${bPath}`);
  const boundary = extractBoundary(JSON.parse(readFileSync(bPath, 'utf8')));
  const id = input.id ?? randomUUID();
  const builtAt = Date.now();
  const staging = join(packagesDir, `.staging-${id}-${builtAt}`);
  mkdirSync(packagesDir, { recursive: true });
  cpSync(srcDir, staging, { recursive: true });
  for (const key of ['runs', 'lifts'] as const) {
    const p = join(staging, fileName(m, key));
    if (!existsSync(p)) writeFileSync(p, JSON.stringify(EMPTY_FC));
  }
  const version = m.version ? String(m.version) : `i${builtAt}`;
  const manifest: Manifest = {
    ...m,
    version,
    built_at: m.built_at ?? builtAt,
    name: input.name,
    timezone: input.timezone,
    lifts_close: input.liftsClose,
    buffer_m: input.bufferM,
  };
  writeFileSync(join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  swapIn(packagesDir, id, staging);
  return store.upsertResort({ id, name: input.name, timezone: input.timezone, lifts_close: input.liftsClose, buffer_m: input.bufferM, boundary: JSON.stringify(boundary), package_version: version });
}

function swapIn(packagesDir: string, id: string, staging: string): void {
  const dest = packageDir(packagesDir, id);
  const old = `${dest}.old-${Date.now()}`;
  if (existsSync(dest)) renameSync(dest, old);
  renameSync(staging, dest);
  if (existsSync(old)) rmSync(old, { recursive: true, force: true });
}

// ------------------------------------------------------------ manifest

const hashCache = new Map<string, { key: string; sha256: string }>();

function fileInfo(path: string): { bytes: number; sha256: string } | null {
  if (!existsSync(path)) return null;
  const st = statSync(path);
  if (!st.isFile()) return null;
  const key = `${st.size}:${st.mtimeMs}`;
  const hit = hashCache.get(path);
  if (hit && hit.key === key) return { bytes: st.size, sha256: hit.sha256 };
  const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
  hashCache.set(path, { key, sha256 });
  return { bytes: st.size, sha256 };
}

/**
 * Writes access.json (which lifts lead to each run, contract 0.8.0) into the
 * package folder when it is missing or from an older build of the package.
 * A package whose manifest names its own access file keeps that one.
 */
export function ensureAccess(packagesDir: string, r: ResortRow, m: Manifest = readManifest(packageDir(packagesDir, r.id))): void {
  if (m.files?.access) return;
  const p = join(packageDir(packagesDir, r.id), DEFAULT_NAMES.access);
  try {
    if (existsSync(p) && (JSON.parse(readFileSync(p, 'utf8')) as { package_version?: string }).package_version === r.package_version) return;
  } catch { /* unreadable: write it again */ }
  try {
    const tmp = `${p}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(computeAccess(resortFeatures(packagesDir, r), r.package_version)));
    renameSync(tmp, p);
  } catch { /* the map works without it */ }
}

export function resortPackage(store: Store, packagesDir: string, r: ResortRow): ResortPackage {
  const dir = packageDir(packagesDir, r.id);
  const m = readManifest(dir);
  ensureAccess(packagesDir, r, m);
  const boundary = JSON.parse(r.boundary) as GeoJsonPolygon;
  const bb = m.bbox?.length === 4 ? m.bbox : bbox(boundary);
  const center = m.center?.length === 2 ? m.center : [(bb[0] + bb[2]) / 2, (bb[1] + bb[3]) / 2];
  const files: Record<string, { url: string; bytes: number; sha256: string } & Record<string, unknown>> = {};
  for (const key of FILE_KEYS) {
    const name = fileName(m, key);
    const info = fileInfo(join(dir, name));
    if (info) files[key] = { url: `/packages/${r.id}/${encodeURIComponent(name)}?v=${encodeURIComponent(r.package_version)}`, ...info, ...tileMeta(m.files?.[key]) };
  }
  const builtAt = typeof m.built_at === 'number' ? m.built_at : m.built_at ? Date.parse(m.built_at) || 0 : r.updated_at;
  return {
    resort: store.resortSummary(r),
    version: r.package_version,
    built_at: builtAt,
    bbox: bb,
    center,
    files: files as ResortPackage['files'],
    attribution: m.attribution ?? [],
  };
}

// ------------------------------------------------------------ features for processing

const featureCache = new Map<string, { version: string; features: ResortFeatures | null }>();

export function resortFeatures(packagesDir: string, r: ResortRow): ResortFeatures | null {
  const hit = featureCache.get(r.id);
  if (hit && hit.version === r.package_version) return hit.features;
  let features: ResortFeatures | null = null;
  try {
    const dir = packageDir(packagesDir, r.id);
    const m = readManifest(dir);
    const load = (key: FileKey): GeoJSON.FeatureCollection => {
      const p = join(dir, fileName(m, key));
      return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as GeoJSON.FeatureCollection) : { type: 'FeatureCollection', features: [] };
    };
    features = { runs: load('runs'), lifts: load('lifts') };
    // Lodges and other buildings on the mountain (0.9.16): on foot inside one is no walk.
    const town = join(dir, fileName(m, 'town'));
    const boundary = parseJson<GeoJsonPolygon>(r.boundary);
    if (existsSync(town) && boundary) features.buildings = buildingsInTown(town, bbox(boundary));
  } catch {
    features = null;
  }
  featureCache.set(r.id, { version: r.package_version, features });
  return features;
}

function parseJson<T>(json: string): T | null {
  try {
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}
