// The screen stays on while something plays, like a video: a replay (Play on
// the day slider), the highlights, and the TV view. Also while photos or
// videos added by hand are sending, which stops when the phone sleeps. Everything else (the live
// map sitting open, a phone in a pocket) keeps the phone's own sleep timer.
// Inside the apps the phone does it (CorduroyApp.keepScreenOn); in a browser,
// the Screen Wake Lock, which the browser drops when the tab is hidden, so it
// is asked for again on coming back.
import { keepScreenOn } from './nativeApp';
import { state, subscribe } from './store';

type Lock = { release(): Promise<void> };
type WakeLockApi = { request(t: 'screen'): Promise<Lock> };

let on = false;
let lock: Lock | null = null;

const wanted = () => state.playing || state.tv || (!!state.adding && !state.adding.waiting);

async function browserLock() {
  const wl = (navigator as unknown as { wakeLock?: WakeLockApi }).wakeLock;
  if (!wl || lock || document.visibilityState !== 'visible') return;
  try {
    const l = await wl.request('screen');
    if (on && !lock) lock = l;
    else void l.release().catch(() => {});
  } catch { /* not offered here: the device's own settings decide */ }
}

function set(want: boolean) {
  if (want === on) return;
  on = want;
  if (keepScreenOn(want)) return;
  if (want) void browserLock();
  else { void lock?.release().catch(() => {}); lock = null; }
}

let installed = false;
export function installKeepAwake() {
  if (installed) return;
  installed = true;
  subscribe(() => set(wanted()));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') { lock = null; return; }
    if (on && !keepScreenOn(true)) void browserLock();
  });
}
