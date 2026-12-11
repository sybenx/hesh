// 3D ground heights, asked for cheaply.
//
// Where a spot is on screen in 3D depends on the ground's height there, and
// MapLibre finds that height by first working out every tile in view (to
// pick which height tile to read). That is the same costly step a whole
// redraw takes, and MapLibre repeats it for every map.project, every rider
// dot each time it moves and every queryTerrainElevation: dozens of times a
// frame while the day plays back, which held phones to 25 to 30 frames a
// second in 3D (60 to 110 flat).
//
// The answer (one zoom level) only changes when the camera moves or new
// height tiles arrive, so it is kept until one of those happens. The heights
// are exactly what MapLibre would give.
import type { Map as MLMap } from 'maplibre-gl';

interface CamLike {
  zoom: number; pitch: number; bearing: number; roll?: number; fov?: number;
  elevation: number; width: number; height: number; center: { lng: number; lat: number };
}
type TerrainLike = {
  getElevationForLngLat(ll: unknown, t: CamLike): number;
  getElevationForLngLatZoom(ll: unknown, z: number): number;
};

/** Bumped whenever height tiles arrive or go, so a kept zoom is never older than the tiles. */
let tilesGen = 0;

const kept = new WeakMap<object, { k: number[]; z: number }>();

function camKey(t: CamLike): number[] {
  return [t.zoom, t.pitch, t.bearing, t.roll ?? 0, t.fov ?? 0, t.elevation, t.width, t.height, t.center.lng, t.center.lat, tilesGen];
}

const same = (a: number[], b: number[]) => a.length === b.length && a.every((v, i) => v === b[i]);

let patched = false;

function patch(terrain: TerrainLike) {
  if (patched) return;
  const proto = Object.getPrototypeOf(terrain) as TerrainLike;
  const slow = proto.getElevationForLngLat;
  if (typeof slow !== 'function' || typeof proto.getElevationForLngLatZoom !== 'function') return;
  patched = true;
  proto.getElevationForLngLat = function (this: TerrainLike, ll: unknown, t: CamLike) {
    const k = camKey(t);
    const had = kept.get(this);
    if (had && same(had.k, k)) return this.getElevationForLngLatZoom(ll, had.z);
    // MapLibre's own way, once: it ends by asking for the height at the zoom it picked.
    let z = 0;
    const own = this.getElevationForLngLatZoom;
    this.getElevationForLngLatZoom = (l: unknown, zz: number) => { z = zz; return own.call(this, l, zz); };
    try {
      const h = slow.call(this, ll, t);
      kept.set(this, { k, z });
      return h;
    } finally {
      delete (this as Partial<TerrainLike>).getElevationForLngLatZoom;
    }
  };
}

export function speedUpTerrain(map: MLMap) {
  const m = map as MLMap & { terrain?: TerrainLike | null };
  map.on('terrain', () => { tilesGen++; if (m.terrain) patch(m.terrain); });
  map.on('sourcedata', (e) => { if (e.sourceId === 'terrain' && (e as { tile?: unknown }).tile) tilesGen++; });
}

/**
 * Turning the 3D ground on or off moves the camera to its new height at once,
 * but each of MapLibre's sources keeps the old ground until its next full
 * update. A line restyled in the same frame (the replay does it every minute,
 * the lifts whenever the ground comes or goes) has its tiles picked with that
 * old ground: sea level seen from over the mountain, thousands of tiles
 * instead of dozens, and the page freezes while it sorts them out. So every
 * source hears about the ground as soon as it changes.
 */
export function keepGroundInStep(map: MLMap) {
  const m = map as unknown as {
    terrain?: unknown;
    style?: { tileManagers?: Record<string, { terrain?: unknown }> };
  };
  map.on('terrain', () => {
    for (const tiles of Object.values(m.style?.tileManagers ?? {})) tiles.terrain = m.terrain;
  });
}
