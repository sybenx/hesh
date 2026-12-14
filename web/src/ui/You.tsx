// Your own parts of the day page (DayPage.tsx, panel 'you', opened from your
// picture in the top bar): whether it's recording, and your bookmarks. Its
// gear opens Settings: picture, name, color, the switches, the group code with Copy,
// adding a Garmin watch day, "Join as someone else" and leaving.
import { useEffect, useRef, useState } from 'preact/hooks';
import { api, HttpError, type Event, type Media, type Rider } from '../api';
import { setToken } from '../auth';
import { afterGroupChange } from '../live';
import { enablePush, isHomeScreenApp, isIphone, pushState, pushSupported } from '../push';
import { avatarOf, serverNow, state, toast, update } from '../store';
import { Avatar, useEscape, useStore } from './common';
import { fmt, shownMedia } from './format';
import { bookmarkPlace, bookmarkPos, bookmarksOf, replayBookmark } from '../bookmarks';
import { segmentAt } from '../derive';
import { trackAt } from '../replay';
import { runName, runsOf } from '../dayline';
import { IconPlay } from './icons';
import { phoneNote } from '../phones';
import { resortName } from './RecordCards';
import {
  appAllowPhotos, appInfo, appInstallUpdate, appOpenSetup, appSetAutoTrack, appSetCellUpload, appShareLog, appSignOut,
  inApp, onTrackerState, type AppInfo, type TrackerUiState,
} from './entryBridge';
import { copyText, IcBack, IcBell, IcCamera, IcDownload, IcNext, IcPeople, IcPin, namesList, riderError, Row, shrink, Swatches, Switch } from './entryParts';
import { LevelPicker } from './TvBits';
import './entry.css';

// The server's default palette, for a group whose palette did not come with Me.
const DEFAULT_PALETTE = [
  '#e6194b', '#3cb44b', '#ffe119', '#4363d8', '#f58231', '#911eb4',
  '#42d4f4', '#f032e6', '#bfef45', '#fabed4', '#469990', '#9a6324',
];

function saveRider(r: Rider) {
  state.riders.set(r.id, r);
  if (state.me) state.me = { ...state.me, rider: r };
  update({});
}

/** The group code, as the server tells this rider (`Me.group_code`, contract 0.8). */
export function groupCode(): string | null {
  return state.me?.group_code ?? null;
}

/**
 * The recording state to show: the app's own when inside the app, else what
 * the server last heard from this rider's phone (an iPhone tracker, say),
 * shown the same way.
 */
export function fromLastSeen(id: string): TrackerUiState | null {
  const ls = state.lastSeen.get(id);
  if (!ls || ls.stale || ls.state === 'stopped') return null;
  return {
    v: 1,
    state: ls.state === 'riding' ? 'recording' : ls.state,
    since_ms: ls.state === 'paused' ? ls.state_since ?? null : ls.recording_since ?? null,
    day_ends_at_ms: ls.day_over_at ?? null,
    resort_id: ls.resort_id ?? null,
    stop_reason: null,
    stopped_at_ms: null,
    battery_pct: ls.batt ?? null,
    charging: false,
    low_power: !!ls.low_power,
    setup_needed: false,
    ski_area: null,
    auto_track: null,
    alerts_off: false,
    limited: false,
    only_open: false,
  };
}

/** The app's recording state, null in a plain browser. */
export function useTracker(): TrackerUiState | null {
  const [t, setT] = useState<TrackerUiState | null>(null);
  useEffect(() => (inApp() ? onTrackerState(setT) : undefined), []);
  return t;
}

export function Recording({ t }: { t: TrackerUiState }) {
  if (t.state !== 'recording' && t.state !== 'waiting' && t.state !== 'paused') return null;
  const leave = `when you leave ${resortName(t) ?? 'the mountain'}`;
  const ends = t.day_ends_at_ms ? `Stops on its own at ${fmt.clock(t.day_ends_at_ms)} or ${leave}.` : `Stops on its own ${leave}.`;
  const title = t.state === 'waiting' ? 'Waiting for the mountain'
    : t.state === 'paused' ? (t.since_ms ? `Paused since ${fmt.clock(t.since_ms)}` : 'Paused')
    : t.since_ms ? `Recording since ${fmt.clock(t.since_ms)}` : 'Recording';
  const detail = t.state === 'waiting' ? 'Recording begins when you reach a mountain.' : ends;
  return (
    <div class={`en-recording is-${t.state}`} role="status">
      <i aria-hidden="true" />
      <span><b>{title}</b><small>{detail}</small></span>
    </div>
  );
}

/** Chat alerts in a browser (the app has its own notifications). */
function PushRow() {
  const [res, setRes] = useState(pushState());
  if (!pushSupported()) {
    if (isIphone() && !isHomeScreenApp()) {
      return <Row icon={<IcBell />} title="Chat alerts" detail="Add this page to your Home Screen (Share, then Add to Home Screen) and open it from there." />;
    }
    return null;
  }
  if (res === 'on') return <Row icon={<IcBell />} title="Chat alerts are on" detail="They wait until you stop riding." tone="ok" />;
  return (
    <Row icon={<IcBell />} title="Get chat alerts"
      onClick={async () => {
        const r = await enablePush();
        setRes(r === 'on' ? 'on' : res);
        if (r === 'blocked') toast("Alerts are blocked in this browser's settings.");
        else if (r === 'failed') toast("Alerts aren't available here.");
      }} end={<IcNext />} />
  );
}

export function Settings() {
  const s = useStore();
  const open = s.panel === 'settings' && !!s.me;
  const me = s.me?.rider;
  const tracker = useTracker();
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');
  const [taken, setTaken] = useState<Map<string, string>>(new Map());
  const [palette, setPalette] = useState<string[]>(DEFAULT_PALETTE);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picMenu, setPicMenu] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const pic = useRef<HTMLInputElement>(null);
  const close = () => update({ panel: 'you' });
  useEscape(close, open && !leaving);

  useEffect(() => {
    if (!open || !me) return;
    setName(me.name); setError(null); setEditing(false); setPicMenu(false); setLeaving(false);
    setInfo(appInfo());
    const fromGroup = (riders: Rider[], pal?: string[]) => {
      setTaken(new Map(riders.filter((r) => r.id !== me.id).map((r) => [r.color, r.name])));
      if (pal?.length) setPalette(pal);
    };
    if (s.me?.group.palette?.length) setPalette(s.me.group.palette);
    api.group().then((g) => fromGroup(g.riders, g.palette), () => fromGroup([...state.riders.values()]));
    // The app's state can change behind the page (a permission answered, an update): read it again on return.
    const again = () => document.visibilityState === 'visible' && setInfo(appInfo());
    document.addEventListener('visibilitychange', again);
    return () => document.removeEventListener('visibilitychange', again);
  }, [open, me?.id]);

  // The app re-sends its state on resume (a permission answered): read its info again too.
  useEffect(() => { if (open) setInfo(appInfo()); }, [open, tracker]);

  const [notReady, setNotReady] = useState(0);
  useEffect(() => {
    if (!open || !me?.organizer) return;
    api.groupPhones().then((r) => setNotReady(r.phones.filter((p) => phoneNote(p, serverNow())).length), () => setNotReady(0));
  }, [open, me?.organizer]);

  if (!open || !me) return null;
  const colors = palette.includes(me.color) ? palette : [me.color, ...palette];
  const code = groupCode();

  const change = async (what: string, u: { name?: string; color?: string; media_public?: boolean; compare?: boolean; share_heart_rate?: boolean; moment_alerts?: boolean }) => {
    setBusy(what); setError(null);
    try { saveRider(await api.updateMe(u)); if (what === 'name') setEditing(false); }
    catch (e) { setError(riderError(e)); if (what === 'name') setName(me.name); }
    finally { setBusy(null); }
  };

  const pickPicture = async (file: File | undefined) => {
    setPicMenu(false);
    if (!file) return;
    setBusy('picture'); setError(null);
    const img = await shrink(file);
    const local = URL.createObjectURL(img);
    const before = state.localAvatar;
    update({ localAvatar: { riderId: me.id, url: local } });
    try {
      saveRider(await api.putAvatar(img));
      if (before) URL.revokeObjectURL(before.url);
    } catch (e) {
      update({ localAvatar: before });
      URL.revokeObjectURL(local);
      setError(riderError(e));
    } finally { setBusy(null); if (pic.current) pic.current.value = ''; }
  };

  const removePicture = async () => {
    setPicMenu(false);
    setBusy('picture'); setError(null);
    try {
      await api.deleteAvatar();
      if (state.localAvatar) URL.revokeObjectURL(state.localAvatar.url);
      saveRider({ ...me, avatar_url: null });
      update({ localAvatar: null });
    } catch (e) { setError(riderError(e)); }
    finally { setBusy(null); }
  };

  /** Do something in the app, then read back what it kept (it may ask for a permission first). */
  const inTheApp = (f: () => void, guess?: Partial<AppInfo>) => {
    f();
    if (guess && info) setInfo({ ...info, ...guess });
    setTimeout(() => setInfo(appInfo()), 600);
    setTimeout(() => setInfo(appInfo()), 2500);
  };

  const joinAsSomeoneElse = () => {
    if (appSignOut()) return; // the app asks about anything unsent, then shows the join screens
    setToken(null);
    update({ me: null, localAvatar: null, panel: 'join' });
  };

  const leave = async () => {
    setBusy('leave'); setError(null);
    try {
      await api.removeRider(me.id);
      const id = me.id;
      if (appSignOut()) return;
      setToken(null);
      update({ me: null, panel: null, localAvatar: null });
      toast('You left the group.');
      void afterGroupChange({ removedRider: id });
    } catch (e) {
      setError(e instanceof HttpError && e.code === 'last_organizer'
        ? "You're the group's only organizer. Make someone else an organizer first."
        : riderError(e));
      setLeaving(false);
    } finally { setBusy(null); }
  };

  const app = inApp();
  const nameChanged = !!name.trim() && name.trim() !== me.name;
  return (
    <section class="en-overlay" role="dialog" aria-label="Settings">
      <div class="en-scroll">
        <div class="en-body top you">
          <div class="en-you-top">
            <button type="button" class="en-back" onClick={close}><IcBack />Your day</button>
          </div>
          <h1 class="en-h1 en-settings-title">Settings</h1>

          <div class="en-you-head">
            <button type="button" class="en-you-pic" aria-label={avatarOf(me) ? 'Change or remove your picture' : 'Add a picture'}
              disabled={busy === 'picture'} onClick={() => (avatarOf(me) ? setPicMenu(!picMenu) : pic.current?.click())}>
              <Avatar r={me} size={64} />
              <span class="en-badge"><IcCamera size={14} /></span>
            </button>
            {/* accept image/*: phones offer the camera and the photo library. */}
            <input ref={pic} type="file" accept="image/*" hidden onChange={(e) => void pickPicture((e.currentTarget as HTMLInputElement).files?.[0])} />
            {editing ? (
              <form class="en-name-edit" onSubmit={(e) => { e.preventDefault(); if (nameChanged) void change('name', { name: name.trim() }); else setEditing(false); }}>
                <input value={name} maxLength={32} autoComplete="nickname" autoFocus aria-label="Your name"
                  onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)} />
                <button class="en-chip-btn dark" disabled={busy === 'name'}>{busy === 'name' ? 'Saving' : nameChanged ? 'Save' : 'Done'}</button>
              </form>
            ) : (
              <button type="button" class="en-you-name" onClick={() => setEditing(true)} aria-label={`Your name, ${me.name}. Change it`}>
                <b>{me.name}</b>
                <small>{s.me?.group.name}</small>
              </button>
            )}
          </div>
          {picMenu && (
            <div class="en-inline-actions">
              <button type="button" class="en-chip-btn" onClick={() => pic.current?.click()}>Change picture</button>
              <button type="button" class="en-chip-btn" onClick={removePicture}>Remove picture</button>
            </div>
          )}

          <div class="en-field">
            <span>Your color</span>
            <Swatches colors={colors} value={me.color} disabled={busy === 'color'}
              taken={(c) => (taken.has(c) ? taken.get(c)! : null)} onPick={(c) => void change('color', { color: c })} />
          </div>

          {me.level !== undefined && <LevelPicker rider={me} />}

          <div class="en-switches">
            {info && info.auto_track !== undefined && (
              <Switch title="Track automatically" detail="Recording starts by itself when you get to a mountain. Turn off to use Start instead."
                checked={info.auto_track} onChange={(on) => inTheApp(() => appSetAutoTrack(on), { auto_track: on })} />
            )}
            {info && (
              <Switch title="Share photos you take while skiing" detail={info.photos_allowed ? 'They pop up on the map where you took them.' : 'Allow Hesh to see new photos and they pop up on the map where you took them.'}
                checked={!!info.photos_allowed}
                onChange={(on) => (on ? inTheApp(appAllowPhotos) : (setInfo({ ...info }), toast("Turn photo access off in your phone's settings for Hesh.")))} />
            )}
            <Switch title={info ? "Show them to people you've sent the map to" : "Show your photos and videos to people you've sent the map to"}
              checked={me.media_public} disabled={busy === 'media'}
              onChange={(on) => void change('media', { media_public: on })} />
            {info && (
              <Switch title="Use cell data for photos and videos" detail="Previews always go right away. Full size waits for wifi when this is off."
                checked={!!info.cell_upload} onChange={(on) => inTheApp(() => appSetCellUpload(on), { cell_upload: on })} />
            )}
            {me.compare !== undefined && (
              <Switch title="Compare me with the others" detail="Your day shows next to everyone else who said yes." checked={me.compare === true} disabled={busy === 'compare'}
                onChange={(on) => void change('compare', { compare: on })} />
            )}
            {me.moment_alerts !== undefined && (app || pushSupported()) && (
              <Switch title="Let me know about big moments" checked={me.moment_alerts} disabled={busy === 'moments'}
                onChange={(on) => void (async () => {
                  // In a browser the alerts need its permission first; the app has its own.
                  if (on && !app && pushState() !== 'on') {
                    const r = await enablePush();
                    if (r === 'blocked') { toast("Alerts are blocked in this browser's settings."); return; }
                    if (r === 'failed') { toast("Alerts aren't available here."); return; }
                  }
                  await change('moments', { moment_alerts: on });
                })()} />
            )}
            {me.share_heart_rate !== undefined && (
              <Switch title="Share my heart rate with the group" checked={me.share_heart_rate} disabled={busy === 'hr'}
                onChange={(on) => void change('hr', { share_heart_rate: on })} />
            )}
          </div>

          {error && <p class="en-error" role="alert">{error}</p>}

          <div class="en-rows">
            {code && (
              <Row icon={<IcPeople />} title={`Group code: ${code}`}
                onClick={() => void copyText(code, 'Group code copied')} end={<span class="en-chip-btn grey">Copy to invite</span>} />
            )}
            <Row icon={<IcDownload />} title="Add a day from your Garmin watch"
              onClick={() => update({ panel: 'garmin' })} end={<span class="en-row-end"><IcNext /></span>} />
            {!app && <PushRow />}
            {app && tracker?.setup_needed && (
              <Row icon={<IcPin />} title="Finish setting up" detail="So recording works with the screen off"
                onClick={() => appOpenSetup()} end={<span class="en-row-end"><IcNext /></span>} />
            )}
            {me.organizer && (
              <Row icon={<IcPeople />} title="Group settings" detail={notReady ? `${notReady} ${notReady === 1 ? "phone isn't" : "phones aren't"} ready to record` : 'Name, code and riders'}
                onClick={() => update({ panel: 'group' })} end={<span class="en-row-end"><IcNext /></span>} />
            )}
          </div>

          <div class="en-rows">
            <Row title="Switch to someone else on this phone" tone="link" onClick={joinAsSomeoneElse} />
            <Row title="Leave the group" tone="danger" onClick={() => { setError(null); setLeaving(true); }} />
          </div>

          {info && (
            <div class="en-app-line">
              {info.update_needs_tap ? (
                <button type="button" class="en-link" onClick={() => inTheApp(appInstallUpdate)}>
                  Hesh {info.version_name}{info.update_line ? ` · ${info.update_line}` : ''}
                </button>
              ) : (
                <span>Hesh {info.version_name}{info.update_line ? ` · ${info.update_line}` : ''}</span>
              )}
              {!!info.unsent_points && <span>{info.unsent_points.toLocaleString()} points still to send</span>}
              <button type="button" class="en-link quiet" onClick={() => appShareLog()}>Share log</button>
            </div>
          )}
        </div>
      </div>

      {leaving && (
        <>
          <div class="en-scrim" onClick={() => setLeaving(false)} />
          <section class="en-sheet en-confirm" role="alertdialog" aria-label="Leave the group">
            <h2>Leave the group?</h2>
            <p class="strong">Everything you recorded goes away: your tracks, photos, videos and messages.</p>
            <p>This phone stops sending. You can still watch the map, and join again with the code.</p>
            <button type="button" class="en-big danger" disabled={busy === 'leave'} onClick={leave}>{busy === 'leave' ? 'Leaving' : 'Leave the group'}</button>
            <button type="button" class="en-big" disabled={busy === 'leave'} onClick={() => setLeaving(false)}>Stay</button>
          </section>
        </>
      )}
    </section>
  );
}

export function openYou() {
  if (state.me) update({ panel: 'you' });
  else toast('Join the group first.');
}

/** Metres between two points (close enough for "were they together"). */
function metres(a: { lon: number; lat: number }, b: { lon: number; lat: number }): number {
  const k = Math.cos(((a.lat + b.lat) / 2) * Math.PI / 180);
  return Math.hypot((a.lon - b.lon) * k, a.lat - b.lat) * 111_320;
}

/** Who else was right there when the bookmark was made (within ~150 m, with a fix that minute). */
function withWhom(e: Event): string[] {
  const at = bookmarkPos(e);
  if (!at) return [];
  const out: string[] = [];
  for (const [rid, tr] of state.tracks) {
    if (rid === e.rider_id) continue;
    const p = trackAt(tr, e.t);
    const r = state.riders.get(rid);
    if (r && p && Math.abs(p.t - e.t) <= 60_000 && metres(at, p) <= 150) out.push(r.name);
  }
  return out.sort();
}

/** The bookmark's place, with the lap on a run done more than once ("Elk Traverse, lap 2"). */
function placeWithLap(e: Event): string | null {
  const g = segmentAt(e.rider_id, e.t, 30_000);
  if (g && g.type === 'run' && g.name) {
    const p = runsOf(e.rider_id).find((x) => x.seg?.start === g.start);
    return (p && runName(p)) ?? g.name;
  }
  return bookmarkPlace(e);
}

/** Your bookmarks on the shown day: where, when, who was there and a photo from then. A tap replays it. */
export function Bookmarks({ id }: { id: string }) {
  useStore();
  const list = bookmarksOf(id);
  if (!list.length) return null;
  const media = shownMedia();
  return (
    <div class="en-group-card yb-card">
      <h3 class="en-label">Bookmarks</h3>
      <ol class="yb-list">
        {list.map((e) => {
          // A photo or video from within five minutes of it, the closest.
          const near = media.reduce<Media | null>((a, m) => (Math.abs(m.taken_at - e.t) <= 5 * 60_000 && (!a || Math.abs(m.taken_at - e.t) < Math.abs(a.taken_at - e.t)) ? m : a), null);
          const who = withWhom(e);
          const place = placeWithLap(e) ?? 'Bookmark';
          return (
            <li key={e.id}>
              <button type="button" class="yb-row" aria-label={`Replay ${place}, ${fmt.clock(e.t)}`} onClick={() => replayBookmark(e)}>
                {near?.preview_url
                  ? <img class="yb-thumb" src={near.preview_url} alt="" />
                  : <span class="yb-thumb yb-mark"><svg style={{ color: state.riders.get(id)?.color }} width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3.5h12v17l-6-4.2-6 4.2z" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linejoin="round" /></svg></span>}
                <span class="yb-what"><b>{place}</b><small>{fmt.clock(e.t)}{who.length ? ` · with ${namesList(who)}` : ''}</small></span>
                <span class="yb-go" aria-hidden="true"><IconPlay /></span>
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
