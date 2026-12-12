"""Main roads and town names for the drive to and from the mountain.

The web map shows them when you tap someone out on the highway. Plain GeoJSON,
fetched only then: no tiles, nothing from outside.

  uv run --no-project --python 3.12 --with osmium==4.2.0 python pipeline/roads.py \
    web/src/generated/roads.json ~/corduroy-data/pipeline-cache/osm/*-latest.osm.pbf
"""
import json
import math
import sys

import osmium

CLASSES = {"motorway": "motorway", "trunk": "trunk", "primary": "primary"}
PLACES = {"city", "town", "village"}
# How far a drawn line may stray from the road (degrees, about 25 m).
TOL = 0.00025


def simplify(pts, tol):
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        (ax, ay), (bx, by) = pts[a], pts[b]
        dx, dy = bx - ax, by - ay
        n = dx * dx + dy * dy
        best, at = tol, None
        for i in range(a + 1, b):
            px, py = pts[i]
            t = max(0, min(1, ((px - ax) * dx + (py - ay) * dy) / n)) if n else 0
            d = math.hypot(px - ax - t * dx, py - ay - t * dy)
            if d > best:
                best, at = d, i
        if at is not None:
            keep[at] = True
            stack += [(a, at), (at, b)]
    return [p for p, k in zip(pts, keep) if k]


def join(ways):
    """Ways that meet end to end, as long lines: far fewer points to send."""
    starts = {}
    for i, w in enumerate(ways):
        starts.setdefault(w[0], []).append(i)
    ends = {w[-1] for w in ways}
    used = [False] * len(ways)
    out = []
    order = sorted(range(len(ways)), key=lambda i: ways[i][0] in ends)
    for i in order:
        if used[i]:
            continue
        used[i] = True
        line = list(ways[i])
        while True:
            nxt = next((j for j in starts.get(line[-1], []) if not used[j]), None)
            if nxt is None:
                break
            used[nxt] = True
            line += ways[nxt][1:]
        out.append(line)
    return out


def main(out, pbfs):
    ways, places = {}, {}
    for pbf in pbfs:
        fp = osmium.FileProcessor(pbf).with_locations().with_filter(osmium.filter.KeyFilter("highway", "place"))
        for o in fp:
            if o.is_way() and o.tags.get("highway") in CLASSES:
                pts = [(n.location.lon, n.location.lat) for n in o.nodes if n.location.valid()]
                if len(pts) > 1:
                    ref = (o.tags.get("ref") or "").split(";")[0].strip()
                    ways[o.id] = (CLASSES[o.tags["highway"]], ref, pts)
            elif o.is_node() and o.tags.get("place") in PLACES and o.tags.get("name"):
                try:
                    pop = int(o.tags.get("population", "0").replace(",", ""))
                except ValueError:
                    pop = 0
                places[o.id] = (o.tags["name"], o.tags["place"], pop, o.location.lon, o.location.lat)
    groups = {}
    for cls, ref, pts in ways.values():
        groups.setdefault((cls, ref), []).append(pts)
    feats = []
    for (cls, ref), g in sorted(groups.items()):
        lines = [[[round(x, 5), round(y, 5)] for x, y in simplify(l, TOL)] for l in join(g)]
        feats.append({"type": "Feature", "properties": {"class": cls, **({"ref": ref} if ref else {})},
                      "geometry": {"type": "MultiLineString", "coordinates": lines}})
    for name, kind, pop, x, y in sorted(places.values(), key=lambda p: -p[2]):
        feats.append({"type": "Feature", "properties": {"name": name, "class": kind, "pop": pop},
                      "geometry": {"type": "Point", "coordinates": [round(x, 4), round(y, 4)]}})
    with open(out, "w") as f:
        json.dump({"type": "FeatureCollection", "features": feats}, f, separators=(",", ":"), ensure_ascii=False)
    print(len(feats), "features")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2:])
