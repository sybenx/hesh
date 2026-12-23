import { hasMountains, openMountains, openStatusPage } from '../live';
import { inApp } from '../nativeApp';
import { update } from '../store';
import { dayName, rangeLabel } from '../time';
import { useStore } from './common';
import { statusAsOf } from './format';
import { TopBarActions } from './EntryScreens';
import { IconChevron, IconLift } from './icons';
import { statusUrl } from './RunsLifts';

/**
 * The phone has no network at all (the browser says it's offline): one line
 * under the top bar. The time of the last update is on the timeline just
 * below, so the line doesn't repeat it. A phone with signal that can't get
 * through says Reconnecting in the top bar instead.
 */
export function NoSignal() {
  const s = useStore();
  if (s.online || s.phase !== 'ready') return null;
  return (
    <div class="banner glass no-signal" role="status">
      <i />
      <span>No signal</span>
    </div>
  );
}

/**
 * The top bar, one row: resort and day (opens the day picker, and says
 * Reconnecting or Paused when that happens), what's open today
 * (opens Runs and lifts), Update lifts, then You or More.
 */
export function TopBar() {
  const s = useStore();
  const looking = !s.trip && s.lookResort ? s.resorts.find((r) => r.id === s.lookResort) : undefined;
  const name = s.trip?.resort.name ?? looking?.name ?? (s.phase === 'loading' ? '' : s.mountains ? 'Mountains' : 'Hesh');
  const tr = s.tracker;
  let warn = '';
  // No signal has its own banner (NoSignal).
  if (s.online && s.stream === 'retrying') warn = 'Reconnecting';
  else if (tr && tr.stop_reason === 'location_off' && tr.state !== 'idle') warn = 'Paused';
  // Live needs no word here: the timeline says it.
  const canPick = s.trips.length > 0 || s.resorts.length > 1;
  let sub = '';
  if (s.date && s.trip) sub = s.trip.status === 'past' ? `${dayName(s.date, s.today, 'short')} · ${rangeLabel(s.trip.start_date, s.trip.end_date, s.today)}` : dayName(s.date, s.today, 'short');
  else if (s.phase === 'loading') sub = 'Loading map';
  // What's open today, and Update lifts (opens the resort's page; the app reads it and shares it), in the top bar.
  // Update lifts always stays here, beside the counts: it is how the family updates the lifts. Don't move or hide it.
  const pkg = s.mountains ? null : s.pkg;
  const st = s.resortStatus && s.resortStatus.resort_id === pkg?.resort.id ? s.resortStatus : null;
  const url = pkg ? statusUrl() : null;
  let counts: string[] | null = null;
  let old = false;
  let few = false;
  // Looking back (earlier today too) the counts would read as then: they show only live.
  // Another day than today would show today's counts as if they were that day's: hidden.
  if (st && (st.runs.length || st.lifts.length) && s.viewTime === null && (!s.date || s.date === s.today)) {
    const runs = st.runs.filter((r) => r.open).length;
    const lifts = st.lifts.filter((l) => l.status === 'open').length;
    counts = [];
    if (st.runs.length) counts.push(`${runs} ${runs === 1 ? 'run' : 'runs'} open`);
    if (st.lifts.length) counts.push(`${lifts} ${lifts === 1 ? 'lift' : 'lifts'} open`);
    // Not recent: the lifts, and when that was ("as of 11:42 AM").
    const asOf = statusAsOf(st.source_time);
    if (asOf) counts = [counts[counts.length - 1], asOf];
    // From an earlier day (no clock time): shown grey.
    old = !!asOf && !asOf.includes(':');
    // Fewer than half the lifts open: not the green "all good" look.
    few = st.lifts.length > 0 && lifts * 2 < st.lifts.length;
  }
  const refresh = pkg && url ? { text: inApp() ? 'Update lifts' : 'Lift status', go: () => openStatusPage(pkg.resort.id, url) } : null;
  return (
    <header class="topbar glass">
      {!s.mountains && s.phase === 'ready' && hasMountains() && (
        <button class="topbar-out" aria-label="All mountains" onClick={openMountains}><IconChevron size={20} dir="left" /></button>
      )}
      <button class="topbar-text" disabled={!canPick} onClick={() => update({ panel: s.panel === 'days' ? null : 'days' })}
        aria-haspopup="dialog" aria-expanded={s.panel === 'days'} aria-label="Pick a day">
        <span class="topbar-title">{name || ' '}{canPick && !sub && !warn && <IconChevron size={14} dir={s.panel === 'days' ? 'up' : 'down'} />}</span>
        {(sub || warn) && <span class="topbar-sub">
          <span class="topbar-day">{sub}</span>
          {warn && <span class="topbar-warn"><i />{warn}</span>}
          {canPick && <IconChevron size={14} dir={s.panel === 'days' ? 'up' : 'down'} />}
        </span>}
      </button>
      {counts && (
        <button class={old ? 'topbar-open old' : few ? 'topbar-open few' : 'topbar-open'} onClick={() => update({ panel: s.panel === 'status' ? null : 'status' })} aria-label={`${counts.join(', ')}. Runs and lifts`}>
          <span class="topbar-counts">{counts.map((c) => <span key={c} class={c.startsWith('as of ') ? 'topbar-asof' : undefined}>{c}</span>)}</span>
        </button>
      )}
      {refresh && (
        <button class={counts ? 'topbar-update' : 'topbar-update solo'} onClick={refresh.go}>
          {!counts && <IconLift size={15} />}
          <span>{refresh.text}</span>
        </button>
      )}
      <TopBarActions />
    </header>
  );
}
