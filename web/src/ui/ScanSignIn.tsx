// Scan to sign in (contract 0.9.4). A laptop or TV shows a QR code; a phone
// already in the group scans it and taps Sign in, and the big screen is in.
//   ScanSheet: the big screen's side, panel 'scan' (from the watcher's More menu).
//   LinkPage:  the phone's side, the page at /link/<code>.
import { useEffect, useState } from 'preact/hooks';
import { api, HttpError, type JoinResponse, type Me } from '../api';
import { getToken, setToken } from '../auth';
import { update } from '../store';
import { Avatar, useEscape, useStore } from './common';
import { inApp } from './entryBridge';
import { AppIcon, IcClose } from './entryParts';
import { Qr } from './Invite';
import './entry.css';

/** Open the map for [join]'s group, signed in. */
function signedIn(join: JoinResponse) {
  const shown = new URLSearchParams(location.search).get('group');
  setToken(join.token);
  // A link to another group's map: go to this rider's own.
  if (shown && shown !== join.group.id) location.replace('/?group=' + encodeURIComponent(join.group.id));
}

export function ScanSheet() {
  const s = useStore();
  const open = s.panel === 'scan';
  const close = () => update({ panel: null });
  useEscape(close, open);
  const [link, setLink] = useState<{ code: string; secret: string; expires_at: number } | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!open) { setLink(null); return; }
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let current: { code: string; secret: string; expires_at: number } | null = null;
    const fresh = async () => {
      try {
        current = await api.startLink();
        if (stop) return;
        setLink(current); setFailed(false);
      } catch {
        if (!stop) setFailed(true);
      }
    };
    const tick = async () => {
      if (stop) return;
      // A code runs out after a few minutes: show a new one a little before.
      if (!current || Date.now() > current.expires_at - 15_000) await fresh();
      else {
        try {
          const r = await api.checkLink(current.code, current.secret);
          if (r.state === 'done' && r.join) { stop = true; signedIn(r.join); update({ panel: null }); return; }
        } catch (err) {
          if (err instanceof HttpError && err.status === 404) current = null;
        }
      }
      if (!stop) timer = setTimeout(tick, 2000);
    };
    void tick();
    return () => { stop = true; clearTimeout(timer); };
  }, [open]);

  if (!open || s.me) return null;
  const url = link ? `${location.origin}/link/${link.code}` : null;
  return (
    <>
      <div class="en-scrim" onClick={close} />
      <section class="en-sheet tall" role="dialog" aria-label="Sign in with your phone">
        <header class="en-sheet-head">
          <h2>Sign in with your phone</h2>
          <button type="button" class="en-icon-btn" aria-label="Close" onClick={close}><IcClose /></button>
        </header>
        <div class="en-sheet-body">
          <p class="en-text">Scan this code with the camera on a phone that has Hesh.</p>
          <div class="en-qr-card">{url ? <Qr text={url} /> : <div class="en-qr" />}</div>
          {failed && <p class="en-foot">Couldn't show a code. Check your internet.</p>}
        </div>
      </section>
    </>
  );
}

type PageState = 'loading' | 'ask' | 'busy' | 'done' | 'gone' | 'error' | 'no-token';

/** The phone's side: "Sign in on the other screen?" */
export function LinkPage({ code }: { code: string }) {
  return <LinkAsk code={code} onDone={() => location.replace('/')} />;
}

/**
 * Inside the app the same question opens over the map (state.approveLink),
 * because switching the app's view from the map to a page of its own could
 * leave the screen blank on some phones (2026-12-08).
 */
export function LinkSheet() {
  const s = useStore();
  const code = s.approveLink;
  if (!code) return null;
  return (
    <section class="en-overlay" role="dialog" aria-label="Sign in on the other screen">
      <div class="en-scroll">
        <LinkAsk key={code} code={code} onDone={() => update({ approveLink: null })} />
      </div>
    </section>
  );
}

function LinkAsk({ code, onDone }: { code: string; onDone: () => void }) {
  const [st, setSt] = useState<PageState>(getToken() ? 'loading' : 'no-token');
  const [me, setMe] = useState<Me | null>(null);

  useEffect(() => {
    if (!getToken()) return;
    api.me().then((m) => { setMe(m); setSt('ask'); }).catch((err) => {
      setSt(err instanceof HttpError && err.status === 401 ? 'no-token' : 'error');
    });
  }, []);

  const approve = async () => {
    setSt('busy');
    try { await api.approveLink(code); setSt('done'); }
    catch (err) { setSt(err instanceof HttpError && err.status === 404 ? 'gone' : 'error'); }
  };
  const toMap = onDone;
  const android = /Android/i.test(navigator.userAgent);
  const iphone = !android && /iPhone|iPod/.test(navigator.userAgent);

  let body;
  if (st === 'loading') body = <p class="en-text">One moment…</p>;
  else if (st === 'no-token') {
    body = (android || iphone) && !inApp() ? (
      <>
        <h1 class="en-h1">Sign in on the other screen</h1>
        <p class="en-text">Open Hesh to finish.</p>
        <a class="en-big primary" href={android
          ? `intent://link/${encodeURIComponent(code)}#Intent;scheme=hesh;package=cc.aaro.corduroy;end`
          : `hesh://link/${encodeURIComponent(code)}`}>Open Hesh</a>
      </>
    ) : (
      <>
        <h1 class="en-h1">Scan it with your phone</h1>
        <p class="en-text">Scan the code with the phone you use Hesh on.</p>
      </>
    );
  } else if (st === 'ask' || st === 'busy') {
    body = (
      <>
        {me && <div class="center" style={{ display: 'flex', justifyContent: 'center' }}><Avatar r={me.rider} size={64} /></div>}
        <h1 class="en-h1">Sign in on the other screen?</h1>
        <p class="en-text">It will show the map as {me?.rider.name ?? 'you'}.</p>
        <button type="button" class="en-big primary" disabled={st === 'busy'} onClick={() => void approve()}>{st === 'busy' ? 'Signing in' : 'Sign in'}</button>
        <button type="button" class="en-big" onClick={toMap}>Not now</button>
      </>
    );
  } else if (st === 'done') {
    body = (
      <>
        <h1 class="en-h1">Done</h1>
        <p class="en-text">The other screen is signed in.</p>
        <button type="button" class="en-big primary" onClick={toMap}>Back to the map</button>
      </>
    );
  } else if (st === 'gone') {
    body = (
      <>
        <h1 class="en-h1">That code ran out</h1>
        <p class="en-text">Scan the new code on the other screen.</p>
      </>
    );
  } else {
    body = (
      <>
        <h1 class="en-h1">That didn't work</h1>
        <p class="en-text">Check your internet, then scan the code again.</p>
      </>
    );
  }
  return (
    <main class="en-page">
      <div class="en-body top center">
        <AppIcon />
        {body}
      </div>
    </main>
  );
}
