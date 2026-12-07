// Share the map: one watch link anyone can share, rider or watcher. It
// opens the live map in any browser with nothing to join. Riders also get the
// line about the group code for people skiing with them.
import { useMemo } from 'preact/hooks';
import { encode } from 'uqr';
import { update } from '../store';
import { useEscape, useStore } from './common';
import { copyText, IcClose, IcShare, shareText, watchLink } from './entryParts';
import { inApp } from './entryBridge';
import { groupCode } from './You';
import './entry.css';

/** The link as a QR code, drawn as one SVG path. */
export function Qr({ text }: { text: string }) {
  const { d, n } = useMemo(() => {
    const q = encode(text, { ecc: 'M', border: 0 });
    let path = '';
    q.data.forEach((row, y) => row.forEach((on, x) => { if (on) path += `M${x} ${y}h1v1h-1z`; }));
    return { d: path, n: q.size };
  }, [text]);
  return (
    <svg class="en-qr" viewBox={`0 0 ${n} ${n}`} role="img" aria-label="QR code for the link" shape-rendering="crispEdges">
      <path d={d} fill="currentColor" />
    </svg>
  );
}

/** The phone's own share sheet is there (or the app's); else the link is copied. */
const canShare = () => inApp() || typeof (navigator as Navigator & { share?: unknown }).share === 'function';

export function Invite() {
  const s = useStore();
  const open = s.panel === 'invite';
  const back = () => update({ panel: null });
  useEscape(back, open);
  if (!open) return null;
  const link = watchLink();
  const shown = link.replace(/^https?:\/\//, '').replace(/\/$/, '');
  const code = s.me ? groupCode() : null;
  return (
    <>
      <div class="en-scrim" onClick={back} />
      <section class="en-sheet tall" role="dialog" aria-label="Share the map">
        <header class="en-sheet-head">
          <h2>Share the map</h2>
          <button type="button" class="en-icon-btn" aria-label="Close" onClick={back}><IcClose /></button>
        </header>
        <div class="en-sheet-body">
          <p class="en-text">Anyone with the link can watch everyone live. It opens in any browser.</p>
          <div class="en-qr-card"><Qr text={link} /></div>
          <div class="en-link-box"><span>{shown}</span></div>
          {canShare() ? (
            <button type="button" class="en-mid primary" onClick={() => void shareText({ text: 'Watch us on the mountain, live.', url: link })}>
              <IcShare />Share link
            </button>
          ) : (
            <button type="button" class="en-mid primary" onClick={() => void copyText(link, 'Link copied')}>Copy link</button>
          )}
          {s.me && (
            <p class="en-foot small">
              {code
                ? <>Skiing with you? Give them the group code, <b class="en-code-inline">{code}</b>, and they show up on the map.</>
                : <>Skiing with you? Give them the group code and they show up on the map.</>}
            </p>
          )}
        </div>
      </section>
    </>
  );
}
