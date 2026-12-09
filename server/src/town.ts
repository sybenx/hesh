// Building footprints from a resort package's town map (town.pmtiles, vector
// tiles), for track processing: on foot inside a lodge is part of the
// break, not a walk (contract 0.9.17). Place names, for around town (0.9.24). Reads PMTiles v3 (directories gzip or
// uncompressed) and Mapbox Vector Tiles with just enough protobuf to pull
// out one layer's polygons. Never throws: a file it cannot read has no
// buildings.
import { closeSync, openSync, readSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

/** Longest a building list is built from: tiles at the archive's top zoom over the area asked for. */
const MAX_TILES = 400;

type BBox = [number, number, number, number];

interface Entry { tileId: number; offset: number; length: number; runLength: number }

/** Building polygons ([lon, lat] rings, outer ring first) of the `buildings` layer over bbox [minLon, minLat, maxLon, maxLat]. */
export function buildingsInTown(path: string, area: BBox, layerName = 'buildings'): GeoJSON.FeatureCollection {
  const out: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };
  const a = openArchive(path);
  if (!a) return out;
  try {
    const z = a.maxZoom;
    const [x0, y1] = lonLatToTile(area[0], area[1], z);
    const [x1, y0] = lonLatToTile(area[2], area[3], z);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > MAX_TILES) return out;
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const t = a.tile(z, x, y);
        if (t) for (const poly of polygonsOfLayer(t, layerName, z, x, y)) out.features.push({ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: poly } });
      }
    }
  } catch {
    return { type: 'FeatureCollection', features: [] };
  } finally {
    a.close();
  }
  return out;
}

/** A named place of the town map's `places` layer (contract 0.9.6). */
export interface TownPlace { name: string; cls: string; lon: number; lat: number }

/**
 * Every named place (`places` layer: towns, villages, hamlets,
 * neighbourhoods) of a town map, read at its lowest zoom over the whole
 * archive. Around town (0.9.24) names where a rider is from these.
 */
export function placesInTown(path: string): TownPlace[] {
  const a = openArchive(path);
  if (!a) return [];
  const seen = new Map<string, TownPlace>();
  try {
    const z = a.minZoom;
    const [x0, y1] = lonLatToTile(a.bounds[0], a.bounds[1], z);
    const [x1, y0] = lonLatToTile(a.bounds[2], a.bounds[3], z);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > MAX_TILES) return [];
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const t = a.tile(z, x, y);
        if (!t) continue;
        for (const p of pointsOfLayer(t, 'places', z, x, y)) {
          const name = p.props.name;
          if (typeof name !== 'string' || !name) continue;
          const cls = typeof p.props.class === 'string' ? p.props.class : '';
          // A place cut at a tile edge shows in both tiles: keep one.
          seen.set(`${cls}|${name}|${p.lon.toFixed(3)}|${p.lat.toFixed(3)}`, { name, cls, lon: p.lon, lat: p.lat });
        }
      }
    }
  } catch {
    return [];
  } finally {
    a.close();
  }
  return [...seen.values()];
}

interface Archive {
  minZoom: number;
  maxZoom: number;
  /** [minLon, minLat, maxLon, maxLat] from the header. */
  bounds: BBox;
  tile(z: number, x: number, y: number): Buffer | null;
  close(): void;
}

/** A PMTiles v3 vector archive, or null when the file is not one this can read. */
function openArchive(path: string): Archive | null {
  let fd = -1;
  try {
    fd = openSync(path, 'r');
    const read = (offset: number, length: number): Buffer => {
      const b = Buffer.alloc(length);
      let got = 0;
      while (got < length) {
        const n = readSync(fd, b, got, length - got, offset + got);
        if (n <= 0) break;
        got += n;
      }
      return b.subarray(0, got);
    };
    const h = read(0, 127);
    if (h.length < 127 || h.toString('latin1', 0, 7) !== 'PMTiles' || h[7] !== 3) throw new Error('not pmtiles');
    const u64 = (o: number) => Number(h.readBigUInt64LE(o));
    const rootOff = u64(8);
    const rootLen = u64(16);
    const leafOff = u64(40);
    const dataOff = u64(56);
    const internal = h[97];
    const tileComp = h[98];
    const tileType = h[99];
    if (tileType !== 1 || (internal !== 1 && internal !== 2) || (tileComp !== 1 && tileComp !== 2)) throw new Error('unsupported');
    const unzip = (b: Buffer, comp: number) => (comp === 2 ? gunzipSync(b) : b);
    const dirCache = new Map<number, Entry[]>();
    const dir = (offset: number, length: number): Entry[] => {
      let d = dirCache.get(offset);
      if (!d) dirCache.set(offset, (d = parseDirectory(unzip(read(offset, length), internal))));
      return d;
    };
    const handle = fd;
    return {
      minZoom: h[100],
      maxZoom: h[101],
      bounds: [h.readInt32LE(102) / 1e7, h.readInt32LE(106) / 1e7, h.readInt32LE(110) / 1e7, h.readInt32LE(114) / 1e7],
      tile(z, x, y) {
        const id = zxyToTileId(z, x, y);
        let entries = dir(rootOff, rootLen);
        for (let depth = 0; depth < 4; depth++) {
          const e = findTile(entries, id);
          if (!e) return null;
          if (e.runLength > 0) return unzip(read(dataOff + e.offset, e.length), tileComp);
          entries = dir(leafOff + e.offset, e.length);
        }
        return null;
      },
      close() { closeSync(handle); },
    };
  } catch {
    if (fd >= 0) closeSync(fd);
    return null;
  }
}

// ------------------------------------------------------------------ PMTiles

class Reader {
  pos = 0;
  constructor(readonly b: Uint8Array, readonly end = b.length) {}
  varint(): number {
    let v = 0;
    let mul = 1;
    for (;;) {
      if (this.pos >= this.end) throw new Error('truncated');
      const c = this.b[this.pos++];
      v += (c & 0x7f) * mul;
      if (c < 0x80) return v;
      mul *= 128;
    }
  }
}

function parseDirectory(b: Uint8Array): Entry[] {
  const r = new Reader(b);
  const n = r.varint();
  const entries: Entry[] = [];
  let last = 0;
  for (let i = 0; i < n; i++) {
    last += r.varint();
    entries.push({ tileId: last, offset: 0, length: 0, runLength: 0 });
  }
  for (let i = 0; i < n; i++) entries[i].runLength = r.varint();
  for (let i = 0; i < n; i++) entries[i].length = r.varint();
  for (let i = 0; i < n; i++) {
    const v = r.varint();
    entries[i].offset = v === 0 && i > 0 ? entries[i - 1].offset + entries[i - 1].length : v - 1;
  }
  return entries;
}

function findTile(entries: Entry[], id: number): Entry | null {
  let m = 0;
  let n = entries.length - 1;
  while (m <= n) {
    const k = (n + m) >> 1;
    const c = id - entries[k].tileId;
    if (c > 0) m = k + 1;
    else if (c < 0) n = k - 1;
    else return entries[k];
  }
  if (n >= 0 && (entries[n].runLength === 0 || id - entries[n].tileId < entries[n].runLength)) return entries[n];
  return null;
}

/** PMTiles tile id: tiles of all lower zooms, then the Hilbert curve index at this zoom. */
export function zxyToTileId(z: number, x: number, y: number): number {
  let acc = 0;
  for (let i = 0; i < z; i++) acc += 4 ** i;
  const n = 2 ** z;
  let d = 0;
  let px = x;
  let py = y;
  for (let s = n / 2; s >= 1; s /= 2) {
    const rx = (px & s) > 0 ? 1 : 0;
    const ry = (py & s) > 0 ? 1 : 0;
    d += s * s * ((3 * rx) ^ ry);
    if (ry === 0) {
      if (rx === 1) {
        px = s - 1 - px;
        py = s - 1 - py;
      }
      const t = px;
      px = py;
      py = t;
    }
  }
  return acc + d;
}

function lonLatToTile(lon: number, lat: number, z: number): [number, number] {
  const n = 2 ** z;
  const r = (Math.max(-85, Math.min(85, lat)) * Math.PI) / 180;
  const x = Math.floor(((lon + 180) / 360) * n);
  const y = Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n);
  return [Math.max(0, Math.min(n - 1, x)), Math.max(0, Math.min(n - 1, y))];
}

// ------------------------------------------------------------------ vector tiles

/** Skips one protobuf field of this wire type. */
function skip(r: Reader, wire: number): void {
  if (wire === 0) r.varint();
  else if (wire === 1) r.pos += 8;
  else if (wire === 2) {
    const len = r.varint();
    r.pos += len;
  }
  else if (wire === 5) r.pos += 4;
  else throw new Error('bad wire type');
}

/** Polygons (lon/lat rings, outer first, then its holes) of one layer of a tile. */
function polygonsOfLayer(tile: Uint8Array, name: string, z: number, tx: number, ty: number): GeoJSON.Position[][][] {
  const out: GeoJSON.Position[][][] = [];
  const r = new Reader(tile);
  while (r.pos < r.end) {
    const key = r.varint();
    if (key >> 3 !== 3 || (key & 7) !== 2) {
      skip(r, key & 7);
      continue;
    }
    const len = r.varint();
    const lr = new Reader(tile, r.pos + len);
    lr.pos = r.pos;
    r.pos += len;
    let layerName = '';
    let extent = 4096;
    const features: Array<[number, number]> = [];
    while (lr.pos < lr.end) {
      const k = lr.varint();
      const f = k >> 3;
      if (f === 1 && (k & 7) === 2) {
        const l = lr.varint();
        layerName = Buffer.from(tile.subarray(lr.pos, lr.pos + l)).toString('utf8');
        lr.pos += l;
      } else if (f === 2 && (k & 7) === 2) {
        const l = lr.varint();
        features.push([lr.pos, lr.pos + l]);
        lr.pos += l;
      } else if (f === 5 && (k & 7) === 0) extent = lr.varint();
      else skip(lr, k & 7);
    }
    if (layerName !== name) continue;
    for (const [a, b] of features) out.push(...featurePolygons(tile, a, b, extent, z, tx, ty));
  }
  return out;
}

/** Points (with their string and number properties) of one layer of a tile. */
function pointsOfLayer(tile: Uint8Array, name: string, z: number, tx: number, ty: number): Array<{ lon: number; lat: number; props: Record<string, string | number> }> {
  const out: Array<{ lon: number; lat: number; props: Record<string, string | number> }> = [];
  const r = new Reader(tile);
  const text = (a: number, b: number) => Buffer.from(tile.subarray(a, b)).toString('utf8');
  while (r.pos < r.end) {
    const key = r.varint();
    if (key >> 3 !== 3 || (key & 7) !== 2) {
      skip(r, key & 7);
      continue;
    }
    const len = r.varint();
    const lr = new Reader(tile, r.pos + len);
    lr.pos = r.pos;
    r.pos += len;
    let layerName = '';
    let extent = 4096;
    const features: Array<[number, number]> = [];
    const keys: string[] = [];
    const values: Array<string | number | null> = [];
    while (lr.pos < lr.end) {
      const k = lr.varint();
      const f = k >> 3;
      if (f === 1 && (k & 7) === 2) {
        const l = lr.varint();
        layerName = text(lr.pos, lr.pos + l);
        lr.pos += l;
      } else if (f === 2 && (k & 7) === 2) {
        const l = lr.varint();
        features.push([lr.pos, lr.pos + l]);
        lr.pos += l;
      } else if (f === 3 && (k & 7) === 2) {
        const l = lr.varint();
        keys.push(text(lr.pos, lr.pos + l));
        lr.pos += l;
      } else if (f === 4 && (k & 7) === 2) {
        const l = lr.varint();
        const vr = new Reader(tile, lr.pos + l);
        vr.pos = lr.pos;
        lr.pos += l;
        let v: string | number | null = null;
        while (vr.pos < vr.end) {
          const vk = vr.varint();
          if (vk >> 3 === 1 && (vk & 7) === 2) {
            const sl = vr.varint();
            v = text(vr.pos, vr.pos + sl);
            vr.pos += sl;
          } else if ((vk >> 3 === 4 || vk >> 3 === 5) && (vk & 7) === 0) v = vr.varint();
          else skip(vr, vk & 7);
        }
        values.push(v);
      } else if (f === 5 && (k & 7) === 0) extent = lr.varint();
      else skip(lr, k & 7);
    }
    if (layerName !== name) continue;
    const n = 2 ** z;
    for (const [a, b] of features) {
      const fr = new Reader(tile, b);
      fr.pos = a;
      let type = 0;
      let tags: number[] = [];
      let geom: [number, number] | null = null;
      while (fr.pos < fr.end) {
        const k = fr.varint();
        const f = k >> 3;
        if (f === 2 && (k & 7) === 2) {
          const l = fr.varint();
          const tr = new Reader(tile, fr.pos + l);
          tr.pos = fr.pos;
          fr.pos += l;
          tags = [];
          while (tr.pos < tr.end) tags.push(tr.varint());
        } else if (f === 3 && (k & 7) === 0) type = fr.varint();
        else if (f === 4 && (k & 7) === 2) {
          const l = fr.varint();
          geom = [fr.pos, fr.pos + l];
          fr.pos += l;
        } else skip(fr, k & 7);
      }
      if (type !== 1 || !geom) continue;
      const g = new Reader(tile, geom[1]);
      g.pos = geom[0];
      const c = g.varint();
      if ((c & 7) !== 1 || c >> 3 < 1) continue;
      const zig = (v: number) => (v % 2 === 1 ? -(v + 1) / 2 : v / 2);
      const px = zig(g.varint());
      const py = zig(g.varint());
      const wx = (tx + px / extent) / n;
      const wy = (ty + py / extent) / n;
      const props: Record<string, string | number> = {};
      for (let i = 0; i + 1 < tags.length; i += 2) {
        const kk = keys[tags[i]];
        const vv = values[tags[i + 1]];
        if (kk !== undefined && vv !== null && vv !== undefined) props[kk] = vv;
      }
      out.push({ lon: wx * 360 - 180, lat: (Math.atan(Math.sinh(Math.PI * (1 - 2 * wy))) * 180) / Math.PI, props });
    }
  }
  return out;
}

function featurePolygons(tile: Uint8Array, a: number, b: number, extent: number, z: number, tx: number, ty: number): GeoJSON.Position[][][] {
  const r = new Reader(tile, b);
  r.pos = a;
  let type = 0;
  let geom: [number, number] | null = null;
  while (r.pos < r.end) {
    const k = r.varint();
    const f = k >> 3;
    if (f === 3 && (k & 7) === 0) type = r.varint();
    else if (f === 4 && (k & 7) === 2) {
      const l = r.varint();
      geom = [r.pos, r.pos + l];
      r.pos += l;
    } else skip(r, k & 7);
  }
  if (type !== 3 || !geom) return [];
  const g = new Reader(tile, geom[1]);
  g.pos = geom[0];
  const rings: Array<{ pts: GeoJSON.Position[]; area: number }> = [];
  let x = 0;
  let y = 0;
  let ring: number[][] = [];
  const zig = (v: number) => (v % 2 === 1 ? -(v + 1) / 2 : v / 2);
  const n = 2 ** z;
  const toLonLat = (px: number, py: number): GeoJSON.Position => {
    const wx = (tx + px / extent) / n;
    const wy = (ty + py / extent) / n;
    return [wx * 360 - 180, (Math.atan(Math.sinh(Math.PI * (1 - 2 * wy))) * 180) / Math.PI];
  };
  const close = () => {
    if (ring.length < 3) return;
    let s = 0;
    for (let i = 0; i < ring.length; i++) {
      const [x1, y1] = ring[i];
      const [x2, y2] = ring[(i + 1) % ring.length];
      s += x1 * y2 - x2 * y1;
    }
    const pts = ring.map(([px, py]) => toLonLat(px, py));
    pts.push(pts[0]);
    rings.push({ pts, area: s / 2 });
  };
  while (g.pos < g.end) {
    const c = g.varint();
    const id = c & 7;
    const count = c >> 3;
    if (id === 1 || id === 2) {
      for (let i = 0; i < count; i++) {
        x += zig(g.varint());
        y += zig(g.varint());
        if (id === 1) ring = [];
        ring.push([x, y]);
      }
    } else if (id === 7) {
      close();
      ring = [];
    } else break;
  }
  // Outer rings wind one way in tile space (positive area, y down), holes the other.
  const polys: GeoJSON.Position[][][] = [];
  for (const rg of rings) {
    if (rg.area > 0 || !polys.length) polys.push([rg.pts]);
    else polys[polys.length - 1].push(rg.pts);
  }
  return polys;
}
