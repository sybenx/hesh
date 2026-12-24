// The bridge to the phone apps. Inside the Android or iPhone app the map runs
// in a web view with `window.CorduroyApp` (native methods, all strings in and
// out); in a plain browser there is none and the map is for watching.
//
// Native side (both apps implement these exact names; the iPhone app answers
// the reads from values it keeps the page told, and has no installUpdate):
//   CorduroyApp.trackerState(): string     JSON TrackerUiState (below)
//   CorduroyApp.start()                    Start skiing
//   CorduroyApp.addSkiArea(id)             optional: "At <ski area>?" answered Add (0.9.0): make the resort, then start
//   CorduroyApp.skipSkiArea(id)            optional: "At <ski area>?" answered Not now: quiet for that area today
//   CorduroyApp.stop()                     Cancel while waiting, or Stop for today
//   CorduroyApp.startAnyway()              keep recording below the battery stop level, for the rest of the day
//   CorduroyApp.openLocationSettings()
//   CorduroyApp.openSetup()                the one-time permissions screen
//   CorduroyApp.openStatus(resortId)       the resort's run status page
//   CorduroyApp.joined(token, riderId)     after joining on the web screens
//   CorduroyApp.signOut()
//   CorduroyApp.appInfo(): string          JSON AppInfo (below), for the app's rows in You
//   CorduroyApp.setCellUpload(on)          "true" / "false" (every argument is a string)
//   CorduroyApp.setAutoTrack(on)           optional: start recording on reaching a mountain (0.8.6)
//   CorduroyApp.allowPhotos(), shareLog(), installUpdate()
//   CorduroyApp.deviceId(), deviceName()   optional: a join from the app is the app's device
//   CorduroyApp.share(text)                optional: the system share sheet
//   CorduroyApp.changeServer()             optional: the app's server address screen
//   CorduroyApp.askPlace()                 optional: where the phone is; answers with Corduroy.onPlace('{"lat","lon"}' or '') (0.6.3)
//   CorduroyApp.bookmark(): string         optional: bookmark now, {"id","t"} or "" (bookmarks.ts)
//   CorduroyApp.keepScreenOn(on)           optional: "true" while a replay, the highlights or the TV view plays (awake.ts)
// The app calls `window.Corduroy.onTrackerState(json)` whenever the state
// changes and once after the page loads, and `window.Corduroy.setToken(token)`
// or `window.Corduroy.clearToken()` (auth.ts) on load and after a 401.
import { update } from './store';

export type TrackerPhase = 'idle' | 'waiting' | 'recording' | 'paused' | 'stopped';
export type TrackerStopReason = 'boundary' | 'day_over' | 'user' | 'low_battery' | 'location_off';

export interface TrackerUiState {
  v: 1;
  state: TrackerPhase;
  resort_id: string | null;
  since_ms: number | null;
  stop_reason: TrackerStopReason | null;
  stopped_at_ms: number | null;
  battery_pct: number | null;
  charging: boolean;
  low_power: boolean;
  day_ends_at_ms: number | null;
  setup_needed: boolean;
  /** A ski area the phone is at with no resort yet: the map offers "At <name>?" (0.9.0). */
  ski_area: { id: string; name: string } | null;
  /** Recording will start by itself on reaching a mountain: auto start on, allowed, and not quieted by a STOP today (0.8.6). Null from an app that does not say. */
  auto_track: boolean | null;
  /** Hesh may not show notifications on this phone, so a stop reaches the rider only on the map. False from an app that does not say. */
  alerts_off: boolean;
  /** The phone limits Hesh in the background (battery optimization, restricted, no background refresh). False from an app that does not say. */
  limited: boolean;
  /** Location works only while Hesh is on screen, so it can't start by itself (0.9.29). Worked out for an Android app that does not say (onlyOpen below). */
  only_open: boolean;
}

/** The app's own details, for its rows in You. */
export interface AppInfo {
  v: number;
  /** Which app this is; absent from Android apps before the iPhone joined in. */
  platform?: 'android' | 'ios';
  version_name?: string;
  version_code?: number;
  /** "Up to date", "Update ready", ... as the app words it. */
  update_line?: string | null;
  /** The update waits for a tap (installUpdate). */
  update_needs_tap?: boolean;
  photos_allowed?: boolean;
  /** Full-size photos and videos may go over cell data. */
  cell_upload?: boolean;
  /** Recording starts by itself on reaching a mountain (contract 0.8.6). Absent in older apps. */
  auto_track?: boolean;
  /** Its file picker takes several photos and videos at once (0.6.4). Absent in older apps. */
  pick_many?: boolean;
  server?: string;
  unsent_points?: number;
  set_aside_points?: number;
}

interface NativeApp {
  appInfo?(): string;
  setCellUpload?(on: string): void;
  setAutoTrack?(on: string): void;
  deviceId?(): string;
  deviceName?(): string;
  share?(text: string): void;
  keepScreenOn?(on: string): void;
  askPlace?(): void;
  changeServer?(): void;
  allowPhotos?(): void;
  shareLog?(): void;
  installUpdate?(): void;
  trackerState?(): string;
  start?(): void;
  stop?(): void;
  startAnyway?(): void;
  openLocationSettings?(): void;
  openSetup?(): void;
  openStatus?(resortId: string): void;
  joined?(token: string, riderId: string): void;
  signOut?(): void;
  addSkiArea?(id: string): void;
  skipSkiArea?(id: string): void;
}

function native(): NativeApp | null {
  return (window as unknown as { CorduroyApp?: NativeApp }).CorduroyApp ?? null;
}

/** Running inside the Android or iPhone app (it records; the browser only watches). */
export function inApp(): boolean {
  return !!native();
}

/** Where the phone is, as the app knows it; null in a browser, in an older app, or when it can't tell. */
export function appPlace(): Promise<{ lon: number; lat: number } | null> {
  const app = native();
  const c = (window as unknown as { Corduroy?: { onPlace?: (json: string) => void } }).Corduroy;
  if (!app?.askPlace || !c) return Promise.resolve(null);
  return new Promise((resolve) => {
    setTimeout(() => resolve(null), 15_000);
    c.onPlace = (json) => {
      try {
        const p = JSON.parse(json) as { lat?: unknown; lon?: unknown };
        resolve(typeof p.lat === 'number' && typeof p.lon === 'number' ? { lat: p.lat, lon: p.lon } : null);
      } catch { resolve(null); }
    };
    app.askPlace!();
  });
}

const PHASES: TrackerPhase[] = ['idle', 'waiting', 'recording', 'paused', 'stopped'];

function skiArea(x: unknown): { id: string; name: string } | null {
  if (!x || typeof x !== 'object') return null;
  const { id, name } = x as Record<string, unknown>;
  return typeof id === 'string' && id && typeof name === 'string' && name.trim() ? { id, name: name.trim() } : null;
}

/**
 * Android up to 0.6.0 sends no `only_open`. There `setup_needed` means location
 * all the time, notifications or battery is missing, and the last two have their
 * own fields, so with both fine it is location. Not on an iPhone, where missing
 * motion access sets it too.
 */
function onlyOpen(o: Record<string, unknown>): boolean {
  return o.setup_needed === true && o.alerts_off === false && o.limited === false && appPlatform() === 'android';
}

/** Read a TrackerUiState from the app's JSON; anything unreadable is null. */
export function parseTrackerState(json: unknown): TrackerUiState | null {
  let o: Record<string, unknown>;
  try { o = typeof json === 'string' ? JSON.parse(json) : (json as Record<string, unknown>); } catch { return null; }
  if (!o || typeof o !== 'object' || !PHASES.includes(o.state as TrackerPhase)) return null;
  const num = (x: unknown) => (typeof x === 'number' && isFinite(x) ? x : null);
  const str = (x: unknown) => (typeof x === 'string' && x ? x : null);
  return {
    v: 1,
    state: o.state as TrackerPhase,
    resort_id: str(o.resort_id),
    since_ms: num(o.since_ms),
    stop_reason: (str(o.stop_reason) as TrackerStopReason | null),
    stopped_at_ms: num(o.stopped_at_ms),
    battery_pct: num(o.battery_pct),
    charging: o.charging === true,
    low_power: o.low_power === true,
    day_ends_at_ms: num(o.day_ends_at_ms),
    setup_needed: o.setup_needed === true,
    ski_area: skiArea(o.ski_area),
    auto_track: typeof o.auto_track === 'boolean' ? o.auto_track : null,
    alerts_off: o.alerts_off === true,
    limited: o.limited === true,
    only_open: typeof o.only_open === 'boolean' ? o.only_open : onlyOpen(o),
  };
}

// Everyone following the app's recording state (the map's store, You, ...).
const listeners = new Set<(t: TrackerUiState | null) => void>();
let last: TrackerUiState | null = null;

function setTracker(t: TrackerUiState | null) {
  if (!t) return;
  last = t;
  listeners.forEach((f) => { try { f(t); } catch (e) { console.warn('onTrackerState', e); } });
}

/** Follow the app's recording state; called now with the latest (null in a plain browser). Returns the unsubscribe. */
export function onTrackerState(f: (t: TrackerUiState | null) => void): () => void {
  listeners.add(f);
  f(last);
  return () => { listeners.delete(f); };
}

let installed = false;
/** Hook `window.Corduroy.onTrackerState` up and read the state once. Call after initToken(). */
export function installNativeBridge() {
  if (installed) return;
  installed = true;
  listeners.add((t) => update({ tracker: t }));
  const w = window as unknown as { Corduroy?: Record<string, unknown> };
  const c = (w.Corduroy ??= {});
  // Chain whatever was there before, so another page part can listen too.
  const prev = typeof c.onTrackerState === 'function' ? (c.onTrackerState as (j: unknown) => void) : null;
  c.onTrackerState = (json: unknown) => {
    try { prev?.(json); } catch (e) { console.warn('onTrackerState', e); }
    setTracker(parseTrackerState(json));
  };
  const app = native();
  if (app?.trackerState) {
    try { setTracker(parseTrackerState(app.trackerState())); } catch (e) { console.warn('trackerState', e); }
  }
}

function call(name: keyof NativeApp, ...args: string[]): boolean {
  const app = native();
  const f = app?.[name] as ((...a: string[]) => void) | undefined;
  if (!f) return false;
  try { f.apply(app, args); return true; } catch (e) { console.warn(name, e); return false; }
}

/**
 * Start skiing. Always the app's start(): it opens Setup itself when location
 * access is missing and starts once granted. setup_needed only drives You's
 * "Finish setting up" row (opening Setup here would loop a rider who skips a row).
 */
export const startSkiing = () => call('start');
export const stopSkiing = () => call('stop');
/** "At <ski area>?": Add makes the resort for everyone and starts; Not now keeps it quiet today. */
export const addSkiArea = (id: string) => call('addSkiArea', id);
export const skipSkiArea = (id: string) => call('skipSkiArea', id);
export const startAnyway = () => call('startAnyway');
export const openLocationSettings = () => call('openLocationSettings');
export const openSetup = () => call('openSetup');
/** Keep the phone's screen on (or let it sleep again); false when the app can't. */
export const keepScreenOn = (on: boolean) => call('keepScreenOn', on ? 'true' : 'false');
export const openStatusInApp = (resortId: string) => call('openStatus', resortId);
/** Tell the app a join on the web screens worked; it keeps the token and carries on (Setup). */
export const joined = (token: string, riderId: string) => call('joined', token, riderId);
/** "Join as someone else": the app asks about anything unsent, signs out and reloads. */
export const signOut = () => call('signOut');

function read(name: 'deviceId' | 'deviceName'): string | null {
  const app = native();
  try { return app?.[name]?.() || null; } catch { return null; }
}
/** The app's own device id, so a join from the app is the app's device (null in a browser). */
export const deviceId = () => read('deviceId');
export const deviceName = () => read('deviceName');
/** The system share sheet (a WebView has no navigator.share). False when the app can't. */
export const share = (text: string) => call('share', text);
export const canChangeServer = () => !!native()?.changeServer;
export const changeServer = () => call('changeServer');

/** The app's details (version, update, photo access, mobile data uploads, points not sent yet), or null outside the app. */
export function appInfo(): AppInfo | null {
  const app = native();
  if (!app?.appInfo) return null;
  try {
    const o = JSON.parse(app.appInfo());
    return o && typeof o === 'object' ? (o as AppInfo) : null;
  } catch (e) { console.warn('appInfo', e); return null; }
}
export const setCellUpload = (on: boolean) => call('setCellUpload', on ? 'true' : 'false');
export const setAutoTrack = (on: boolean) => call('setAutoTrack', on ? 'true' : 'false');
export const allowPhotos = () => call('allowPhotos');
export const shareLog = () => call('shareLog');
export const installUpdate = () => call('installUpdate');

// The entry screens' names (ui/entryBridge.ts), so that file can become
// `export * from '../nativeApp'` at merge.
export type TrackerUiStateName = TrackerPhase;
export const appJoined = joined;
export const appSignOut = signOut;
export const appOpenSetup = openSetup;
/** Which app the page is in, null in a plain browser. */
export function appPlatform(): 'android' | 'ios' | null {
  if (!inApp()) return null;
  return appInfo()?.platform === 'ios' ? 'ios' : 'android';
}
export function appDevice(): { id: string; name: string; platform: 'android' | 'ios' } | null {
  const id = deviceId();
  const platform = appPlatform() ?? 'android';
  return id ? { id, name: deviceName() || (platform === 'ios' ? 'iPhone' : 'Android phone'), platform } : null;
}
export const appShare = share;
export const appChangeServer = changeServer;
export const appSetCellUpload = setCellUpload;
export const appSetAutoTrack = setAutoTrack;
export const appAllowPhotos = allowPhotos;
export const appShareLog = shareLog;
export const appInstallUpdate = installUpdate;
