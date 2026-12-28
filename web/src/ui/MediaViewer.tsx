// Full-screen photo and video viewer with save buttons. Uses only the URLs
// the server returned (plus download=1 for saving).
//
// Touch: the photo follows the finger. Drag sideways for the next one, drag
// down to close (the map shows through as it goes), pinch or double-tap to
// zoom and drag to look around. Desktop keeps arrows beside the photo, plus
// the arrow keys and Esc.
import { useEffect, useRef, useState } from 'preact/hooks';
import { downloadUrl, type Media } from '../api';
import { topUpSoon } from '../live';
import { focusOn } from '../map/map';
import { isLive, serverNow, update } from '../store';
import { Avatar, useStore } from './common';
import { fmt, shownMedia } from './format';
import { IconChat, IconChevron, IconClose, IconDownload, IconPin } from './icons';
import { segmentAt } from '../derive';
import { dayName, localDate } from '../time';

type Zoom = { s: number; x: number; y: number };
const NO_ZOOM: Zoom = { s: 1, x: 0, y: 0 };
const MAX_ZOOM = 5;
const GAP = 16; // px between photos while sliding
const SLIDE_MS = 220;

function Photo({ m, zoom }: { m: Media; zoom: Zoom }) {
  // Show the preview at once, then the original over it when it loads.
  const [full, setFull] = useState(false);
  useEffect(() => setFull(false), [m.id]);
  return (
    <div class="viewer-zoom" style={{ transform: `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.s})` }}>
      <img src={m.preview_url ?? undefined} alt="" class="viewer-img" draggable={false} />
      {m.original_url && (
        <img src={m.original_url} alt="" class={`viewer-img over${full ? ' shown' : ''}`} draggable={false}
          onLoad={() => setFull(true)} onError={() => setFull(false)} />
      )}
    </div>
  );
}

function Video({ m }: { m: Media }) {
  if (!m.original_url) {
    return (
      <>
        <img src={m.preview_url ?? undefined} alt="" class="viewer-img" draggable={false} />
        <p class="viewer-note">This video is still on its way.</p>
      </>
    );
  }
  // preload=metadata + playsinline: plays on iPhone, which fetches it in ranges.
  return <video key={m.id} class="viewer-video" src={m.original_url} poster={m.preview_url ?? undefined} controls playsInline preload="metadata" />;
}

/** The photo's size on screen at zoom 1 (fitted inside the frame). */
function fitted(frame: HTMLElement, m: Media) {
  const W = frame.clientWidth, H = frame.clientHeight;
  const img = frame.querySelector<HTMLImageElement>('.viewer-img');
  const w = img?.naturalWidth || m.width || W, h = img?.naturalHeight || m.height || H;
  const f = Math.min(W / w, H / h);
  return { W, H, w: w * f, h: h * f };
}

function clampZoom(z: Zoom, frame: HTMLElement | null, m: Media): Zoom {
  if (!frame || z.s <= 1) return z.s < 1 ? { ...z, s: Math.max(z.s, 0.6) } : z;
  const { W, H, w, h } = fitted(frame, m);
  const mx = Math.max(0, (w * z.s - W) / 2), my = Math.max(0, (h * z.s - H) / 2);
  return { s: z.s, x: Math.min(mx, Math.max(-mx, z.x)), y: Math.min(my, Math.max(-my, z.y)) };
}

/** Opened from a rider's card: their whole trip's photos, not the shown day's. */
let fromList: Media[] | null = null;

/** Open the viewer on `id`, stepping through `list` (a trip's, one rider's or everyone's: RiderPhotos.tsx, Photos.tsx). */
export function openMediaList(list: Media[], id: string) {
  fromList = list;
  update({ viewer: id });
}

export function MediaViewer() {
  const s = useStore();
  if (!s.viewer) fromList = null;
  const list = fromList;
  const items = list ?? shownMedia();
  const m = s.viewer ? (list ? list.find((x) => x.id === s.viewer) ?? s.media.get(s.viewer) : s.media.get(s.viewer)) : undefined;
  const i = m ? items.findIndex((x) => x.id === m.id) : -1;
  const prev = i > 0 ? items[i - 1] : undefined;
  const next = i >= 0 && i < items.length - 1 ? items[i + 1] : undefined;

  const [dx, setDx] = useState(0); // sideways drag, px
  const [dy, setDy] = useState(0); // drag down to close, px
  const [anim, setAnim] = useState(false); // animate to the next resting place
  const [zoom, setZoomState] = useState<Zoom>(NO_ZOOM);
  const zoomRef = useRef<Zoom>(NO_ZOOM);
  const setZoom = (z: Zoom) => { zoomRef.current = z; setZoomState(z); };
  const stage = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const busy = useRef(false); // a slide or close is finishing
  const g = useRef({
    pts: new Map<number, { x: number; y: number }>(),
    start: { x: 0, y: 0, t: 0 },
    last: { x: 0, y: 0, t: 0 },
    axis: null as null | 'x' | 'y' | 'pan' | 'none',
    pinch: null as null | { d: number; mid: { x: number; y: number }; z: Zoom },
    panFrom: NO_ZOOM,
    tap: { t: 0, x: 0, y: 0 },
  });

  // A new photo starts unzoomed and centred.
  useEffect(() => { setZoom(NO_ZOOM); setDx(0); setDy(0); }, [m?.id]);

  const width = () => (stage.current?.clientWidth ?? window.innerWidth) + GAP;

  const slide = (dir: 1 | -1) => {
    const n = dir === 1 ? next : prev;
    if (!n || busy.current) { setAnim(true); setDx(0); return; }
    busy.current = true;
    setAnim(true);
    setDx(-dir * width());
    window.setTimeout(() => {
      busy.current = false;
      // Same render: the next photo lands at rest exactly where the slide left it.
      setAnim(false);
      setDx(0);
      update({ viewer: n.id });
    }, SLIDE_MS);
  };

  const close = () => {
    if (busy.current) return;
    busy.current = true;
    setAnim(true);
    setDy((stage.current?.clientHeight ?? window.innerHeight) * 0.6);
    window.setTimeout(() => { busy.current = false; setAnim(false); update({ viewer: null }); }, 180);
  };

  useEffect(() => {
    if (!m) return;
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape') update({ viewer: null });
      else if (e.key === 'ArrowLeft') slide(-1);
      else if (e.key === 'ArrowRight') slide(1);
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  });

  if (!m) return null;
  const isPhoto = m.kind !== 'video';

  // Where a point on screen sits relative to the middle of the frame.
  const local = (p: { x: number; y: number }) => {
    const r = frame.current!.getBoundingClientRect();
    return { x: p.x - (r.left + r.width / 2), y: p.y - (r.top + r.height / 2) };
  };
  // Zoom to scale s keeping the screen point `at` (frame-relative) still.
  const zoomAt = (from: Zoom, s: number, at: { x: number; y: number }, to = at): Zoom => {
    const px = (at.x - from.x) / from.s, py = (at.y - from.y) / from.s;
    return { s, x: to.x - s * px, y: to.y - s * py };
  };

  const onDown = (e: PointerEvent) => {
    if (busy.current || (e.target as HTMLElement).closest('.viewer-nav')) return;
    const v = e.target as HTMLElement;
    // Leave the video's own play bar alone.
    if (v.tagName === 'VIDEO' && e.clientY > v.getBoundingClientRect().bottom - 64) return;
    const st = g.current;
    st.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (st.pts.size === 2 && isPhoto) {
      const [a, b] = [...st.pts.values()];
      st.pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, mid: local({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }), z: zoomRef.current };
      st.axis = 'pan';
      setAnim(false); setDx(0); setDy(0);
      stage.current?.setPointerCapture(e.pointerId);
      return;
    }
    if (st.pts.size > 1) return;
    st.start = st.last = { x: e.clientX, y: e.clientY, t: e.timeStamp };
    st.axis = null;
    st.panFrom = zoomRef.current;
  };

  const onMove = (e: PointerEvent) => {
    const st = g.current;
    if (!st.pts.has(e.pointerId)) return;
    st.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (st.pinch) {
      const [a, b] = [...st.pts.values()];
      if (!b) return;
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const sc = Math.min(MAX_ZOOM, Math.max(0.6, st.pinch.z.s * (d / st.pinch.d)));
      const mid = local({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
      setZoom(clampZoom(zoomAt(st.pinch.z, sc, st.pinch.mid, mid), frame.current, m));
      return;
    }
    const ddx = e.clientX - st.start.x, ddy = e.clientY - st.start.y;
    st.last = { x: e.clientX, y: e.clientY, t: e.timeStamp };
    if (st.axis === null) {
      if (Math.hypot(ddx, ddy) < 8) return;
      st.axis = zoomRef.current.s > 1.01 ? 'pan' : Math.abs(ddx) > Math.abs(ddy) ? 'x' : ddy > 0 ? 'y' : 'none';
      if (st.axis !== 'none') { stage.current?.setPointerCapture(e.pointerId); setAnim(false); }
    }
    if (st.axis === 'pan') {
      setZoom(clampZoom({ ...st.panFrom, x: st.panFrom.x + ddx, y: st.panFrom.y + ddy }, frame.current, m));
    } else if (st.axis === 'x') {
      // Past the first or last photo it gives a little, then stops.
      const edge = (ddx > 0 && !prev) || (ddx < 0 && !next);
      setDx(edge ? ddx * 0.25 : ddx);
    } else if (st.axis === 'y') {
      setDy(Math.max(0, ddy));
    }
  };

  const onUp = (e: PointerEvent) => {
    const st = g.current;
    if (!st.pts.delete(e.pointerId)) return;
    if (st.pinch) {
      if (st.pts.size >= 1) {
        // One finger still down: carry on as a pan from here.
        const [p] = [...st.pts.values()];
        st.pinch = null;
        st.start = { x: p.x, y: p.y, t: e.timeStamp };
        st.panFrom = zoomRef.current;
        st.axis = 'pan';
      } else {
        st.pinch = null;
        st.axis = null;
      }
      if (zoomRef.current.s < 1.05) { setAnim(true); setZoom(NO_ZOOM); }
      return;
    }
    if (st.pts.size > 0) return;
    const ddx = e.clientX - st.start.x, ddy = e.clientY - st.start.y;
    const dt = Math.max(1, e.timeStamp - st.start.t);
    const axis = st.axis;
    st.axis = null;
    if (axis === 'x') {
      const fast = Math.abs(ddx) > 30 && Math.abs(ddx) / dt > 0.45;
      if (Math.abs(ddx) > width() * 0.35 || fast) slide(ddx < 0 ? 1 : -1);
      else { setAnim(true); setDx(0); }
    } else if (axis === 'y') {
      if (ddy > 110 || (ddy > 30 && ddy / dt > 0.5)) close();
      else { setAnim(true); setDy(0); }
    } else if (axis === null && isPhoto) {
      // A tap. Two quick taps on a photo zoom in there, or back out.
      const now = e.timeStamp, t = st.tap;
      if (now - t.t < 320 && Math.hypot(e.clientX - t.x, e.clientY - t.y) < 40) {
        st.tap = { t: 0, x: 0, y: 0 };
        setAnim(true);
        if (zoomRef.current.s > 1.01) setZoom(NO_ZOOM);
        else {
          const at = local({ x: e.clientX, y: e.clientY });
          setZoom(clampZoom(zoomAt(NO_ZOOM, 2.5, at), frame.current, m));
        }
      } else st.tap = { t: now, x: e.clientX, y: e.clientY };
    }
  };

  const onCancel = (e: PointerEvent) => {
    const st = g.current;
    st.pts.delete(e.pointerId);
    if (st.pts.size === 0) { st.pinch = null; st.axis = null; setAnim(true); setDx(0); setDy(0); }
  };

  const r = s.riders.get(m.rider_id);
  // The run or lift they were on when they took it.
  const place = segmentAt(m.rider_id, m.taken_at, 30_000)?.name ?? null;
  // Its own trip's clock: from Photos it can be any trip's, with none on the map.
  const trip = s.trips.find((t) => t.id === m.trip_id) ?? s.trip;
  const tz = trip?.resort.timezone;
  const itsDate = tz ? localDate(m.taken_at, tz) : s.date;
  const otherDay = !!itsDate && (itsDate !== s.date || trip?.id !== s.trip?.id);
  const dayWord = list ? '' : s.date ? dayName(s.date, s.today, 'long').toLowerCase() : '';
  const showOnMap = () => {
    // Like a bookmark tapped: the map is on the photo now, not on whoever it followed, showed or played,
    // or their next position takes it away again.
    update({
      viewer: null, selected: null, trail: null, following: false, playing: false, highlights: null,
      ...(s.panel === 'photos' ? { panel: null } : {}),
      ...(isLive() && s.date === s.today ? {} : { viewTime: m.taken_at }),
    });
    // Opened from a list with the map not told of it yet (just added, or the phone was asleep): its pin comes now.
    if (!s.media.has(m.id)) topUpSoon(0);
    // Once an open card has closed, so the photo lands in the middle of what's clear.
    if (m.lon != null && m.lat != null) requestAnimationFrame(() => requestAnimationFrame(() => focusOn(m.lon!, m.lat!, 15.5)));
  };

  // Dragging down shrinks the photo and lets the map show through.
  const H = stage.current?.clientHeight ?? window.innerHeight;
  const down = Math.min(1, dy / (H * 0.6));
  const fade = 1 - down;
  const chrome = dy > 0 ? 0 : 1; // name and buttons step aside as soon as it's dragged down
  const slot = (it: Media, k: -1 | 0 | 1) => {
    const x = `calc(${k} * (100% + ${GAP}px) + ${dx}px)`;
    const t = k === 0 && dy > 0 ? `translate(${x}, ${dy}px) scale(${1 - down * 0.35})` : `translateX(${x})`;
    return (
      <div key={it.id} class="viewer-slot" style={{ transform: t }}>
        <div class="viewer-frame" ref={k === 0 ? frame : undefined}>
          {k !== 0 ? <img src={it.preview_url ?? undefined} alt="" class="viewer-img" draggable={false} />
            : isPhoto ? <Photo m={it} zoom={zoom} /> : <Video m={it} />}
        </div>
      </div>
    );
  };

  return (
    <div class={`viewer${anim ? ' anim' : ''}`} role="dialog" aria-label={isPhoto ? 'Photo' : 'Video'}
      style={{ backgroundColor: `rgba(13, 15, 19, ${fade})` }}>
      <header class="viewer-head" style={{ opacity: chrome }}>
        {r && <Avatar r={r} size={34} />}
        <div class="viewer-who">
          <b>{r?.name ?? 'Someone'}</b>
          <small>{otherDay && itsDate ? `${dayName(itsDate, s.today ?? localDate(serverNow(), tz ?? 'UTC'))}, ` : ''}{fmt.clock(m.taken_at)}{!otherDay && place ? ` · ${place}` : ''}</small>
        </div>
        <button class="icon-btn dark" aria-label="Close" onClick={() => update({ viewer: null })}><IconClose size={20} /></button>
      </header>
      <div class={`viewer-stage${zoom.s > 1.01 ? ' zoomed' : ''}`} ref={stage}
        onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onCancel}
        onDblClick={(e) => e.preventDefault()}>
        {prev && slot(prev, -1)}
        {slot(m, 0)}
        {next && slot(next, 1)}
        {prev && <button class="viewer-nav prev" aria-label="Previous" style={{ opacity: chrome }} onClick={() => slide(-1)}><IconChevron size={26} dir="left" /></button>}
        {next && <button class="viewer-nav next" aria-label="Next" style={{ opacity: chrome }} onClick={() => slide(1)}><IconChevron size={26} dir="right" /></button>}
      </div>
      <footer class="viewer-foot" style={{ opacity: chrome }}>
        {items.length > 1 && <p class="viewer-count">{i + 1} of {items.length}{dayWord === 'today' ? ' today' : ''}</p>}
        <div class="viewer-btns">
          {m.original_url && (
            <a class="vbtn" href={downloadUrl(m.original_url)} download={m.file_name ?? true}><IconDownload size={18} /> Save</a>
          )}
          {m.lat != null && !otherDay && <button class="vbtn" onClick={showOnMap}><IconPin size={18} /> On the map</button>}
          <button class="vbtn" onClick={() => update({ viewer: null, panel: 'chat' })}><IconChat size={18} /> Reply</button>
        </div>
      </footer>
    </div>
  );
}
