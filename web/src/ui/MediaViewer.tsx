// Full-screen photo and video viewer with save buttons. Uses only the URLs
// the server returned (plus download=1 for saving).
import { useEffect, useRef, useState } from 'preact/hooks';
import { downloadUrl, type Media } from '../api';
import { focusOn } from '../map/map';
import { isLive, update } from '../store';
import { Avatar, useStore } from './common';
import { fmt } from './format';
import { IconChat, IconChevron, IconClose, IconDownload, IconPin } from './icons';
import { segmentAt } from '../derive';
import { dayName } from '../time';

function Photo({ m }: { m: Media }) {
  // Show the preview at once, then the original over it when it loads.
  const [full, setFull] = useState(false);
  useEffect(() => setFull(false), [m.id]);
  return (
    <div class="viewer-media">
      <img src={m.preview_url ?? undefined} alt="" class="viewer-img" />
      {m.original_url && (
        <img src={m.original_url} alt="" class={`viewer-img over${full ? ' shown' : ''}`} onLoad={() => setFull(true)} onError={() => setFull(false)} />
      )}
    </div>
  );
}

function Video({ m }: { m: Media }) {
  if (!m.original_url) {
    return (
      <div class="viewer-media">
        <img src={m.preview_url ?? undefined} alt="" class="viewer-img" />
        <p class="viewer-note">This video is still on its way.</p>
      </div>
    );
  }
  return (
    <div class="viewer-media">
      {/* preload=metadata + playsinline: plays on iPhone, which fetches it in ranges. */}
      <video key={m.id} class="viewer-video" src={m.original_url} poster={m.preview_url ?? undefined} controls playsInline preload="metadata" />
    </div>
  );
}

export function MediaViewer() {
  const s = useStore();
  const m = s.viewer ? s.media.get(s.viewer) : undefined;
  const items = [...s.media.values()].filter((x) => x.preview_url).sort((a, b) => a.taken_at - b.taken_at);
  const i = m ? items.findIndex((x) => x.id === m.id) : -1;
  const go = (d: number) => { const n = items[i + d]; if (n) update({ viewer: n.id }); };
  const touch = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (!m) return;
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape') update({ viewer: null });
      else if (e.key === 'ArrowLeft') go(-1);
      else if (e.key === 'ArrowRight') go(1);
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  });

  if (!m) return null;
  const r = s.riders.get(m.rider_id);
  // The run or lift they were on when they took it.
  const place = segmentAt(m.rider_id, m.taken_at, 30_000)?.name ?? null;
  const dayWord = s.date ? dayName(s.date, s.today, 'long').toLowerCase() : '';
  const showOnMap = () => {
    update({ viewer: null, ...(isLive() && s.date === s.today ? {} : { viewTime: m.taken_at }) });
    if (m.lon != null && m.lat != null) focusOn(m.lon, m.lat, 15.5);
  };
  return (
    <div class="viewer" role="dialog" aria-label={m.kind === 'video' ? 'Video' : 'Photo'}
      onPointerDown={(e) => { touch.current = { x: e.clientX, y: e.clientY }; }}
      onPointerUp={(e) => {
        const t = touch.current; touch.current = null;
        if (!t || m.kind === 'video') return;
        const dx = e.clientX - t.x, dy = e.clientY - t.y;
        if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) go(dx < 0 ? 1 : -1);
        else if (dy > 120 && Math.abs(dy) > Math.abs(dx)) update({ viewer: null });
      }}>
      <header class="viewer-head">
        {r && <Avatar r={r} size={34} />}
        <div class="viewer-who">
          <b>{r?.name ?? 'Someone'}</b>
          <small>{fmt.clock(m.taken_at)}{place ? ` · ${place}` : ''}</small>
        </div>
        <button class="icon-btn dark" aria-label="Close" onClick={() => update({ viewer: null })}><IconClose size={20} /></button>
      </header>
      {m.kind === 'video' ? <Video m={m} /> : <Photo m={m} />}
      {i > 0 && <button class="viewer-nav prev" aria-label="Previous" onClick={() => go(-1)}><IconChevron size={26} dir="left" /></button>}
      {i < items.length - 1 && <button class="viewer-nav next" aria-label="Next" onClick={() => go(1)}><IconChevron size={26} dir="right" /></button>}
      <footer class="viewer-foot">
        {items.length > 1 && <p class="viewer-count">{i + 1} of {items.length}{dayWord === 'today' ? ' today' : ''}</p>}
        <div class="viewer-btns">
          {m.original_url && (
            <a class="vbtn" href={downloadUrl(m.original_url)} download={m.file_name ?? true}><IconDownload size={18} /> Save</a>
          )}
          {m.lat != null && <button class="vbtn" onClick={showOnMap}><IconPin size={18} /> On the map</button>}
          <button class="vbtn" onClick={() => update({ viewer: null, panel: 'chat' })}><IconChat size={18} /> Reply</button>
        </div>
      </footer>
    </div>
  );
}
