"""OSM steps: Geofabrik extract download, winter-sports boundary lookup, runs and lifts.

Everything is read from the Geofabrik regional .osm.pbf file and filtered
locally with osmium. No Overpass, no live API.
"""

from __future__ import annotations

import json
import subprocess
from collections import Counter, defaultdict
from pathlib import Path

import osmium
from osgeo import ogr

from . import geo
from .util import download, log, run

GEOFABRIK = "https://download.geofabrik.de"

# Lift ways that a rider never rides, or that are not lifts at all.
SKIP_AERIALWAY = {"pylon", "station", "goods", "zip_line", "yes"}
RUN_KEEP = ["name", "piste:type", "piste:difficulty", "piste:grooming"]
LIFT_KEEP = ["name", "aerialway", "ref"]  # ref: the lift number on the resort's own map ("#12")


def region_pbf(region: str, cache: Path, max_age_h: float = 20, refresh: bool = False,
               cached: bool = False) -> Path:
    """The Geofabrik extract for `region` (e.g. north-america/us/colorado).
    Geofabrik refreshes these daily; a copy younger than max_age_h is reused."""
    region = region.strip("/")
    dest = cache / "osm" / (region.replace("/", "_") + "-latest.osm.pbf")
    return download(f"{GEOFABRIK}/{region}-latest.osm.pbf", dest,
                    max_age_s=0 if refresh else None if cached else max_age_h * 3600)


def auto_region(lon: float, lat: float, cache: Path) -> str:
    """The smallest Geofabrik extract holding a point, e.g. north-america/us/utah, from
    Geofabrik's own index (cached for a week). For `"geofabrik_region": "auto"`."""
    idx = download(f"{GEOFABRIK}/index-v1.json", cache / "osm" / "geofabrik-index-v1.json", max_age_s=7 * 24 * 3600)
    data = json.loads(idx.read_text())
    pt = ogr.Geometry(ogr.wkbPoint)
    pt.AddPoint_2D(lon, lat)
    best, best_area = None, float("inf")
    for f in data.get("features", []):
        url = ((f.get("properties") or {}).get("urls") or {}).get("pbf") or ""
        if not f.get("geometry") or not url.startswith(GEOFABRIK + "/") or not url.endswith("-latest.osm.pbf"):
            continue
        g = ogr.CreateGeometryFromJson(json.dumps(f["geometry"]))
        if g is None or not g.Contains(pt):
            continue
        a = g.GetArea()
        if a < best_area:
            best, best_area = url[len(GEOFABRIK) + 1:-len("-latest.osm.pbf")], a
    if not best:
        raise SystemExit(f"no Geofabrik extract holds {lat:.4f}, {lon:.4f}")
    return best


def extract_timestamp(pbf: Path) -> str | None:
    """When the extract's data was cut (its replication timestamp), e.g.
    2026-12-01T21:21:52Z. None if the file does not say."""
    try:
        out = subprocess.run(["osmium", "fileinfo", "-g", "header.option.osmosis_replication_timestamp",
                              str(pbf)], check=True, capture_output=True, text=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return None
    return out or None


def _osm_id(kind: str, oid: int) -> str:
    return f"{kind}/{oid}"


def _tags(obj) -> dict:
    return {t.k: t.v for t in obj.tags}


# ------------------------------------------------------------ boundary lookup

class _AreaCollector(osmium.SimpleHandler):
    def __init__(self, names: list[str], ids: set[str]):
        super().__init__()
        self.names = [n.casefold() for n in names]
        self.ids = ids
        self.factory = osmium.geom.GeoJSONFactory()
        self.found: list[dict] = []
        self.all_names: list[str] = []

    def area(self, a):
        tags = _tags(a)
        if tags.get("landuse") != "winter_sports":
            return
        oid = _osm_id("way" if a.from_way() else "relation", a.orig_id())
        name = tags.get("name", "")
        if name:
            self.all_names.append(name)
        if oid in self.ids or (name and name.casefold() in self.names):
            try:
                gj = json.loads(self.factory.create_multipolygon(a))
            except Exception as e:  # broken polygon in OSM
                log(f"  skipping {oid}: {e}")
                return
            self.found.append({"osm_id": oid, "name": name, "geometry": gj})


def winter_sports_boundary(pbf: Path, work: Path, names: list[str], ids: list[str]) -> tuple[ogr.Geometry, list[dict]]:
    """Union of the landuse=winter_sports areas matching any of `names` (exact,
    case-insensitive) or `ids` (way/123, relation/456)."""
    # Every winter-sports area in the region; kept next to the extract it came from.
    stem = pbf.name.replace(".osm.pbf", "")
    st = pbf.stat()
    ws = pbf.with_name(f"{stem}.winter_sports.{int(st.st_mtime)}-{st.st_size}.osm.pbf")
    if not ws.exists():
        for old in pbf.parent.glob(f"{stem}.winter_sports.*.osm.pbf"):
            old.unlink()
        tmp = work / ws.name
        run(["osmium", "tags-filter", "-O", "-o", tmp, pbf, "wr/landuse=winter_sports"])
        tmp.replace(ws)
    h = _AreaCollector(names, set(ids))
    h.apply_file(str(ws), locations=True)
    if not h.found:
        close = sorted({n for n in h.all_names
                        if any(q.casefold() in n.casefold() for q in names)})
        raise SystemExit(
            f"no landuse=winter_sports area named {names} or with id {ids} in {pbf.name}. "
            f"Similar names: {close[:20] or 'none'}")
    union = None
    for f in h.found:
        g = geo.from_geojson(f["geometry"])
        if not g.IsValid():
            g = g.MakeValid()
        union = g if union is None else union.Union(g)
        log(f"  boundary part {f['osm_id']} '{f['name']}' {geo.area_km2(g):.1f} km2")
    return union, [{"osm_id": f["osm_id"], "name": f["name"]} for f in h.found]


# ------------------------------------------------------------ runs and lifts

class _RouteMembers(osmium.SimpleHandler):
    """Pass 1: piste route relations and the ways they are made of."""

    def __init__(self):
        super().__init__()
        self.relations: dict[int, dict] = {}
        self.way_to_rel: dict[int, list[int]] = defaultdict(list)

    def relation(self, r):
        tags = _tags(r)
        if tags.get("type") not in ("route", "superroute") or "piste:type" not in tags:
            return
        ways = [m.ref for m in r.members if m.type == "w"]
        self.relations[r.id] = {"tags": tags, "ways": ways}
        for w in ways:
            self.way_to_rel[w].append(r.id)


class _Features(osmium.SimpleHandler):
    """Pass 2: lines, areas and route geometry for pistes and aerialways."""

    def __init__(self, routes: _RouteMembers):
        super().__init__()
        self.routes = routes
        self.factory = osmium.geom.GeoJSONFactory()
        self.runs: list[dict] = []
        self.lifts: list[dict] = []
        self.member_lines: dict[int, list] = {}
        self.skipped = Counter()

    def _keep(self, tags: dict) -> str | None:
        if tags.get("piste:abandoned") == "yes" or tags.get("abandoned") == "yes":
            self.skipped["abandoned"] += 1
            return None
        if "piste:type" in tags:
            return "run"
        aw = tags.get("aerialway")
        if aw and aw not in SKIP_AERIALWAY:
            return "lift"
        return None

    def way(self, w):
        if w.id in self.routes.way_to_rel:
            try:
                self.member_lines[w.id] = json.loads(self.factory.create_linestring(w))["coordinates"]
            except Exception:
                self.skipped["bad member geometry"] += 1
        tags = _tags(w)
        kind = self._keep(tags)
        if not kind:
            return
        if w.is_closed() and tags.get("area") == "yes":
            return  # handled as an area
        try:
            geom = json.loads(self.factory.create_linestring(w))
        except Exception:
            self.skipped["bad way geometry"] += 1
            return
        self._add(kind, "way", w.id, tags, geom)

    def area(self, a):
        tags = _tags(a)
        kind = self._keep(tags)
        if not kind:
            return
        if a.from_way() and tags.get("area") != "yes":
            return  # a closed line (loop), already added as a line
        try:
            geom = json.loads(self.factory.create_multipolygon(a))
        except Exception:
            self.skipped["bad area geometry"] += 1
            return
        self._add(kind, "way" if a.from_way() else "relation", a.orig_id(), tags, geom)

    def _add(self, kind, otype, oid, tags, geom):
        f = {"type": "Feature", "properties": _props(kind, _osm_id(otype, oid), tags), "geometry": geom}
        (self.runs if kind == "run" else self.lifts).append(f)

    def route_features(self) -> list[dict]:
        """Route relations, minus member ways already drawn as pistes of their
        own (those get the route's name instead), so no trail is drawn twice."""
        emitted = {int(f["properties"]["osm_id"].split("/")[1]) for f in self.runs
                   if f["properties"]["osm_id"].startswith("way/")}
        out = []
        for rid, rel in self.routes.relations.items():
            if rel["tags"].get("piste:abandoned") == "yes":
                continue
            lines = [self.member_lines[w] for w in rel["ways"]
                     if w in self.member_lines and w not in emitted]
            if not lines:
                if not any(w in emitted for w in rel["ways"]):
                    self.skipped["route without geometry"] += 1
                continue
            out.append({"type": "Feature",
                        "properties": _props("run", _osm_id("relation", rid), rel["tags"]),
                        "geometry": {"type": "MultiLineString", "coordinates": lines}})
        return out


def _props(kind: str, oid: str, tags: dict) -> dict:
    p = {"osm_id": oid}
    for k in (RUN_KEEP if kind == "run" else LIFT_KEEP):
        if k in tags:
            p[k] = tags[k]
    if "name" not in p:
        # OSM puts a piste's name in piste:name when the way is also a road.
        alt = tags.get("piste:name") or tags.get("piste:ref") or (tags.get("ref") if kind == "lift" else None)
        if alt:
            p["name"] = alt
    if kind == "run" and "piste:difficulty" in p:
        p["difficulty"] = p["piste:difficulty"]  # the contract's short name for it
    return p


def runs_and_lifts(pbf: Path, work: Path, area: ogr.Geometry,
                   trees_area: ogr.Geometry | None = None) -> tuple[dict, dict, dict, dict | None]:
    """Piste and aerialway features intersecting `area` (lon/lat polygon), and
    wooded areas clipped to `trees_area`, from one clip of the extract."""
    whole = area if trees_area is None else area.Union(trees_area)
    b = geo.bbox(whole)
    clip = work / "area.osm.pbf"
    filt = work / "pistes.osm.pbf"
    run(["osmium", "extract", "-O", "-s", "smart", "-S", "types=multipolygon,route,superroute",
         "-b", ",".join(f"{v:.6f}" for v in b), "-o", clip, pbf])
    run(["osmium", "tags-filter", "-O", "-o", filt, clip, "nwr/piste:type", "wr/aerialway"])
    trees = None if trees_area is None else wooded_areas(clip, work, trees_area)

    routes = _RouteMembers()
    routes.apply_file(str(filt))
    h = _Features(routes)
    h.apply_file(str(filt), locations=True)
    runs = h.runs + h.route_features()

    # Name unnamed piste ways after the named route relation they belong to.
    rel_names = {rid: r["tags"].get("name") for rid, r in routes.relations.items()}
    for f in runs:
        p = f["properties"]
        if "name" in p or not p["osm_id"].startswith("way/"):
            continue
        wid = int(p["osm_id"].split("/")[1])
        names = [rel_names[r] for r in routes.way_to_rel.get(wid, []) if rel_names.get(r)]
        if names:
            p["name"] = names[0]

    def inside(features):
        kept = []
        for f in features:
            g = geo.from_geojson(f["geometry"])
            if g.Intersects(area):
                kept.append(f)
        return kept

    runs, lifts = inside(runs), inside(h.lifts)
    for fs in (runs, lifts):
        fs.sort(key=lambda f: f["properties"]["osm_id"])
    stats = coverage_stats(runs, lifts, routes)
    stats["skipped"] = dict(h.skipped)
    return _fc(runs), _fc(lifts), stats, trees


class _Woods(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.factory = osmium.geom.GeoJSONFactory()
        self.items: list[tuple[str, str, dict]] = []
        self.broken = 0

    def area(self, a):
        tags = _tags(a)
        cls = "wood" if tags.get("natural") == "wood" else "forest" if tags.get("landuse") == "forest" else None
        if not cls:
            return
        try:
            gj = json.loads(self.factory.create_multipolygon(a))
        except Exception:
            self.broken += 1
            return
        self.items.append((cls, _osm_id("way" if a.from_way() else "relation", a.orig_id()), gj))


def wooded_areas(clip: Path, work: Path, area: ogr.Geometry, simplify_m: float = 3.0) -> dict:
    """OSM natural=wood and landuse=forest, clipped to `area`, simplified and
    valid. Returns {"fc": FeatureCollection, "union": geometry or None,
    "broken": areas OSM could not assemble}."""
    filt = work / "woods.osm.pbf"
    run(["osmium", "tags-filter", "-O", "-o", filt, clip, "wr/natural=wood", "wr/landuse=forest"])
    h = _Woods()
    h.apply_file(str(filt), locations=True)
    feats, shapes = [], ogr.Geometry(ogr.wkbMultiPolygon)
    for cls, oid, gj in h.items:
        g = geo.from_geojson(gj)
        if not g.IsValid():
            g = g.MakeValid()
        if not g.Intersects(area):
            continue
        g = geo.polygons_only(geo.simplify_m(geo.polygons_only(g.Intersection(area)), simplify_m))
        if g.IsEmpty():
            continue
        if g.GetGeometryCount() == 1:
            g = g.GetGeometryRef(0).Clone()
        feats.append({"type": "Feature", "properties": {"osm_id": oid, "class": cls},
                      "geometry": json.loads(g.ExportToJson(["COORDINATE_PRECISION=6"]))})
        for p in ([g] if g.GetGeometryName() == "POLYGON" else g):
            shapes.AddGeometry(p)
    feats.sort(key=lambda f: f["properties"]["osm_id"])
    # All at once: adding one at a time took 7 minutes for Park City's 1,500.
    union = shapes.UnaryUnion() if feats else None
    return {"fc": _fc(feats), "union": union, "broken": h.broken}


def _fc(features: list[dict]) -> dict:
    return {"type": "FeatureCollection", "features": features}


def coverage_stats(runs: list[dict], lifts: list[dict], routes: _RouteMembers) -> dict:
    def kinds(fs):
        return dict(Counter(f["geometry"]["type"] for f in fs))

    downhill = [f for f in runs if f["properties"].get("piste:type") == "downhill"]
    named_dh = [f for f in downhill if f["properties"].get("name")]
    return {
        "runs": len(runs),
        "runs_named": sum(1 for f in runs if f["properties"].get("name")),
        "runs_by_piste_type": dict(Counter(f["properties"].get("piste:type") for f in runs)),
        "runs_by_geometry": kinds(runs),
        "downhill": len(downhill),
        "downhill_named": len(named_dh),
        "downhill_distinct_names": len({f["properties"]["name"] for f in named_dh}),
        "downhill_by_difficulty": dict(Counter(f["properties"].get("piste:difficulty", "none") for f in downhill)),
        "route_relations": len(routes.relations),
        "lifts": len(lifts),
        "lifts_named": sum(1 for f in lifts if f["properties"].get("name")),
        "lifts_by_type": dict(Counter(f["properties"].get("aerialway") for f in lifts)),
        "lift_names": sorted({f["properties"]["name"] for f in lifts if f["properties"].get("name")}),
    }
