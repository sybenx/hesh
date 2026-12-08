// The parts of the day page (DayPage.tsx): the numbers, elevation through the
// day, every run, side by side with you, other days, personal bests and the
// watch's heart rate, calories and effort. Also who another rider's day page
// is for (openNumbers): only for riders of the group, people watching
// through a shared link never get there.
import { useMemo } from 'preact/hooks';
import { type DayStats } from '../api';
import { liftRideCount, runsOf, runTitle, type Piece } from '../dayline';
import type { components } from '../generated/api';
import { highestOf } from '../derive';
import { openTrip } from '../live';
import { state, update, type Panel } from '../store';
import { dayName } from '../time';
import { useStore } from './common';
import { fmt } from './format';
import { DiffMark } from './TrailCard';
import { rankingFor } from './compareData';
import './entry.css';

type RiderDay = components['schemas']['RiderDay'];

let whose: string | null = null;
let backTo: Panel = null;

/** Open someone's day page (your own included); `from` is where Back goes. */
export function openNumbers(riderId: string, from: Panel = null) {
  if (riderId === state.me?.rider.id) { update({ panel: 'you' }); return; }
  whose = riderId;
  backTo = from;
  update({ panel: 'numbers' });
}

/** Whose day the 'numbers' panel shows. */
export const numbersWhose = () => whose;
/** Where its Back goes: the page it was opened from, else the map. */
export const numbersBack = (): Panel => (backTo === 'summary' || backTo === 'you' ? backTo : null);

/** "Theo's day", "Your day": the link to a rider's day page. */
export function numbersLabel(riderId: string): string {
  if (riderId === state.me?.rider.id) return 'Your day';
  return `${state.riders.get(riderId)?.name ?? 'Their'}'s day`;
}

// ---------------------------------------------------------------- words

/** "Mar 15, 2026", or "Today", "Yesterday", "Saturday, Dec 5" when recent. */
function dateWord(date: string, today: string | null): string {
  const near = dayName(date, today, 'short');
  if (near === 'Today' || near === 'Yesterday') return near;
  const sameYear = today ? date.slice(0, 4) === today.slice(0, 4) : true;
  return new Date(date + 'T12:00:00Z').toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }), timeZone: 'UTC' });
}

/** The watch's training effect in plain words: "Hard, 3.8 of 5". */
function effortWord(e: number): string {
  const word = e < 1 ? 'Very easy' : e < 2 ? 'Easy' : e < 3 ? 'Moderate' : e < 4 ? 'Hard' : e < 5 ? 'Very hard' : 'All out';
  return `${word}, ${Number.isInteger(e) ? e : e.toFixed(1)} of 5`;
}

// ---------------------------------------------------------------- parts

export function Tiles({ st, id }: { st: DayStats; id: string }) {
  const tiles: [string, string][] = [
    [String(st.run_count), st.run_count === 1 ? 'Run' : 'Runs'],
    [fmt.height(st.vertical_m), 'Downhill'],
    [fmt.speed(st.top_speed_mps), 'Top speed'],
    [fmt.height(highestOf(id)), 'Highest'],
    [fmt.distance(st.distance_m), 'Distance skied'],
    [fmt.snowTime(st.on_snow_ms), 'On the snow'],
  ];
  // Only with an air to show.
  if (st.biggest_air_ms) tiles.push([fmt.air(st.biggest_air_ms), 'Biggest air']);
  return <div class="en-tiles two">{tiles.map(([v, l]) => <div class="en-tile" key={l}><b>{v}</b><small>{l}</small></div>)}</div>;
}

/** A day of lift rides and no runs (riding the gondola with the kids): how many, and how high. */
export function RideTiles({ id, rides }: { id: string; rides: Piece[] }) {
  // The same word as the rider's row just below ("5 gondola rides"), so the two always agree.
  const words = liftRideCount(rides).replace(/^\d+ /, '');
  const tiles: [string, string][] = [
    [String(rides.length), words[0].toUpperCase() + words.slice(1)],
    [fmt.height(highestOf(id)), 'Highest'],
  ];
  return <div class="en-tiles two">{tiles.map(([v, l]) => <div class="en-tile" key={l}><b>{v}</b><small>{l}</small></div>)}</div>;
}

/** Height through the day, from the track. */
export function Elevation({ id, color }: { id: string; color: string }) {
  const s = useStore();
  const g = useMemo(() => {
    const tr = state.tracks.get(id);
    if (!tr || tr.t.length < 2) return null;
    const pts: [number, number][] = [];
    const step = Math.max(1, Math.floor(tr.t.length / 400));
    for (let i = 0; i < tr.t.length; i += step) { const a = tr.alt[i]; if (a != null) pts.push([tr.t[i], a]); }
    if (pts.length < 2) return null;
    const W = 340, H = 110, t0 = pts[0][0], t1 = pts[pts.length - 1][0];
    let lo = Infinity, hi = -Infinity;
    for (const [, a] of pts) { if (a < lo) lo = a; if (a > hi) hi = a; }
    const span = Math.max(1, hi - lo), dur = Math.max(1, t1 - t0);
    const xy = pts.map(([t, a]) => `${((t - t0) / dur * W).toFixed(1)} ${(6 + (1 - (a - lo) / span) * (H - 12)).toFixed(1)}`);
    return { line: `M${xy.join('L')}`, area: `M0 ${H}L${xy.join('L')}L${W} ${H}Z`, lo, hi, t0, t1, W, H };
  }, [id, s.tracksRev]);
  if (!g) return null;
  return (
    <div class="en-group-card nb-card">
      <h3 class="en-label">Elevation</h3>
      <p class="nb-elev-range"><span>Highest <b>{fmt.height(highestOf(id) ?? g.hi)}</b></span><span>Lowest <b>{fmt.height(g.lo)}</b></span></p>
      <div class="nb-elev">
        <svg viewBox={`0 0 ${g.W} ${g.H}`} preserveAspectRatio="none" aria-hidden="true">
          <path d={g.area} fill={color} opacity=".14" />
          <path d={g.line} fill="none" stroke={color} stroke-width="2.2" stroke-linejoin="round" vector-effect="non-scaling-stroke" />
        </svg>
      </div>
      <div class="nb-elev-t"><span>{fmt.clock(g.t0)}</span><span>{fmt.clock(g.t1)}</span></div>
    </div>
  );
}

/** Every run in time order, numbered the way the timeline numbers them: "Run 7 · Whiskey Jack, lap 2". */
export function Runs({ id }: { id: string }) {
  useStore();
  const runs = runsOf(id);
  if (!runs.length) return null;
  const play = (p: Piece) => update({ viewTime: p.start, selected: id, following: false, followIds: [], playing: true, panel: null });
  return (
    <div class="en-group-card nb-card">
      <h3 class="en-label">Every run</h3>
      <ol class="nb-runs">
        {runs.map((p) => {
          const seg = p.seg!;
          return (
            <li key={p.start}>
              <button type="button" onClick={() => play(p)}>
                <span class="diff-slot"><DiffMark d={seg.difficulty} /></span>
                <span class="nb-run-name"><b>{runTitle(p)}</b><small>{fmt.clock(p.start)} · {fmt.duration(p.end - p.start)}</small></span>
                <span class="nb-run-num"><b>{fmt.height(seg.vertical_m)} drop</b><small>fastest {fmt.speed(seg.top_speed_mps)}</small></span>
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/** Side by side with you: only when both of you said yes to comparing. */
export function SideBySide({ id, name }: { id: string; name: string }) {
  const s = useStore();
  const me = s.me?.rider.id;
  if (!me || me === id) return null;
  const ranked = rankingFor();
  if (!ranked.includes(id) || !ranked.includes(me)) return null;
  const a = s.stats.get(id), b = s.stats.get(me);
  if (!a || !b) return null;
  const color = (rid: string) => s.riders.get(rid)?.color ?? '#8a929e';
  const rows: Array<[string, number, number, (x: number) => string]> = [
    ['Downhill', a.vertical_m, b.vertical_m, (x) => fmt.height(x)],
    ['Top speed', a.top_speed_mps, b.top_speed_mps, (x) => fmt.speed(x)],
    ['Runs', a.run_count, b.run_count, (x) => String(x)],
  ];
  return (
    <div class="en-group-card nb-card">
      <h3 class="en-label">{name} and you</h3>
      {rows.map(([label, x, y, show]) => {
        const top = Math.max(x, y, 1e-9);
        return (
          <div class="nb-vs" key={label}>
            <div class="nb-vs-label">{label}</div>
            {([[name, x, id], ['You', y, me]] as const).map(([who, v, rid]) => (
              <div class="nb-vs-row" key={who}>
                <span class="nb-vs-who">{who}</span>
                <span class="en-bar"><span style={{ width: `${Math.max(4, Math.round((v / top) * 100))}%`, background: color(rid) }} /></span>
                <span class="nb-vs-v">{show(v)}</span>
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}

export function OtherDays({ days, title }: { days: RiderDay[]; title: string }) {
  const s = useStore();
  if (days.length < 2) return null;
  const shownResort = s.trip?.resort.name;
  const open = (d: RiderDay) => {
    const t = state.trips.find((x) => x.id === d.trip_id);
    if (t) openTrip(t, d.date);
  };
  return (
    <div class="en-group-card nb-card">
      <h3 class="en-label">{title}</h3>
      <ol class="nb-days">
        {days.slice(0, 12).map((d) => {
          const here = d.trip_id === s.trip?.id && d.date === s.date;
          const canOpen = !here && state.trips.some((x) => x.id === d.trip_id);
          const body = (
            <>
              <span class="nb-day-name"><b>{dateWord(d.date, s.today)}</b>{d.resort_name !== shownResort && <small>{d.resort_name}</small>}</span>
              <span class="nb-day-v">{fmt.height(d.stats.vertical_m)}</span>
            </>
          );
          return <li key={d.trip_id + d.date} class={here ? 'here' : ''}>{canOpen ? <button type="button" onClick={() => open(d)}>{body}</button> : <div>{body}</div>}</li>;
        })}
      </ol>
    </div>
  );
}

export function Bests({ days, title }: { days: RiderDay[]; title: string }) {
  const s = useStore();
  if (!days.length) return null;
  const best = (f: (st: DayStats) => number) => days.reduce((a, d) => (f(d.stats) > f(a.stats) ? d : a), days[0]);
  const rows: Array<[string, string, RiderDay]> = [];
  const sp = best((x) => x.top_speed_mps); rows.push(['Top speed', fmt.speed(sp.stats.top_speed_mps), sp]);
  const dr = best((x) => x.vertical_m); rows.push(['Most downhill in a day', fmt.height(dr.stats.vertical_m), dr]);
  const rn = best((x) => x.run_count); rows.push(['Most runs in a day', String(rn.stats.run_count), rn]);
  const air = best((x) => x.biggest_air_ms ?? 0);
  if ((air.stats.biggest_air_ms ?? 0) >= 300) rows.push(['Biggest air', fmt.air(air.stats.biggest_air_ms ?? 0), air]);
  return (
    <div class="en-group-card nb-card">
      <h3 class="en-label">{title}</h3>
      <ol class="nb-days">
        {rows.map(([label, v, d]) => (
          <li key={label}><div><span class="nb-day-name"><b>{label}</b>{days.length > 1 && <small>{dateWord(d.date, s.today)}</small>}</span><span class="nb-day-v">{v}</span></div></li>
        ))}
      </ol>
    </div>
  );
}

export function Watch({ st, id, title }: { st: DayStats; id: string; title: string }) {
  useStore();
  const tiles: [string, string][] = [];
  if (st.heart_rate_avg_bpm != null) tiles.push([`${st.heart_rate_avg_bpm} bpm`, 'Average heart rate']);
  if (st.heart_rate_max_bpm != null) tiles.push([`${st.heart_rate_max_bpm} bpm`, 'Top heart rate']);
  if (st.calories_kcal != null) tiles.push([st.calories_kcal.toLocaleString(), 'Calories']);
  if (st.effort != null) tiles.push([effortWord(st.effort), 'Effort']);
  if (!tiles.length) return null;
  const t = st.heart_rate_max_t;
  let when: string | null = null;
  if (t != null) {
    const run = runsOf(id).find((p) => p.start <= t && t <= p.end);
    when = run ? `${runTitle(run)}, ${fmt.clock(t)}` : fmt.clock(t);
  }
  return (
    <div class="en-group-card nb-card">
      <h3 class="en-label">{title}</h3>
      <div class="en-tiles two">{tiles.map(([v, l]) => <div class="en-tile flat" key={l}><b>{v}</b><small>{l}</small></div>)}</div>
      {when && <p class="nb-note">Top heart rate: {when}</p>}
    </div>
  );
}
