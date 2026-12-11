#!/usr/bin/env python3
"""Town names and limits for "In Frisco" on the way home (contract 0.9.25).

Reads Geofabrik extracts already on disk (the pipeline's cache) and writes the
one file the server names places from. No Overpass, no live API.

  uv run --no-project --with osmium==4.2.0 python pipeline/towns.py \
      server/src/generated/towns.json ~/corduroy-data/pipeline-cache/osm/*-latest.osm.pbf

  limits: [name, rings]   cities and towns with a border (admin_level 8): inside is "In"
  places: [name, lon, lat] every named city, town and village, and hamlets of 100 or more: else the nearest is "Near"
"""
import json
import sys

import osmium

TOLERANCE = 0.0008  # degrees, about 80 m


def simplify(pts, tol):
    """Douglas-Peucker, iterative."""
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        (ax, ay), (bx, by) = pts[a], pts[b]
        dx, dy = bx - ax, by - ay
        n = dx * dx + dy * dy
        worst, at = 0.0, -1
        for i in range(a + 1, b):
            px, py = pts[i]
            t = max(0, min(1, ((px - ax) * dx + (py - ay) * dy) / n)) if n else 0
            d = (px - ax - t * dx) ** 2 + (py - ay - t * dy) ** 2
            if d > worst:
                worst, at = d, i
        if worst > tol * tol:
            keep[at] = True
            stack += [(a, at), (at, b)]
    return [p for p, k in zip(pts, keep) if k]


def ring(nodes):
    pts = [(n.lon, n.lat) for n in nodes]
    # A closed ring has no length end to end: split it at its far side.
    far = max(range(len(pts)), key=lambda i: (pts[i][0] - pts[0][0]) ** 2 + (pts[i][1] - pts[0][1]) ** 2)
    out = simplify(pts[:far + 1], TOLERANCE)[:-1] + simplify(pts[far:], TOLERANCE)
    return [[round(x, 4), round(y, 4)] for x, y in out] if len(out) >= 4 else None


class Limits(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.found = {}

    def area(self, a):
        name = a.tags.get("name")
        # A city that is its own county (Denver, Broomfield) has only the county's level.
        city = a.tags.get("admin_level") == "8" or (
            a.tags.get("admin_level") == "6" and "city" in (a.tags.get("border_type", "") + a.tags.get("official_name", "")).lower())
        if a.tags.get("boundary") != "administrative" or not city or not name:
            return
        # Even-odd: holes are rings like any other.
        rings = []
        for outer in a.outer_rings():
            rings += [ring(outer), *(ring(i) for i in a.inner_rings(outer))]
        rings = [r for r in rings if r]
        if rings:
            self.found[(a.from_way(), a.orig_id())] = [name, rings]


def main(out, pbfs):
    limits, places = {}, {}
    for pbf in pbfs:
        h = Limits()
        h.apply_file(pbf, locations=True, filters=[osmium.filter.KeyFilter("boundary")])
        limits.update(h.found)
        for n in osmium.FileProcessor(pbf, osmium.osm.NODE).with_filter(osmium.filter.KeyFilter("place")):
            # Hamlets only with people in them: the mountains are full of ghost towns.
            kind, people = n.tags.get("place"), n.tags.get("population", "")
            lived_in = kind == "hamlet" and people.isdigit() and int(people) >= 100
            if (kind in ("city", "town", "village") or lived_in) and n.tags.get("name"):
                places[n.id] = [n.tags["name"], round(n.lon, 4), round(n.lat, 4)]
    data = {"source": "OpenStreetMap contributors (ODbL), Geofabrik extracts",
            "limits": sorted(limits.values()), "places": sorted(places.values())}
    with open(out, "w") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
        f.write("\n")
    print(f"{len(limits)} towns with limits, {len(places)} places")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2:])
