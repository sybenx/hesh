"""The shaded land behind the all-mountains map (web/src/map/mountains.ts).

    pip install numpy pillow && python pipeline/relief.py

One picture of the western US, made once from the public Terrain Tiles
(Mapzen; USGS 3DEP, SRTM and others) and kept in web/src/generated/relief.webp.
Prints the box to put in mountains.ts (web mercator, 0 to 1).
"""
import concurrent.futures as cf, io, math, pathlib, urllib.request
import numpy as np
from PIL import Image

W, S, E, N, Z = -115.5, 33.2, -102.3, 47.2, 7
OUT = pathlib.Path(__file__).parent.parent / "web/src/generated/relief.webp"
mx = lambda lon: (lon + 180) / 360
my = lambda lat: (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2

def tile(x, y):
    req = urllib.request.Request(f"https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{Z}/{x}/{y}.png")
    a = np.asarray(Image.open(io.BytesIO(urllib.request.urlopen(req, timeout=30).read())).convert("RGB")).astype(float)
    return a[..., 0] * 256 + a[..., 1] + a[..., 2] / 256 - 32768

k = 2 ** Z
x0, x1, y0, y1 = int(mx(W) * k), int(mx(E) * k), int(my(N) * k), int(my(S) * k)
at = [(x, y) for y in range(y0, y1 + 1) for x in range(x0, x1 + 1)]
with cf.ThreadPoolExecutor(8) as pool:
    t = dict(zip(at, pool.map(lambda p: tile(*p), at)))
h = np.vstack([np.hstack([t[x, y] for x in range(x0, x1 + 1)]) for y in range(y0, y1 + 1)])
res = 40075016 / (256 * k) * math.cos(math.radians((S + N) / 2))
gy, gx = np.gradient(h, res)
gx, gy = gx * 9, gy * 9
L = np.array([-0.55, -0.6, 0.58]); L /= np.linalg.norm(L)
sh = (-gx * L[0] - gy * L[1] + L[2]) / np.sqrt(gx ** 2 + gy ** 2 + 1)
dark = np.clip((L[2] - sh) * 1.15, 0, 1)[..., None]
light = np.clip((sh - L[2]) * 1.6, 0, 1)[..., None]
high = np.clip((h - 1300) / 1700, 0, 1)[..., None]
c = np.array([226, 231, 232]) * (1 - high) + np.array([243, 246, 250]) * high
c = c * (1 - dark) + np.array([96, 122, 164]) * dark
c = c * (1 - light) + 255 * light
Image.fromarray(c.clip(0, 255).astype("uint8")).save(OUT, "WEBP", quality=60)
print(OUT.stat().st_size, [x0 / k, y0 / k, (x1 + 1) / k, (y1 + 1) / k])
