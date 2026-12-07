import { openStatusPage } from '../live';
import { inApp } from '../nativeApp';
import { update } from '../store';
import { dayName, rangeLabel } from '../time';
import { useStore } from './common';
import { TopBarActions } from './EntryScreens';
import { IconChevron, IconLift } from './icons';
import { statusUrl } from './RunsLifts';

/**
 * The top bar: resort and day (opens the day picker), a Live/Paused/Offline
 * pill, then the entry screens' buttons (Share, and You or More).
 */
export function TopBar() {
  const s = useStore();
  const looking = !s.trip && s.lookResort ? s.resorts.find((r) => r.id === s.lookResort) : undefined;
  const name = s.trip?.resort.name ?? looking?.name ?? (s.phase === 'loading' ? '' : 'Hesh');
  const tr = s.tracker;
  let pill: { cls: string; text: string } | null = null;
  if (!s.online) pill = { cls: 'pill warn', text: 'Offline' };
  else if (s.stream === 'retrying') pill = { cls: 'pill warn', text: 'Reconnecting' };
  else if (tr && tr.stop_reason === 'location_off' && tr.state !== 'idle') pill = { cls: 'pill warn', text: 'Paused' };
  else if (tr && tr.state === 'stopped') pill = null;
  // Live needs no pill here: the timeline says it.
  const canPick = s.trips.length > 0 || s.resorts.length > 1;
  let sub = '';
  if (s.date && s.trip) sub = s.trip.status === 'past' ? `${dayName(s.date, s.today, 'short')} · ${rangeLabel(s.trip.start_date, s.trip.end_date, s.today)}` : dayName(s.date, s.today, 'short');
  else if (s.phase === 'no-trip') sub = 'Nothing yet';
  else if (!s.trip && s.lookResort) sub = 'Looking around';
  else if (s.phase === 'loading') sub = 'Loading map';
  // What's open today, and Update lifts (opens the resort's page; the app reads it and shares it) at the top.
  // Update lifts always stays here: it is how the family updates the lifts. Don't move or hide it.
  const pkg = s.pkg;
  const st = s.resortStatus && s.resortStatus.resort_id === pkg?.resort.id ? s.resortStatus : null;
  const url = pkg ? statusUrl() : null;
  let counts: { text: string; go: () => void } | null = null;
  if (st && (st.runs.length || st.lifts.length)) {
    const runs = st.runs.length ? `${st.runs.filter((r) => r.open).length} runs` : '';
    const lifts = st.lifts.length ? `${st.lifts.filter((l) => l.status === 'open').length} lifts` : '';
    counts = { text: `${[runs, lifts].filter(Boolean).join(', ')} open`, go: () => update({ panel: s.panel === 'status' ? null : 'status' }) };
  }
  const refresh = pkg && url ? { text: inApp() ? 'Update lifts' : 'Lift status', go: () => openStatusPage(pkg.resort.id, url) } : null;
  const second = counts || refresh;
  return (
    <header class={second ? 'topbar glass two' : 'topbar glass'}>
      <div class="topbar-row">
      <button class="topbar-text" disabled={!canPick} onClick={() => update({ panel: s.panel === 'days' ? null : 'days' })}
        aria-haspopup="dialog" aria-expanded={s.panel === 'days'} aria-label="Pick a day">
        <span class="topbar-title">{name || ' '}</span>
        <span class="topbar-sub">
          {sub}
          {canPick && <IconChevron size={14} dir={s.panel === 'days' ? 'up' : 'down'} />}
        </span>
      </button>
      {pill && <span class={pill.cls}><i />{pill.text}</span>}
      <TopBarActions />
      </div>
      {second && (
        <div class="topbar-row topbar-lifts">
          {counts && (
            <button class="topbar-open" onClick={counts.go}>
              <IconLift size={15} />
              <span>{counts.text}</span>
              <IconChevron size={13} dir="right" />
            </button>
          )}
          {refresh && (
            <button class={counts ? 'topbar-update' : 'topbar-update solo'} onClick={refresh.go}>
              {!counts && <IconLift size={15} />}
              <span>{refresh.text}</span>
            </button>
          )}
        </div>
      )}
    </header>
  );
}
