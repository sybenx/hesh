// How smoothly the map draws, per view (contract 0.9.14). While the map is
// busy (moving, zooming, playing back, following, a dot gliding) every frame
// is timed and counted against what is on screen: look, 3D, live or replay,
// the open panel, zoom. Every few minutes, and when the page is put away, a
// signed-in rider's totals go to the server, which keeps them as a file on
// its disk. Nothing shows anywhere.
import type { Map as MLMap } from 'maplibre-gl';
import { getToken } from './auth';
import { appInfo } from './nativeApp';
import { state } from './store';

/** Upper edges of the frame-time buckets, ms; the last bucket is everything longer. */
const EDGES = [20, 34, 50, 100, 250];
const SEND_EVERY_MS = 5 * 60_000;
/** The map counts as busy this long after it last drew. */
const BUSY_AFTER_MS = 500;
/** A gap this long is the page being away, not a slow frame. */
const AWAY_MS = 2_000;
const MAX_VIEWS = 200;

interface View { frames: number; drawingMs: number; buckets: number[]; worst: number; longTasks: number }

let views = new Map<string, View>();
let since = Date.now();

function viewKey(map: MLMap): string {
  const d3 = !state.want3d ? 'off' : map.getTerrain() ? 'tilted' : 'flat';
  const mode = state.tv ? 'tv' : state.viewTime === null ? 'live' : state.playing ? 'playing' : 'replay';
  const panel = state.viewer ? 'viewer' : state.panel ?? 'none';
  const riders = [...state.lastSeen.values()].filter((l) => l.state === 'riding' && !l.stale).length;
  return `look=${state.lookShown} 3d=${d3} mode=${mode} follow=${state.following ? 'on' : 'off'} panel=${panel} z=${Math.floor(map.getZoom())} riding=${Math.min(riders, 5)}`;
}

function viewFor(key: string): View | null {
  let v = views.get(key);
  if (!v) {
    if (views.size >= MAX_VIEWS) return null;
    v = { frames: 0, drawingMs: 0, buckets: EDGES.map(() => 0).concat(0), worst: 0, longTasks: 0 };
    views.set(key, v);
  }
  return v;
}

function gpuName(map: MLMap): string | null {
  try {
    const gl = (map.getCanvas().getContext('webgl2') ?? map.getCanvas().getContext('webgl')) as WebGLRenderingContext | null;
    const ext = gl?.getExtension('WEBGL_debug_renderer_info');
    return ext ? String(gl!.getParameter(ext.UNMASKED_RENDERER_WEBGL)).slice(0, 200) : null;
  } catch { return null; }
}

function appName(): string {
  const build = document.querySelector<HTMLScriptElement>('script[src*="assets/index-"]')?.src.match(/index-([^.]+)\.js/)?.[1] ?? 'dev';
  const a = appInfo();
  const os = a?.platform === 'ios' ? 'iOS' : 'Android';
  return (a?.version_name ? `web ${build} / ${os} ${a.version_name} (${a.version_code ?? '?'})` : `web ${build}`).slice(0, 120);
}

function send(map: MLMap) {
  const token = getToken();
  const now = Date.now();
  const list = [...views].filter(([, v]) => v.frames > 0 || v.longTasks > 0);
  const from = since;
  views = new Map();
  since = now;
  if (!token || list.length === 0) return;
  const body = {
    since: from,
    until: now,
    app: appName(),
    ua: navigator.userAgent.slice(0, 400),
    gpu: gpuName(map),
    screen: { w: window.innerWidth, h: window.innerHeight, dpr: Math.round(window.devicePixelRatio * 100) / 100 },
    views: list.map(([view, v]) => ({
      view: view.slice(0, 200),
      frames: v.frames,
      drawing_s: Math.round(v.drawingMs) / 1000,
      buckets: v.buckets,
      worst_ms: Math.round(v.worst),
      long_tasks: v.longTasks,
    })),
  };
  void fetch('/api/device/frames', {
    method: 'POST',
    keepalive: true,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  }).catch(() => { /* next report starts fresh: these numbers are not worth keeping */ });
}

export function watchFrames(map: MLMap) {
  let busyUntil = 0;
  let raf = 0;
  let last = 0;
  const tick = (ts: number) => {
    raf = 0;
    if (last) {
      const dt = ts - last;
      if (dt > 0 && dt < AWAY_MS) {
        const v = viewFor(viewKey(map));
        if (v) {
          v.frames++;
          v.drawingMs += dt;
          let i = 0;
          while (i < EDGES.length && dt > EDGES[i]!) i++;
          v.buckets[i]!++;
          if (dt > v.worst) v.worst = dt;
        }
      }
    }
    if (document.hidden || (performance.now() > busyUntil && !map.isMoving())) { last = 0; return; }
    last = ts;
    raf = requestAnimationFrame(tick);
  };
  map.on('render', () => {
    busyUntil = performance.now() + BUSY_AFTER_MS;
    if (!raf && !document.hidden) raf = requestAnimationFrame(tick);
  });

  try {
    new PerformanceObserver((list) => {
      const n = list.getEntries().length;
      const v = viewFor(viewKey(map));
      if (v) v.longTasks += n;
    }).observe({ type: 'longtask', buffered: false });
  } catch { /* no long-task timing in this browser */ }

  setInterval(() => { if (!document.hidden) send(map); }, SEND_EVERY_MS);
  document.addEventListener('visibilitychange', () => { if (document.hidden) send(map); });
  (window as unknown as { corduroyFrames: unknown }).corduroyFrames = { views: () => views, send: () => send(map) };
}
