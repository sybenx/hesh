"""Town map (contract 0.9.5): streets, buildings, water, parks and named
places around the resort, as one vector tile archive, town.pmtiles.

From the same Geofabrik extract as the runs and lifts, filtered locally with
osmium. GDAL writes the vector tiles (MBTiles), the pmtiles CLI converts them.
No Overpass, no live API.
"""

from __future__ import annotations

import json
from collections import Counter
from pathlib import Path

import osmium
from osgeo import gdal, ogr

from . import geo
from .util import log, run

MINZOOM = 11
MAXZOOM = 15

ROAD_CLASS = {
    "motorway": "motorway", "motorway_link": "motorway", "trunk": "motorway", "trunk_link": "motorway",
    "primary": "primary", "primary_link": "primary",
    "secondary": "secondary", "secondary_link": "secondary",
    "tertiary": "tertiary", "tertiary_link": "tertiary",
    "residential": "street", "unclassified": "street", "living_street": "street", "pedestrian": "street", "road": "street",
    "service": "service",
    "footway": "path", "path": "path", "cycleway": "path", "steps": "path", "track": "path", "bridleway": "path",
}

LANDUSE_CLASS = {
    ("leisure", "park"): "park", ("leisure", "golf_course"): "park", ("leisure", "pitch"): "park",
    ("landuse", "grass"): "grass", ("landuse", "meadow"): "grass", ("landuse", "recreation_ground"): "park",
    ("landuse", "residential"): "residential",
    ("landuse", "commercial"): "commercial", ("landuse", "retail"): "commercial",
    ("amenity", "parking"): "parking",
}

POI_AMENITY = {
    "restaurant": "food", "fast_food": "food", "food_court": "food", "ice_cream": "food",
    "cafe": "cafe", "bar": "bar", "pub": "bar", "biergarten": "bar", "nightclub": "bar",
    "fuel": "fuel", "pharmacy": "pharmacy", "clinic": "medical", "hospital": "medical", "doctors": "medical",
    "bus_station": "bus", "parking": "parking",
}
POI_TOURISM = {"hotel": "lodging", "motel": "lodging", "hostel": "lodging", "guest_house": "lodging",
               "apartment": "lodging", "chalet": "lodging", "resort": "lodging"}
GROCERY = {"supermarket", "convenience", "greengrocer", "bakery", "deli", "butcher"}
PLACE_CLASS = {"city": "town", "town": "town", "village": "village", "hamlet": "hamlet",
               "neighbourhood": "neighbourhood", "suburb": "neighbourhood", "locality": "neighbourhood"}

# Per layer, the first zoom it shows at (the archive starts at MINZOOM).
LAYER_MINZOOM = {"roads": MINZOOM, "water": MINZOOM, "landuse": 12, "places": MINZOOM,
                 "buildings": 14, "pois": 14}


def _tags(o) -> dict:
    return {t.k: t.v for t in o.tags}


def poi_class(tags: dict) -> str | None:
    """The `pois` class for these tags, or None when it is not a place people go."""
    a = tags.get("amenity")
    if a in POI_AMENITY:
        return POI_AMENITY[a]
    t = tags.get("tourism")
    if t in POI_TOURISM:
        return POI_TOURISM[t]
    s = tags.get("shop")
    if s:
        return "grocery" if s in GROCERY else "shop"
    if tags.get("highway") == "bus_stop" or (tags.get("public_transport") == "platform" and tags.get("bus") == "yes"):
        return "bus"
    return None


def keep_poi(cls: str, tags: dict) -> bool:
    """Only named places, plus bus stops and parking (useful without a name)."""
    return bool(tags.get("name")) or cls in ("bus", "parking")


class _Town(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.factory = osmium.geom.GeoJSONFactory()
        self.layers: dict[str, list[tuple[dict, dict]]] = {k: [] for k in LAYER_MINZOOM}
        self.broken = 0

    def _add(self, layer: str, props: dict, gj: str | dict):
        self.layers[layer].append((props, json.loads(gj) if isinstance(gj, str) else gj))

    def node(self, n):
        tags = _tags(n)
        if not tags:
            return
        place = PLACE_CLASS.get(tags.get("place", ""))
        if place and tags.get("name"):
            self._add("places", {"class": place, "name": tags["name"]}, self.factory.create_point(n))
            return
        cls = poi_class(tags)
        if cls and keep_poi(cls, tags):
            props = {"class": cls}
            if tags.get("name"):
                props["name"] = tags["name"]
            self._add("pois", props, self.factory.create_point(n))

    def way(self, w):
        tags = _tags(w)
        hw = tags.get("highway")
        if hw in ROAD_CLASS and tags.get("area") != "yes":
            props = {"class": ROAD_CLASS[hw]}
            if tags.get("name"):
                props["name"] = tags["name"]
            if tags.get("bridge") not in (None, "no"):
                props["bridge"] = True
            if tags.get("tunnel") not in (None, "no"):
                props["tunnel"] = True
            try:
                self._add("roads", props, self.factory.create_linestring(w))
            except Exception:
                self.broken += 1
            return
        ww = tags.get("waterway")
        if ww in ("river", "stream", "canal"):
            props = {"name": tags["name"]} if tags.get("name") else {}
            try:
                self._add("water", props, self.factory.create_linestring(w))
            except Exception:
                self.broken += 1

    def area(self, a):
        tags = _tags(a)
        try:
            if "building" in tags and tags["building"] != "no":
                self._add("buildings", {}, self.factory.create_multipolygon(a))
            elif tags.get("natural") == "water" or tags.get("waterway") == "riverbank":
                props = {"name": tags["name"]} if tags.get("name") else {}
                self._add("water", props, self.factory.create_multipolygon(a))
            else:
                for (k, v), cls in LANDUSE_CLASS.items():
                    if tags.get(k) == v:
                        self._add("landuse", {"class": cls}, self.factory.create_multipolygon(a))
                        break
            # A shop or hotel drawn as an area: a point at its center.
            cls = poi_class(tags)
            if cls and keep_poi(cls, tags) and not ("building" in tags and cls == "parking"):
                g = geo.from_geojson(json.loads(self.factory.create_multipolygon(a)))
                c = g.PointOnSurface()
                props = {"class": cls}
                if tags.get("name"):
                    props["name"] = tags["name"]
                self._add("pois", props, {"type": "Point", "coordinates": [round(c.GetX(), 6), round(c.GetY(), 6)]})
        except Exception:
            self.broken += 1


def build(pbf: Path, work: Path, area: ogr.Geometry, out: Path) -> dict:
    """Write town.pmtiles for `area` (lon/lat polygon). Returns build stats
    plus the manifest fields."""
    b = geo.bbox(area)
    clip = work / "town.osm.pbf"
    filt = work / "town-filtered.osm.pbf"
    run(["osmium", "extract", "-O", "-s", "smart", "-S", "types=multipolygon",
         "-b", ",".join(f"{v:.6f}" for v in b), "-o", clip, pbf])
    run(["osmium", "tags-filter", "-O", "-o", filt, clip,
         "w/highway", "wr/building", "wr/natural=water", "w/waterway", "wr/landuse", "wr/leisure",
         "nwr/amenity", "nwr/shop", "nwr/tourism", "n/place", "n/public_transport"])
    h = _Town()
    h.apply_file(str(filt), locations=True)

    # One GeoPackage with a layer each, then GDAL's vector tiles.
    gpkg = work / "town.gpkg"
    if gpkg.exists():
        gpkg.unlink()
    ds = ogr.GetDriverByName("GPKG").CreateDataSource(str(gpkg))
    counts = Counter()
    for name, items in h.layers.items():
        layer = ds.CreateLayer(name, geo.wgs84(), ogr.wkbUnknown)
        for f in ("class", "name"):
            layer.CreateField(ogr.FieldDefn(f, ogr.OFTString))
        for f in ("bridge", "tunnel"):
            fd = ogr.FieldDefn(f, ogr.OFTInteger)
            fd.SetSubType(ogr.OFSTBoolean)
            layer.CreateField(fd)
        layer.StartTransaction()
        for props, gj in items:
            g = geo.from_geojson(gj)
            if g is None or not g.Intersects(area):
                continue
            feat = ogr.Feature(layer.GetLayerDefn())
            for k, v in props.items():
                feat.SetField(k, int(v) if isinstance(v, bool) else v)
            feat.SetGeometry(g)
            layer.CreateFeature(feat)
            counts[name] += 1
        layer.CommitTransaction()
    ds = None

    mbtiles = work / "town.mbtiles"
    if mbtiles.exists():
        mbtiles.unlink()
    conf = {name: {"target_name": name, "minzoom": z, "maxzoom": MAXZOOM} for name, z in LAYER_MINZOOM.items()}
    gdal.UseExceptions()
    gdal.VectorTranslate(str(mbtiles), str(gpkg), format="MBTILES", options=[
        "-dsco", f"MINZOOM={MINZOOM}", "-dsco", f"MAXZOOM={MAXZOOM}",
        "-dsco", f"CONF={json.dumps(conf)}", "-dsco", "NAME=town",
    ])
    if out.exists():
        out.unlink()
    run(["pmtiles", "convert", mbtiles, out])
    stats = {"counts": dict(counts), "broken": h.broken, "bbox": [round(v, 6) for v in b],
             "manifest": {"minzoom": MINZOOM, "maxzoom": MAXZOOM}}
    log(f"town: {counts['roads']} roads, {counts['buildings']} buildings, {counts['pois']} places to go, "
        f"{counts['places']} place names, {out.stat().st_size // 1024} KB")
    return stats
