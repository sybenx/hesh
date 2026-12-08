// Joining, built once for browsers and the Android app (which shows these
// same screens in its WebView): the group code, then a name, color and
// picture, or "Pick your name" for someone who joined on another phone.
//
// Two ways in:
// - over the map, from the watcher's menu ("Enter a group code") or Chat's
//   "Join to chat": <JoinOverlay />, state.panel === 'join';
// - as a page of its own at /join (what the Android app opens on first run):
//   <JoinPage />.
import { useEffect, useRef, useState } from 'preact/hooks';
import { api, HttpError, type JoinResponse, type JoinScreen, type Rider } from '../api';
import { getToken, onTokenChange, setToken } from '../auth';
import { state, toast, update } from '../store';
import { Avatar, useEscape, useStore } from './common';
import { onColor } from './format';
import { appJoined, appPlatform, inApp } from './entryBridge';
import {
  AppIcon, IcBack, IcCamera, IcClose, IcDownload, IcPhone, initialsOf, joinDevice, joinError, MountainArt, namesList, shrink, Swatches,
} from './entryParts';
import './entry.css';

type Step = 'code' | 'name' | 'pick';

/** Remember the code used here, so a reload on the name step does not lose it. */
const CODE_KEY = 'corduroy.joinCode';

export function JoinFlow({ onJoined, onClose }: { onJoined: (res: JoinResponse) => void; onClose?: () => void }) {
  const [step, setStep] = useState<Step>('code');
  const [code, setCode] = useState(() => { try { return sessionStorage.getItem(CODE_KEY) ?? ''; } catch { return ''; } });
  const [screen, setScreen] = useState<JoinScreen | null>(null);
  const [name, setName] = useState('');
  const [color, setColor] = useState<string | null>(null);
  const [pick, setPick] = useState<string | null>(null);
  const [picture, setPicture] = useState<{ blob: Blob; url: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pic = useRef<HTMLInputElement>(null);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => { scroller.current?.scrollTo(0, 0); setError(null); }, [step]);
  useEffect(() => () => { if (picture) URL.revokeObjectURL(picture.url); }, [picture]);

  const checkCode = async (e: Event) => {
    e.preventDefault();
    const c = code.trim();
    if (!c) return;
    setBusy(true); setError(null);
    try {
      const js = await api.joinScreen(c);
      try { sessionStorage.setItem(CODE_KEY, c); } catch { /* fine */ }
      setScreen(js);
      if (!color || js.palette.some((p) => p.color === color && p.taken_by)) setColor(js.palette.find((p) => !p.taken_by)?.color ?? null);
      setStep('name');
    } catch (err) {
      setError(joinError(err));
    } finally { setBusy(false); }
  };

  const join = async (e: Event) => {
    e.preventDefault();
    if (!screen) return;
    setBusy(true); setError(null);
    try {
      const base = { code: code.trim(), ...joinDevice() };
      const res = step === 'pick'
        ? await api.join({ ...base, rider_id: pick! })
        : await api.join({ ...base, name: name.trim(), color: color! });
      try { sessionStorage.removeItem(CODE_KEY); } catch { /* fine */ }
      setToken(res.token);
      // Tell the app right away, so a Start during a slow picture upload still sends.
      appJoined(res.token, res.rider.id);
      let rider: Rider = res.rider;
      if (picture && step !== 'pick') {
        try { rider = await api.putAvatar(await shrink(picture.blob)); }
        catch { toast("Your picture didn't go up. Add it again from You."); }
      }
      onJoined({ ...res, rider });
    } catch (err) {
      setError(joinError(err));
      if (err instanceof HttpError && err.code === 'color_taken') {
        try { setScreen(await api.joinScreen(code.trim())); } catch { /* keep the old list */ }
      }
    } finally { setBusy(false); }
  };

  const choosePicture = (file: File | undefined) => {
    if (!file) return;
    setPicture({ blob: file, url: URL.createObjectURL(file) });
    if (pic.current) pic.current.value = '';
  };

  const close = onClose && (
    <button type="button" class="en-close-float" aria-label="Back to the map" onClick={onClose}><IcClose /></button>
  );

  if (step === 'code' || !screen) {
    return (
      <div class="en-scroll" ref={scroller}>
        {close}
        <MountainArt />
        <form class="en-body" onSubmit={checkCode}>
          <AppIcon />
          <div class="center">
            <h1 class="en-display">Hesh</h1>
            <p class="en-lede">See where everyone is on the mountain, right now.</p>
          </div>
          <label class="en-field">
            <span>Group code</span>
            <input class="en-code" value={code} onInput={(e) => setCode((e.currentTarget as HTMLInputElement).value)}
              autoCapitalize="characters" autoComplete="off" autoCorrect="off" spellcheck={false} enterKeyHint="go" aria-invalid={!!error} />
          </label>
          {error && <p class="en-error" role="alert">{error}</p>}
          <button class="en-big primary" disabled={busy || !code.trim()}>{busy ? 'Checking' : 'Continue'}</button>
          {/* In a browser over the map, the other ways in: a phone that already joined, or the app. */}
          {onClose && !inApp() && (
            <div class="en-join-other">
              <button type="button" class="en-mid" onClick={() => update({ panel: 'scan' })}><IcPhone />Sign in with your phone</button>
              <a class="en-mid" href="/welcome"><IcDownload />Get the app</a>
            </div>
          )}
        </form>
      </div>
    );
  }

  const others = screen.group.riders;
  const takenBy = (c: string) => {
    const p = screen.palette.find((x) => x.color === c);
    if (!p?.taken_by) return null;
    return others.find((r) => r.id === p.taken_by)?.name ?? '';
  };
  const head = (back: () => void) => (
    <>
      <button type="button" class="en-back" onClick={back}><IcBack />Back</button>
      <p class="en-label">{screen.group.name}</p>
    </>
  );

  if (step === 'pick') {
    return (
      <div class="en-scroll" ref={scroller}>
        {close}
        <form class="en-body top" onSubmit={join}>
          <div>
            {head(() => setStep('name'))}
            <h1 class="en-h1">Which one is you?</h1>
          </div>
          <div class="en-pick-list" role="radiogroup" aria-label="Riders">
            {others.map((r) => (
              <button type="button" key={r.id} role="radio" aria-checked={pick === r.id} class={`en-pick${pick === r.id ? ' on' : ''}`} onClick={() => setPick(r.id)}>
                <Avatar r={r} size={36} /><span>{r.name}</span>
              </button>
            ))}
          </div>
          {error && <p class="en-error" role="alert">{error}</p>}
          <button class="en-big primary" disabled={busy || !pick}>{busy ? 'Joining' : "That's me"}</button>
        </form>
      </div>
    );
  }

  const shownName = name.trim();
  const dotColor = color ?? '#9aa1ad';
  return (
    <div class="en-scroll" ref={scroller}>
      {close}
      <form class="en-body top" onSubmit={join}>
        <div>
          {head(() => setStep('code'))}
          <h1 class="en-h1">Who are you on the mountain?</h1>
        </div>
        <div class="en-name-row">
          <button type="button" class="en-pic" onClick={() => pic.current?.click()} aria-label={picture ? 'Change the picture' : 'Add a picture, optional'}>
            <span class={`en-pic-circle${picture ? ' has' : ''}`}>
              {picture ? <img src={picture.url} alt="" /> : <IcCamera />}
            </span>
            <small>Picture</small>
          </button>
          {/* accept image/*: phones offer the camera and the photo library. */}
          <input ref={pic} type="file" accept="image/*" hidden onChange={(e) => choosePicture((e.currentTarget as HTMLInputElement).files?.[0])} />
          <label class="en-field grow">
            <span>Your name</span>
            <input value={name} maxLength={32} autoComplete="nickname" enterKeyHint="done"
              onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)} />
          </label>
        </div>
        <div class="en-field">
          <span>Your color on the map</span>
          <Swatches colors={screen.palette.map((p) => p.color)} value={color} taken={takenBy} onPick={setColor} />
        </div>
        <div class="en-preview">
          <span class="en-dot" style={{ background: dotColor, color: onColor(dotColor) }}>
            {picture ? <img src={picture.url} alt="" /> : initialsOf(shownName || '?')}
          </span>
          <span>
            This is you on everyone's map.{' '}
            {others.length ? `${namesList(others.map((r) => r.name))} ${others.length === 1 ? 'is' : 'are'} already in.` : "You're the first one in."}
          </span>
        </div>
        {error && <p class="en-error" role="alert">{error}</p>}
        <button class="en-big primary" disabled={busy || !shownName || !color}>{busy ? 'Joining' : 'Join the group'}</button>
        {others.length > 0 && (
          <p class="en-foot tight">Joined before on another phone? <button type="button" class="en-link" onClick={() => setStep('pick')}>Pick your name</button></p>
        )}
      </form>
    </div>
  );
}

/** What every successful join does: keep the token, tell the app, show the rider. */
function afterJoin(res: JoinResponse) {
  state.riders.set(res.rider.id, res.rider);
  update({ me: { rider: res.rider, device_id: res.device_id, platform: appPlatform() ?? 'web', group: res.group, group_code: res.group_code ?? null } });
  appJoined(res.token, res.rider.id);
}

/** Re-render when the token comes or goes (the app sets or clears it on every load). */
function useHasToken(): boolean {
  const [has, setHas] = useState(() => !!getToken());
  useEffect(() => onTokenChange(() => setHas(!!getToken())), []);
  return has;
}

/**
 * Over the map: opened from the watcher's menu or Chat. Inside the Android
 * app with no token (first run, after "Switch to someone else on this phone", after a 401)
 * it shows on its own and can't be closed: the app is for riders.
 */
export function JoinOverlay() {
  const s = useStore();
  const hasToken = useHasToken();
  const forced = inApp() && !hasToken;
  const open = s.panel === 'join' || forced;
  const close = () => update({ panel: null });
  useEscape(close, open && !forced);
  if (!open) return null;
  return (
    <section class="en-overlay" role="dialog" aria-label="Join your group">
      <JoinFlow onClose={forced ? undefined : close} onJoined={(res) => {
        afterJoin(res);
        update({ panel: null });
        if (!inApp()) toast(`You're on the map, ${res.rider.name}.`);
      }} />
    </section>
  );
}

/** /join as its own page: the Android app's first screen, or a link someone was sent. */
export function JoinPage() {
  return (
    <main class="en-page">
      <JoinFlow onJoined={(res) => {
        afterJoin(res);
        // In the app the native side takes over (Setup). In a browser, open the map.
        if (!inApp()) location.replace('/' + location.search);
      }} />
    </main>
  );
}
