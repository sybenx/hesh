// Phone vs watch: after a Garmin day is added, your day as the phone saw it
// next to the day as the watch saw it. A small table on Your day, and a page
// with the day's runs and lifts side by side (panel 'compare'), opened from
// Your day or from a day added on the Garmin screen.
import { api, type DayStats, type Segment } from '../api';
import { serverNow, state, update, type Panel } from '../store';
import { openTrip } from '../live';
import { DIFFICULTY_COLOR } from '../map/style';
import { dayName, localDate } from '../time';
import { useEscape, useStore } from './common';
import { fmt } from './format';
import { IconLift } from './icons';
import { IcClose, IcNext } from './entryParts';
import { compareFor, splits, type RiderCompare, type Split } from './compareData';
import './entry.css';

// ---------------------------------------------------------------- opening

let backTo: Panel = null;

/** Show a day's phone vs watch page; `from` is where Close goes back to. */
export async function openCompare(tripId: string, date: string, from: Panel) {
  backTo = from;
  if (!(state.trip?.id === tripId && state.date === date)) {
    let t = state.trips.find((x) => x.id === tripId);
    if (!t) {
      // A watch day can start a trip the list hasn't heard of yet.
      try { t = (await api.trips()).trips.find((x) => x.id === tripId); } catch { /* shown as not there */ }
    }
    if (t) openTrip(t, date);
  }
  update({ panel: 'compare' });
}

// ---------------------------------------------------------------- numbers

const MINUS = '−';

/** Time on the snow as everywhere else ("3 h 1 min"), and "0 min" for none (a difference). */
function snowTime(ms: number): string {
  return Math.round(ms / 60_000) <= 0 ? '0 min' : fmt.duration(ms);
}

/** "4:12", "1:02:10". */
function clockLen(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

interface Line { label: string; phone: string; watch: string; diff: string }

/** Watch minus phone, in the same words as the numbers; "Same" when they read alike. */
function diffOf(p: number, w: number, show: (x: number) => string): string {
  const a = show(Math.abs(w - p));
  if (show(p) === show(w) || /^0(\.0)?( |$)/.test(a) || a === '0 min') return 'Same';
  return `${w > p ? '+' : MINUS}${a}`;
}

function lines(p: DayStats, w: DayStats): Line[] {
  const row = (label: string, a: number, b: number, show: (x: number) => string): Line =>
    ({ label, phone: show(a), watch: show(b), diff: diffOf(a, b, show) });
  return [
    row('Runs', p.run_count, w.run_count, (x) => String(Math.round(x))),
    row('Downhill', p.vertical_m, w.vertical_m, (x) => fmt.height(x)),
    row('Top speed', p.top_speed_mps, w.top_speed_mps, (x) => fmt.speed(x)),
    row('Distance', p.distance_m, w.distance_m, (x) => fmt.distance(x)),
    row('On snow', p.on_snow_ms, w.on_snow_ms, snowTime),
  ];
}

function Table({ c }: { c: RiderCompare }) {
  return (
    <table class="en-vs">
      <thead>
        <tr><th scope="col"><span class="en-sr">What</span></th><th scope="col">Phone</th><th scope="col">Watch</th><th scope="col">Difference</th></tr>
      </thead>
      <tbody>
        {lines(c.phone.stats, c.watch.stats).map((l) => (
          <tr key={l.label}>
            <th scope="row">{l.label}</th>
            <td>{l.phone}</td>
            <td>{l.watch}</td>
            <td class={l.diff === 'Same' ? 'same' : ''}>{l.diff}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * Why your day's own numbers match neither column: the day is the watch's
 * track, filled in from the phone wherever the watch has nothing (server
 * processing/clean.ts mergeSources), worked out again as one.
 */
function MergedNote({ id }: { id: string }) {
  const st = state.stats.get(id);
  if (!st) return null;
  return <p class="en-vs-note">Your day ({fmt.height(st.vertical_m)} downhill) uses the watch, and the phone wherever the watch has nothing.</p>;
}

/** The "Phone vs watch" card on Your day and Your numbers (`from` is where its page goes back to). */
export function PhoneVsWatch({ c, from = 'summary' }: { c: RiderCompare; from?: Panel }) {
  return (
    <div class="en-group-card en-vs-card">
      <h3 class="en-label">Phone vs watch</h3>
      <Table c={c} />
      <MergedNote id={c.rider_id} />
      <button type="button" class="en-day-action" onClick={() => { backTo = from; update({ panel: 'compare' }); }}>
        <span>See runs and lifts side by side</span>
        <IcNext />
      </button>
    </div>
  );
}

// ---------------------------------------------------------------- splits page

const DIFF_NAME: Record<string, string> = {
  novice: 'Beginner', easy: 'Easy', intermediate: 'Intermediate', advanced: 'Advanced', expert: 'Expert', freeride: 'Off-piste', extreme: 'Extreme',
};

function Mark({ s }: { s: Split }) {
  if (s.type === 'lift') return <span class="en-vs-ico"><IconLift size={16} /></span>;
  const d = s.difficulty;
  const c = (d && DIFFICULTY_COLOR[d]) || '#8a929e';
  const shape = d === 'intermediate' ? 'sq' : d === 'advanced' || d === 'expert' ? 'dia' : 'dot';
  return <span class="en-vs-ico"><i class={`diff diff-${shape}${d === 'expert' ? ' double' : ''}`} style={{ '--c': c } as never} title={d ? DIFF_NAME[d] ?? d : 'Run'} /></span>;
}

function len(seg: Segment | null): string {
  return seg ? clockLen(seg.end - seg.start) : 'Not found';
}

function SplitRow({ s }: { s: Split }) {
  const only = !s.phone ? 'Only the watch found this' : !s.watch ? 'Only the phone found this' : null;
  return (
    <li class={only ? 'one' : ''}>
      <Mark s={s} />
      <span class="en-vs-name">
        <b>{s.name ?? (s.type === 'lift' ? 'Lift' : 'Unnamed run')}</b>
        <small>{fmt.clock(s.start)}{only ? <> · <em>{only}</em></> : null}</small>
      </span>
      <span class={`en-vs-t${s.phone ? '' : ' none'}`}>{len(s.phone)}</span>
      <span class={`en-vs-t${s.watch ? '' : ' none'}`}>{len(s.watch)}</span>
    </li>
  );
}

export function ComparePanel() {
  const s = useStore();
  const open = s.panel === 'compare';
  const close = () => update({ panel: backTo === 'garmin' || backTo === 'summary' || backTo === 'numbers' || backTo === 'you' ? backTo : null });
  useEscape(close, open);
  if (!open) return null;

  const c = compareFor(s.me?.rider.id);
  const list = c ? splits(c) : [];
  const watchOnly = list.filter((x) => !x.phone).length;
  const phoneOnly = list.filter((x) => !x.watch).length;
  const today = s.trip ? localDate(serverNow(), s.trip.resort.timezone) : null;

  let note = 'Matched by time.';
  if (watchOnly || phoneOnly) {
    const bits = [];
    if (watchOnly) bits.push(`${watchOnly} only on the watch`);
    if (phoneOnly) bits.push(`${phoneOnly} only on the phone`);
    note = `Matched by time: ${bits.join(', ')}.`;
  }

  return (
    <section class="en-overlay" role="dialog" aria-label="Phone vs watch">
      <div class="en-scroll">
        <div class="en-body top summary">
          <div class="en-summary-head">
            <div>
              {s.trip && s.date && <p class="en-label">{dayName(s.date, today, 'long')} · {s.trip.resort.name}</p>}
              <h1 class="en-h1">Phone vs watch</h1>
            </div>
            <button type="button" class="en-icon-btn big" aria-label="Close" onClick={close}><IcClose /></button>
          </div>
          {c ? (
            <>
              <p class="en-text">Your phone and your watch each recorded this day. The map uses the watch where both did.</p>
              <div class="en-group-card en-vs-card"><Table c={c} /></div>
              <div class="en-group-card en-vs-card">
                <h3 class="en-label">Runs and lifts</h3>
                <p class="en-vs-note">{note}</p>
                <div class="en-vs-head" aria-hidden="true"><span /><span /><span>Phone</span><span>Watch</span></div>
                <ol class="en-vs-list">{list.map((x) => <SplitRow key={`${x.type}${x.start}`} s={x} />)}</ol>
              </div>
            </>
          ) : s.dayLoading || !s.trip ? (
            <p class="en-text">Getting the day…</p>
          ) : (
            <p class="en-text">Only one of them recorded this day, so there is nothing to compare.</p>
          )}
        </div>
      </div>
    </section>
  );
}
