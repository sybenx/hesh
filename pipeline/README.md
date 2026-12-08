# Map data pipeline

One command turns a resort config into one folder the server hands out as
static files: the boundary, the named runs and lifts, 3D terrain and aerial
photos, plus a `manifest.json` matching `ResortPackage` in
`schema/openapi.yaml`. Everything comes from bulk files; no live map API and
no Overpass.

```
pipeline/run.sh build pipeline/resorts/vail.json
```

The first Vail build takes about 15 to 20 minutes and downloads about
2.3 GB (mostly the Colorado OSM extract and NAIP photos). The result is
57 MB. Rebuilds reuse the cache and take under 2 minutes.

## What it makes

`~/corduroy-data/packages/<slug>/`:

| File | What | Source |
| --- | --- | --- |
| `boundary.geojson` | FeatureCollection, one Polygon/MultiPolygon feature | your GeoJSON file, or the OSM `landuse=winter_sports` area |
| `runs.geojson` | piste lines and areas (`osm_id`, `name`, `piste:type`, `piste:difficulty`, `difficulty`, `piste:grooming`) | Geofabrik extract, filtered with osmium |
| `lifts.geojson` | aerialway lines (`osm_id`, `name`, `aerialway`, `ref`) | same |
| `trees.geojson` | wooded areas for the Snow view: OSM `natural=wood` and `landuse=forest` polygons clipped to the boundary plus 1 km, simplified to 3 m (`osm_id`, `class` = `wood` or `forest`); only when there is a region | same |
| `terrain.pmtiles` | Terrain-RGB (Mapbox encoding), PNG, 512 px tiles | USGS 3DEP: 1 m lidar where it exists, else the 1/3 arc-second (~10 m) DEM |
| `imagery.pmtiles` | aerial photos, WebP, 512 px tiles | USDA NAIP via Microsoft Planetary Computer |
| `manifest.json` | `ResortPackage`: sizes, sha256, bbox, center, version, attribution | |
| `build-info.json` | what the build used and found: OSM counts, lidar coverage, NAIP year, sizes, timings | |

`manifest.json` lists files by bare name (`"url": "terrain.pmtiles"`), relative
to the manifest. The previous build is kept as `<slug>.prev/` until the next one.
A build that comes out with far less than the last one (runs, lifts, boundary
area or wooded area below 80%, or 1 m lidar coverage down by more than 10
points) keeps the old package and says why; `--force` replaces it anyway.

Runs and lifts within `buffer_m` of the boundary are kept (set
`feature_margin_m` to change that). Terrain and imagery cover the boundary's
bounding box plus `margin_m` (default 1000 m).

### Using the tiles in MapLibre

Both archives use 512 px tiles, MapLibre's default, so no `tileSize` is needed:

```js
import { Protocol } from "pmtiles";
maplibregl.addProtocol("pmtiles", new Protocol().tile);
map.addSource("terrain", { type: "raster-dem", url: "pmtiles://" + base + "terrain.pmtiles", encoding: "mapbox" });
map.addSource("imagery", { type: "raster", url: "pmtiles://" + base + "imagery.pmtiles" });
map.setTerrain({ source: "terrain" });
```

Terrain zooms 8 to 14 (about 3.7 m per pixel at Vail), imagery zooms 10 to 16
(about 0.9 m per pixel, the same detail as 256 px tiles at zoom 17). MapLibre
overzooms past the last level.

## Running it

**Docker (normal way).** `run.sh` builds the image `corduroy-pipeline:dev` on
every run (about a second when nothing changed, so code edits always count),
then runs it with the cache and output folders mounted. Any file you name on the command line,
and a config's boundary file, is mounted read-only at its own path, so files
anywhere on disk work. On a Mac without Docker Desktop, `colima start` gives a
headless Docker; `colima stop` when done.

Folders (both outside the repo by default):

- `CORDUROY_CACHE` (default `~/corduroy-data/pipeline-cache`): the Geofabrik
  extract (reused for 20 hours; Geofabrik refreshes daily, `--refresh-osm`
  forces a new one, `--cached-osm` keeps the one on disk whatever its age),
  the elevation and photo mosaics (one set per resort in
  `terrain/<slug>/` and `imagery/<slug>/`; a build deletes the older ones) and
  the last answer from each data catalog (`catalog/`, used if a catalog is down).
- `CORDUROY_OUT` (default `~/corduroy-data/packages`).

The container runs at `nice 10` with `GDAL_NUM_THREADS=2` and `--cpus 2`.

**Natively (development).** Needs GDAL 3.8+ with Python bindings and numpy,
osmium-tool, pyosmium and the `pmtiles` CLI (`brew install gdal osmium-tool
pmtiles`, then pyosmium into the same Python as GDAL's bindings):

```
cd pipeline && nice -n 10 python3 -m corduroy_pipeline build resorts/vail.json
```

## Resort config

```json
{
  "slug": "vail",
  "name": "Vail",
  "timezone": "America/Denver",
  "lifts_close": "16:00",
  "buffer_m": 500,
  "geofabrik_region": "north-america/us/colorado",
  "boundary": { "osm_winter_sports_area": { "names": ["Vail"] } },
  "terrain": { "enabled": true },
  "imagery": { "enabled": true }
}
```

| Key | Meaning |
| --- | --- |
| `slug` | output folder name (default from `name`) |
| `id` | resort UUID for the manifest (default: a stable UUIDv5 of the slug; the server may overwrite it) |
| `name`, `timezone`, `lifts_close`, `buffer_m` | copied into `manifest.resort` |
| `geofabrik_region` | path on download.geofabrik.de without `-latest.osm.pbf`, e.g. `europe/alps` or `north-america/us/utah`; `auto` picks the smallest extract holding the boundary (from Geofabrik's index; needs a `boundary.file`). Leave it out for no runs and lifts |
| `boundary.file` | a GeoJSON file (FeatureCollection, Feature or geometry; all polygons are merged). Relative to the config |
| `boundary.osm_winter_sports_area` | `{"names": [...]}` and/or `{"ids": ["way/123", "relation/456"]}`; every match is merged |
| `feature_margin_m` | how far past the boundary runs and lifts are kept (default `buffer_m`) |
| `trees_margin_m` | how far past the boundary wooded areas are kept (default 1000) |
| `margin_m` | terrain and imagery margin around the boundary (default 1000) |
| `terrain` | `enabled`, `min_zoom` (8), `max_zoom` (14 with lidar, 13 without), `lidar` (false to skip 1 m data) |
| `imagery` | `enabled`, `min_zoom` (10), `max_zoom` (16), `quality` (WebP, 70) |

## Adding a resort

1. Find its winter-sports area: on openstreetmap.org, click the resort with the
   query tool and note the `landuse=winter_sports` way or relation and its name.
   If there is none, or it is wrong, draw a polygon (geojson.io) and save it.
2. Copy `resorts/vail.json` to `resorts/<slug>.json`; set name, timezone,
   lifts-close time, region and boundary.
3. `pipeline/run.sh build pipeline/resorts/<slug>.json`, then read
   `build-info.json` for run and lift counts.

Terrain and imagery are US-only (3DEP, NAIP). Elsewhere, build with
`--no-terrain --no-imagery` until a global source is added.

## Builds the server asks for

A resort added from the app ("Skiing here?") starts with only its boundary.
The server leaves a config for its full map in
`<data>/map-builds/requests/` (with `"geofabrik_region": "auto"`, terrain and
imagery only inside the US). `build-requests.sh` builds each one into
`<data>/map-builds/out/<slug>/` and writes a result file; the server imports
it within a minute. Run it from cron on the server's machine:

```
*/5 * * * * CORDUROY_DATA=/path/to/data /path/to/hesh/pipeline/build-requests.sh >> /tmp/hesh-builds.log 2>&1
```

One build runs at a time (`flock`). A failed build leaves the boundary-only
map. To try again, build it by hand (see Adding a resort) and bring it in
with the server's `resort import --dir <package> --id <resort id>`.

## A test area from a private boundary file

Keep the file outside the repo and name it on the command line. Nothing about
its location goes into the package beyond the polygon itself (`build-info.json`
records only that a file was given).

```
# boundary only, empty runs and lifts
pipeline/run.sh build --boundary ~/private/test-area.geojson \
  --name "Test area" --slug test-area --timezone America/Denver --lifts-close 16:00

# with terrain and imagery
pipeline/run.sh build --boundary ~/private/test-area.geojson \
  --name "Test area" --slug test-area --timezone America/Denver --terrain --imagery

# with OSM runs and lifts too
... --region north-america/us/colorado
```

Without a config file, terrain and imagery are off unless asked for.
`--boundary` also overrides a config's boundary.

## Sources and licences

- OpenStreetMap via Geofabrik (`download.geofabrik.de`), ODbL 1.0: credit
  "© OpenStreetMap contributors".
- USGS 3DEP DEMs, public domain, read from the staged GeoTIFFs on
  `prd-tnm.s3.amazonaws.com`; the TNM Access catalog
  (`tnmaccess.nationalmap.gov`) lists which files cover the area. Only the
  needed window and overview level are read.
- USDA NAIP, public domain, from Microsoft Planetary Computer's `naip`
  collection (STAC search, then the cloud-optimized GeoTIFFs on Azure blob
  storage with the open, no-account read token). The newest year that covers
  the whole area is used. The photos sit in Azure West Europe and one stream
  is slow (about 3 MB/s from Colorado), so pieces download six at a time
  (`CORDUROY_DOWNLOADS`).

The manifest's `attribution` lines carry these credits for the map to show.

## Vail, first build (2 December 2026)

- OSM (Geofabrik extract of 1 December): boundary is the `landuse=winter_sports`
  way 531009607 "Vail", 41.5 km2, including the Back Bowls and Blue Sky Basin.
  364 downhill run segments, 299 named (213 distinct names), all lines (no
  piste areas, so open bowls are centerlines only); 32 lifts, 31 named,
  covering the front side, Back Bowls and Blue Sky. No piste route relations.
- Terrain: 1 m lidar (USGS project CO_Central_Western_2016, 7 tiles) covers
  100% of the boundary. Tiles z8 to z14, about 3.7 m per pixel: 16.7 MB.
- Imagery: NAIP 2023 at 0.3 m, photographed 31 August and 7 September 2023;
  tiles z10 to z16, about 0.9 m per pixel: 42.1 MB.
- Package: 59.0 MB in all. Raising `imagery.max_zoom` to 17 (about 0.46 m per
  pixel) would add roughly 130 MB and four times the photo download.
