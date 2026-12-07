"""corduroy-pipeline: build one resort's static map package.

    python3 -m corduroy_pipeline build resorts/vail.json
    python3 -m corduroy_pipeline build --boundary /path/area.geojson --name "Test" \
        --timezone America/Denver [--region north-america/us/colorado] [--terrain] [--imagery]
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

from . import __version__, geo
from .util import human_bytes, log, sha256_file, short_hash, write_json

DEFAULT_CACHE = Path(os.environ.get("CORDUROY_CACHE", Path.home() / "corduroy-data" / "pipeline-cache"))
DEFAULT_OUT = Path(os.environ.get("CORDUROY_OUT", Path.home() / "corduroy-data" / "packages"))
# Stable resort ids when the config gives none: uuid5(NS, "corduroy:resort:<slug>").
ID_NAMESPACE = uuid.UUID("9a4f1c2e-5b1d-4c8e-9a51-6f0c1d2e3b4a")

ATTR_OSM = "Map data © OpenStreetMap contributors, ODbL 1.0 (https://www.openstreetmap.org/copyright)"
ATTR_USGS = "Elevation: U.S. Geological Survey, 3D Elevation Program (3DEP)"
ATTR_NAIP = "Imagery: USDA Farm Production and Conservation Business Center, National Agriculture Imagery Program (NAIP) {years}"


def slugify(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-") or "resort"


def load_config(args) -> tuple[dict, Path | None]:
    cfg: dict = {}
    base = None
    if args.config:
        path = Path(args.config).resolve()
        cfg = json.loads(path.read_text())
        base = path.parent
    if args.boundary:
        cfg["boundary"] = {"file": str(Path(args.boundary).resolve())}
    for key, val in (("name", args.name), ("slug", args.slug), ("timezone", args.timezone),
                     ("lifts_close", args.lifts_close), ("buffer_m", args.buffer_m),
                     ("geofabrik_region", args.region), ("id", args.id)):
        if val is not None:
            cfg[key] = val
    quick = not args.config
    for part, flag in (("terrain", args.terrain), ("imagery", args.imagery)):
        section = cfg.setdefault(part, {})
        if flag is not None:
            section["enabled"] = flag
        elif quick:
            section.setdefault("enabled", False)
        else:
            section.setdefault("enabled", True)
        if args.boundary_only:
            section["enabled"] = False
    if args.boundary_only:
        cfg["geofabrik_region"] = None

    missing = [k for k in ("name", "timezone", "boundary") if not cfg.get(k)]
    if missing:
        raise SystemExit(f"missing {', '.join(missing)} (give a config file or --name, --timezone, --boundary)")
    if not re.fullmatch(r"([01][0-9]|2[0-3]):[0-5][0-9]", cfg.setdefault("lifts_close", "16:00")):
        raise SystemExit("lifts_close must be HH:MM")
    cfg.setdefault("buffer_m", 500)
    cfg.setdefault("slug", slugify(cfg["name"]))
    cfg.setdefault("id", str(uuid.uuid5(ID_NAMESPACE, "corduroy:resort:" + cfg["slug"])))
    b = cfg["boundary"]
    if "file" in b and base and not Path(b["file"]).is_absolute():
        b["file"] = str((base / b["file"]).resolve())
    return cfg, base


def round_coords(obj, nd=6):
    if isinstance(obj, list):
        return [round_coords(v, nd) for v in obj]
    if isinstance(obj, float):
        return round(obj, nd)
    return obj


def compare_with_previous(prev_info_path: Path, info: dict) -> list[str]:
    """Sharp drops against the package this build would replace."""
    try:
        old = json.loads(prev_info_path.read_text())
    except (OSError, ValueError):
        return []
    drops = []

    def get(d, *keys):
        for k in keys:
            if not isinstance(d, dict) or k not in d:
                return None
            d = d[k]
        return d

    for label, keys in (("runs", ("steps", "osm", "runs")), ("lifts", ("steps", "osm", "lifts")),
                        ("boundary area km2", ("steps", "boundary", "area_km2")),
                        ("wooded area km2", ("steps", "osm", "trees_km2_in_boundary"))):
        a, b = get(old, *keys), get(info, *keys)
        if a and b is not None and b < 0.8 * a:
            drops.append(f"{label} fell from {a} to {b}")
    a = get(old, "steps", "terrain", "lidar_boundary_coverage")
    b = get(info, "steps", "terrain", "lidar_boundary_coverage")
    if a and b is not None and b < a - 0.1:
        drops.append(f"1 m lidar coverage fell from {a:.0%} to {b:.0%}")
    return drops


def build(args) -> None:
    t0 = time.time()
    cfg, _ = load_config(args)
    cache, out_root = Path(args.cache), Path(args.out)
    slug = cfg["slug"]
    work = cache / "work" / slug
    shutil.rmtree(work, ignore_errors=True)
    work.mkdir(parents=True)
    out_root.mkdir(parents=True, exist_ok=True)
    stage = out_root / f".{slug}.building"
    shutil.rmtree(stage, ignore_errors=True)
    stage.mkdir()

    built = datetime.now(timezone.utc)
    stamp = built.strftime("%Y%m%dT%H%M%SZ")
    info: dict = {"pipeline_version": __version__, "config": cfg, "steps": {}}
    attribution: list[str] = []
    timings: dict = {}

    # 1. Boundary ---------------------------------------------------------
    t = time.time()
    region = cfg.get("geofabrik_region")
    pbf = None
    b = cfg["boundary"]
    if "file" in b:
        boundary = geo.polygons_from_geojson_file(Path(b["file"]))
        bsrc = {"source": "file"}  # the path stays out of the package
    elif "osm_winter_sports_area" in b:
        from . import osm
        if not region or region == "auto":
            raise SystemExit("an OSM boundary needs geofabrik_region (not auto)")
        pbf = osm.region_pbf(region, cache, refresh=args.refresh_osm, cached=args.cached_osm)
        q = b["osm_winter_sports_area"]
        names = q.get("names") or ([q["name"]] if q.get("name") else [])
        boundary, parts = osm.winter_sports_boundary(pbf, work, names, q.get("ids", []))
        bsrc = {"source": "osm", "parts": parts, "extract": pbf.name,
                "extract_date": osm.extract_timestamp(pbf)}
    else:
        raise SystemExit("boundary needs 'file' or 'osm_winter_sports_area'")
    bbox = [round(v, 6) for v in geo.bbox(boundary)]
    bsrc["area_km2"] = round(geo.area_km2(boundary), 2)
    info["steps"]["boundary"] = bsrc
    write_json(stage / "boundary.geojson", {"type": "FeatureCollection", "features": [
        {"type": "Feature", "properties": {"name": cfg["name"]}, "geometry": geo.to_geojson(boundary)}]},
        compact=True)
    log(f"boundary: {bsrc['area_km2']} km2, bbox {bbox}")
    if region == "auto":
        from . import osm
        region = osm.auto_region((bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2, cache)
        log(f"osm: extract for this spot is {region}")
        info["config"] = {**cfg, "geofabrik_region": region}
    if bsrc["source"] == "osm":
        attribution.append(ATTR_OSM)
    timings["boundary_s"] = round(time.time() - t, 1)

    # 2. Runs and lifts ---------------------------------------------------
    t = time.time()
    empty = {"type": "FeatureCollection", "features": []}
    runs, lifts, trees = empty, empty, None
    if region:
        from . import osm
        pbf = pbf or osm.region_pbf(region, cache, refresh=args.refresh_osm, cached=args.cached_osm)
        margin = float(cfg.get("feature_margin_m", cfg["buffer_m"]))
        trees_margin = float(cfg.get("trees_margin_m", 1000))
        runs, lifts, stats, woods = osm.runs_and_lifts(pbf, work, geo.buffer_m(boundary, margin),
                                                       geo.buffer_m(boundary, trees_margin))
        trees = woods["fc"]
        u = woods["union"]
        stats["trees"] = len(trees["features"])
        stats["trees_km2_in_boundary"] = round(geo.area_km2(u.Intersection(boundary)), 2) if u else 0.0
        stats["trees_share_of_boundary"] = round(stats["trees_km2_in_boundary"] / max(geo.area_km2(boundary), 1e-9), 3)
        stats["trees_margin_m"] = trees_margin
        if woods["broken"]:
            stats["skipped"]["broken wooded area"] = woods["broken"]
        for fc in (runs, lifts):
            for f in fc["features"]:
                f["geometry"]["coordinates"] = round_coords(f["geometry"]["coordinates"])
        stats["margin_m"] = margin
        stats["extract"] = pbf.name
        stats["extract_date"] = osm.extract_timestamp(pbf)
        info["steps"]["osm"] = stats
        if ATTR_OSM not in attribution:
            attribution.append(ATTR_OSM)
        log(f"osm: {stats['runs']} runs ({stats['runs_named']} named), "
            f"{stats['lifts']} lifts ({stats['lifts_named']} named), "
            f"{stats['trees']} wooded areas ({stats['trees_share_of_boundary']:.0%} of the boundary)")
    else:
        log("osm: no geofabrik_region, runs and lifts left empty")
    write_json(stage / "runs.geojson", runs, compact=True)
    write_json(stage / "lifts.geojson", lifts, compact=True)
    if trees is not None:
        write_json(stage / "trees.geojson", trees, compact=True)
    timings["osm_s"] = round(time.time() - t, 1)

    # 2b. Town map (contract 0.9.5): the near zone around the resort, where
    # people walk, eat and stay. Photos and terrain keep their own margin.
    if region and cfg.get("town", {}).get("enabled", True):
        t = time.time()
        from . import town
        town_margin = float(cfg["buffer_m"]) + float(cfg.get("town", {}).get("margin_m", 12000))
        info["steps"]["town"] = town.build(pbf, work, geo.buffer_m(boundary, town_margin), stage / "town.pmtiles")
        info["steps"]["town"]["margin_m"] = town_margin
        timings["town_s"] = round(time.time() - t, 1)

    # Terrain and imagery cover the boundary plus a margin.
    extent = [round(v, 6) for v in geo.bbox(geo.buffer_m(boundary, float(cfg.get("margin_m", 1000))))]
    info["extent"] = extent

    # 3. Terrain ----------------------------------------------------------
    if cfg["terrain"].get("enabled"):
        t = time.time()
        from . import terrain
        info["steps"]["terrain"] = terrain.build(boundary, extent, cache, work, stage / "terrain.pmtiles", cfg["terrain"], slug)
        attribution.append(ATTR_USGS)
        timings["terrain_s"] = round(time.time() - t, 1)

    # 4. Imagery ----------------------------------------------------------
    if cfg["imagery"].get("enabled"):
        t = time.time()
        from . import imagery
        im = imagery.build(boundary, extent, cache, work, stage / "imagery.pmtiles", cfg["imagery"], slug)
        info["steps"]["imagery"] = im
        attribution.append(ATTR_NAIP.format(years=", ".join(str(y) for y in im["years"])))
        timings["imagery_s"] = round(time.time() - t, 1)

    # 5. Manifest ---------------------------------------------------------
    files = {}
    for key, name in (("boundary", "boundary.geojson"), ("runs", "runs.geojson"), ("lifts", "lifts.geojson"),
                      ("trees", "trees.geojson"), ("town", "town.pmtiles"),
                      ("terrain", "terrain.pmtiles"), ("imagery", "imagery.pmtiles")):
        p = stage / name
        if p.exists():
            files[key] = {"url": name, "bytes": p.stat().st_size, "sha256": sha256_file(p)}
            # Tile archives also say how to draw them (contract 0.2.2).
            files[key].update(info["steps"].get(key, {}).get("manifest", {}))
    # Build time plus a digest of the files: new on every rebuild, and two
    # packages with the same suffix have the same contents.
    version = f"{stamp}-{short_hash(sorted(f['sha256'] for f in files.values()))[:8]}"
    manifest = {
        "resort": {"id": cfg["id"], "name": cfg["name"], "timezone": cfg["timezone"],
                   "lifts_close": cfg["lifts_close"], "buffer_m": cfg["buffer_m"],
                   "package_version": version},
        "version": version,
        "built_at": int(built.timestamp() * 1000),
        "bbox": bbox,
        "center": [round((bbox[0] + bbox[2]) / 2, 6), round((bbox[1] + bbox[3]) / 2, 6)],
        "files": files,
        "attribution": attribution,
    }
    write_json(stage / "manifest.json", manifest)
    timings["total_s"] = round(time.time() - t0, 1)
    info["timings"] = timings
    info["sizes"] = {k: v["bytes"] for k, v in files.items()}
    info["total_bytes"] = sum(info["sizes"].values())
    info["config"]["boundary"] = {k: v for k, v in b.items() if k != "file"} or {"file": "(given)"}
    write_json(stage / "build-info.json", info)

    final = out_root / slug
    prev = out_root / f"{slug}.prev"
    drops = compare_with_previous(final / "build-info.json", info)
    if drops:
        for d in drops:
            log(f"WARNING: {d}")
        if not args.force:
            shutil.rmtree(stage, ignore_errors=True)
            raise SystemExit(f"kept the previous package in {final}: this build lost data "
                             "(often a data source answering badly). Rerun with --force to replace it.")
        log("--force: replacing the previous package anyway")
    if final.exists():
        shutil.rmtree(prev, ignore_errors=True)
        final.rename(prev)
    stage.rename(final)
    shutil.rmtree(work, ignore_errors=True)

    log(f"done: {final} version {version} in {timings['total_s']} s")
    for k, v in files.items():
        log(f"  {v['url']:<18} {human_bytes(v['bytes']):>10}")
    log(f"  total              {human_bytes(info['total_bytes']):>10}")


def main(argv=None) -> None:
    ap = argparse.ArgumentParser(prog="corduroy-pipeline", description="Build a resort map package.")
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("build", help="build one package folder")
    b.add_argument("config", nargs="?", help="resort config JSON (see resorts/)")
    b.add_argument("--boundary", help="boundary GeoJSON file (overrides the config's)")
    b.add_argument("--name")
    b.add_argument("--slug", help="output folder name (default from name)")
    b.add_argument("--id", help="resort UUID (default derived from slug)")
    b.add_argument("--timezone", help="IANA zone, e.g. America/Denver")
    b.add_argument("--lifts-close", help="HH:MM local")
    b.add_argument("--buffer-m", type=float)
    b.add_argument("--region", help="Geofabrik region path, e.g. north-america/us/colorado")
    b.add_argument("--terrain", action=argparse.BooleanOptionalAction, default=None)
    b.add_argument("--imagery", action=argparse.BooleanOptionalAction, default=None)
    b.add_argument("--boundary-only", action="store_true", help="only boundary.geojson, empty runs and lifts")
    b.add_argument("--force", action="store_true",
                   help="replace the previous package even if runs, lifts, area or lidar coverage fell sharply")
    b.add_argument("--refresh-osm", action="store_true", help="download the Geofabrik extract even if cached")
    b.add_argument("--cached-osm", action="store_true",
                   help="use the Geofabrik extract on disk whatever its age (download only if missing)")
    b.add_argument("--cache", default=str(DEFAULT_CACHE))
    b.add_argument("--out", default=str(DEFAULT_OUT))
    args = ap.parse_args(argv)
    if args.cmd == "build":
        build(args)


if __name__ == "__main__":
    sys.exit(main())
