// Recording, inside the Android app: cards over the map for each state of
// this phone's tracker. Recording starts and stops on its own, so there is no
// Stop: "At <ski area>?" (SkiAreaCard), Start skiing (MapStart, only when auto
// start can't run), Waiting, AutoStopped at the bottom; BatterySaver,
// BatteryStop, LocationOff, Limited and AlertsOff under the top bar.
import { addSkiArea, appInfo, appPlatform, inApp, openLocationSettings, openSetup, skipSkiArea, startAnyway, startSkiing, type TrackerUiState } from '../nativeApp';
import { state, update } from '../store';
import { useStore } from './common';
import { fmt } from './format';
import { IconBell, IconCheck, IconLocationOff } from './icons';

/** The resort this phone records at, else the one on the map. */
export function resortName(t: TrackerUiState | null): string | null {
  const id = t?.resort_id;
  if (id) {
    const r = state.resorts.find((x) => x.id === id) ?? (state.trip?.resort.id === id ? state.trip.resort : null) ?? (state.pkg?.resort.id === id ? state.pkg.resort : null);
    if (r) return r.name;
  }
  return state.pkg?.resort.name ?? null;
}

function tapStart() {
  startSkiing();
}

const dismiss = (key: string) => {
  state.dismissed.add(key);
  update({});
};

/** Which bottom card the tracker wants instead of the timeline, if any. */
export function recordingBottom(): 'here' | 'start' | 'waiting' | 'stopped' | null {
  const t = state.tracker;
  if (!inApp() || !t) return null;
  if (t.state === 'waiting') return 'waiting';
  if (t.state === 'stopped' && (t.stop_reason === 'day_over' || t.stop_reason === 'boundary') && !state.dismissed.has(`auto:${t.stopped_at_ms}`)) return 'stopped';
  // At a ski area with no resort yet: "At <name>?" where Start skiing was.
  const here = t.ski_area ? 'here' : null;
  // Auto start covers it (leaving and coming back included); Start only when it won't fire:
  // turned off, not allowed, after a STOP today, or an older app that doesn't say.
  const start = t.auto_track === true ? null : 'start';
  if (t.state === 'idle') return here ?? start;
  if (t.state === 'stopped') {
    // Stopped for low battery: the top card says so first; after OK, Start (auto start won't restart it).
    if (t.stop_reason === 'low_battery') return state.dismissed.has(`bstop:${t.stopped_at_ms}`) ? here ?? 'start' : null;
    if (t.stop_reason === 'location_off') return null;
    return here ?? start;
  }
  return null;
}

/** "At <ski area>?": a mountain the group has no map for yet. Add makes it for everyone and starts. */
export function SkiAreaCard() {
  const s = useStore();
  const a = s.tracker?.ski_area;
  if (!a) return null;
  return (
    <div class="rec-body">
      <span>
        <b class="rec-title">At {a.name}?</b>
        <small class="rec-text">Add it and Hesh tracks your day here, today and every time after.</small>
      </span>
      <button class="start-btn" onClick={() => addSkiArea(a.id)}><i aria-hidden="true" />Add {a.name}</button>
      <button class="rec-skip" onClick={() => skipSkiArea(a.id)}>Not now</button>
    </div>
  );
}

/** MapStart: Start skiing. */
export function StartCard() {
  const s = useStore();
  const name = resortName(s.tracker);
  return (
    <div class="rec-body">
      <button class="start-btn" onClick={tapStart}><i aria-hidden="true" />Start skiing</button>
      <p class="rec-note">Tap it from anywhere. It begins when you reach {name ?? 'a mountain'} and stops on its own.</p>
    </div>
  );
}

/** Waiting: on the way to a mountain. It ends on its own (left the area, lifts closed). */
export function WaitingCard() {
  return (
    <div class="rec-row">
      <span class="wait-dot" aria-hidden="true"><i /><i /></span>
      <span class="grow-col">
        <b class="rec-title">Ready when you get there</b>
        <small class="rec-text">Recording begins when you reach a mountain.</small>
      </span>
    </div>
  );
}

/** AutoStopped: the lifts closed, or the rider left the resort. */
export function AutoStoppedCard() {
  const s = useStore();
  const t = s.tracker!;
  const at = t.stopped_at_ms ?? t.since_ms;
  // A refused Start carries no start time; a real end-of-day stop does.
  const refused = t.stop_reason === 'day_over' && t.since_ms == null;
  if (refused) {
    return (
      <div class="rec-body">
        <div class="rec-row bare">
          <span class="rec-ico"><IconCheck size={20} /></span>
          <span class="grow-col">
            <b class="rec-title">The lifts are closed for today</b>
            <small class="rec-text">{t.auto_track === true ? 'Every mountain has closed for the day. Hesh starts again when you get there tomorrow.' : 'Every mountain has closed for the day. Tap Start skiing tomorrow and Hesh takes it from there.'}</small>
          </span>
        </div>
        <div class="card-actions bare">
          <button class="btn primary" onClick={() => { dismiss(`auto:${t.stopped_at_ms}`); update({ panel: 'you' }); }}>See your day</button>
          <button class="btn" onClick={() => dismiss(`auto:${t.stopped_at_ms}`)}>OK</button>
        </div>
      </div>
    );
  }
  // Auto start on: it comes back by itself, so no Start again.
  const auto = t.auto_track === true;
  const why = t.stop_reason === 'boundary'
    ? `You left ${resortName(t) ?? 'the mountain'}, so Hesh stopped on its own.`
    : 'The lifts closed, so Hesh stopped on its own.';
  return (
    <div class="rec-body">
      <div class="rec-row bare">
        <span class="rec-ico"><IconCheck size={20} /></span>
        <span class="grow-col">
          <b class="rec-title">{at ? `Recording stopped at ${fmt.clock(at)}` : 'Recording stopped'}</b>
          <small class="rec-text">{auto ? why : `${why} Still skiing? Start again.`}</small>
        </span>
      </div>
      <div class="card-actions bare">
        <button class="btn primary" onClick={() => { dismiss(`auto:${t.stopped_at_ms}`); update({ panel: 'you' }); }}>See your day</button>
        {auto ? <button class="btn" onClick={() => dismiss(`auto:${t.stopped_at_ms}`)}>OK</button> : <button class="btn" onClick={tapStart}>Start again</button>}
      </div>
    </div>
  );
}

function Battery({ pct }: { pct: number | null }) {
  const w = Math.max(1, Math.round(((pct ?? 10) / 100) * 13));
  return (
    <svg width="18" height="11" viewBox="0 0 20 12" aria-hidden="true">
      <rect x="0.75" y="0.75" width="16.5" height="10.5" rx="2.6" fill="none" stroke="currentColor" stroke-opacity=".45" stroke-width="1.5" />
      <rect x="18.3" y="4" width="1.4" height="4" rx=".6" fill="currentColor" opacity=".45" />
      <rect x="2.5" y="2.5" width={w} height="7" rx="1.3" fill="var(--alert-red)" />
    </svg>
  );
}

/** "every 30 seconds": the battery saver's fix interval, from the server's tunables. */
function every(ms: number | undefined): string | null {
  if (!ms) return null;
  const s = Math.round(ms / 1000);
  if (s <= 1) return 'every second';
  if (s < 60) return `every ${s} seconds`;
  const m = Math.round(s / 60);
  return m === 1 ? 'every minute' : `every ${m} minutes`;
}

/** The card under the top bar, when this phone's tracker has news. */
export function TopRecordCard() {
  const s = useStore();
  const t = s.tracker;
  if (!inApp() || !t) return null;
  // Location turned off: the dot stopped where it was.
  if (t.stop_reason === 'location_off' && (t.state === 'paused' || t.state === 'stopped' || t.state === 'recording')) {
    const at = t.stopped_at_ms ?? t.since_ms;
    return (
      <section class="top-card glass" role="status">
        <div class="rec-row bare">
          <span class="rec-ico alert"><IconLocationOff size={20} /></span>
          <span class="grow-col">
            <b class="rec-title">{at ? `Your dot stopped at ${fmt.clock(at)}` : 'Your dot stopped'}</b>
            <small class="rec-text">Location got turned off on this phone. Turn it back on and Hesh picks up where you left off.</small>
          </span>
        </div>
        <div class="card-actions bare">
          <button class="btn primary" onClick={openLocationSettings}>Turn on location</button>
        </div>
      </section>
    );
  }
  // Stopped at the battery stop level.
  if (t.state === 'stopped' && t.stop_reason === 'low_battery') {
    const key = `bstop:${t.stopped_at_ms}`;
    if (s.dismissed.has(key)) return null;
    return (
      <section class="top-card glass" role="status">
        <div class="rec-row bare">
          <span class="rec-ico alert"><Battery pct={t.battery_pct} /></span>
          <span class="grow-col">
            <b class="rec-title">{t.battery_pct != null ? `Recording stopped at ${t.battery_pct}%` : 'Recording stopped, battery low'}</b>
            <small class="rec-text">So you still have enough battery to call or text. Charge up and tap Start, or keep going anyway.</small>
          </span>
        </div>
        <div class="card-actions bare">
          <button class="btn" onClick={() => { dismiss(key); startAnyway(); }}>Start anyway</button>
          <button class="btn primary" onClick={() => dismiss(key)}>OK</button>
        </div>
      </section>
    );
  }
  // Location only while Hesh is open: it can't start by itself, so a day goes missing. Once a day until it's fixed.
  // Not with Track automatically off: then tapping Start is what they chose.
  if (t.only_open && appInfo()?.auto_track !== false) {
    const key = `onlyopen:${s.today}`;
    if (!s.dismissed.has(key)) {
      return (
        <section class="top-card glass" role="status">
          <div class="rec-row bare">
            <span class="rec-ico warn"><IconLocationOff size={20} /></span>
            <span class="grow-col">
              <b class="rec-title">Hesh can't start by itself</b>
              <small class="rec-text">{appPlatform() === 'ios'
                ? 'Tap Fix it and set Location to Always. Then you won\'t need to tap Start.'
                : 'Tap Fix it, then Allow next to Location, and choose "Allow all the time". Then you won\'t need to tap Start.'}</small>
            </span>
          </div>
          <div class="card-actions bare">
            <button class="btn" onClick={() => dismiss(key)}>Not now</button>
            <button class="btn primary" onClick={() => { dismiss(key); openSetup(); }}>Fix it</button>
          </div>
        </section>
      );
    }
  }
  // The phone holds Hesh back in the background while it records: it can stop with the screen off.
  if (t.limited && (t.state === 'recording' || t.state === 'paused' || t.state === 'waiting')) {
    const key = `limited:${s.today}`;
    if (!s.dismissed.has(key)) {
      return (
        <section class="top-card glass" role="status">
          <div class="rec-row bare">
            <span class="grow-col">
              <b class="rec-title">Your phone may stop Hesh recording</b>
            </span>
          </div>
          <div class="card-actions bare">
            <button class="btn" onClick={() => dismiss(key)}>Not now</button>
            <button class="btn primary" onClick={() => { dismiss(key); openSetup(); }}>Let it record all day</button>
          </div>
        </section>
      );
    }
  }
  // No notifications: a stop would only show here. Asked once a day, on opening.
  if (t.alerts_off) {
    const key = `alerts:${s.today}`;
    if (!s.dismissed.has(key)) {
      return (
        <section class="top-card glass" role="status">
          <div class="rec-row bare">
            <span class="rec-ico warn"><IconBell size={20} /></span>
            <span class="grow-col">
              <b class="rec-title">Turn on notifications</b>
              <small class="rec-text">So Hesh can tell you when recording stops on its own.</small>
            </span>
          </div>
          <div class="card-actions bare">
            <button class="btn" onClick={() => dismiss(key)}>Not now</button>
            <button class="btn primary" onClick={() => { dismiss(key); openSetup(); }}>Allow notifications</button>
          </div>
        </section>
      );
    }
  }
  // Battery saver: fewer fixes so the phone lasts the day.
  if ((t.state === 'recording' || t.state === 'paused') && t.low_power && !t.charging) {
    const key = `saver:${t.since_ms ?? s.today}`;
    if (s.dismissed.has(key)) return null;
    const tun = s.tunables;
    const slow = every(tun?.battery_low_fix_interval_ms);
    const fast = every(tun?.fix_interval_ms);
    const how = slow && fast ? `Your dot now moves ${slow} instead of ${fast}, so the phone lasts the day.` : 'Your dot now moves less often, so the phone lasts the day.';
    return (
      <section class="top-card glass" role="status">
        <div class="rec-row bare">
          <span class="rec-ico warn"><Battery pct={t.battery_pct} /></span>
          <span class="grow-col">
            <b class="rec-title">{t.battery_pct != null ? `Saving battery at ${t.battery_pct}%` : 'Saving battery'}</b>
            <small class="rec-text">{how}</small>
          </span>
        </div>
        <div class="card-actions bare">
          <button class="btn primary" onClick={() => dismiss(key)}>Got it</button>
        </div>
      </section>
    );
  }
  return null;
}
