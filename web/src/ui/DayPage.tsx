// The day page: one rider's day (yours or someone else's), or the group's
// day for someone just watching, built the same way wherever it is opened
// from (your picture in the top bar, Your day in the day picker, a rider's
// card, the timeline, a name in The group).
//   panel 'you'      your day (Settings is its gear)
//   panel 'numbers'  another rider's day (openNumbers)
//   panel 'summary'  the group's day, for people watching
// Top to bottom: who and which day (tap for another), recording, everyone's
// tracks with theirs on top, the numbers, when the runs were, elevation,
// bookmarks, every run, side by side, the group, phone vs watch, other
// days, personal bests and the watch.
import { useEffect, useMemo, useState } from 'preact/hooks';
import { api } from '../api';
import type { components } from '../generated/api';
import { serverNow, state, update } from '../store';
import { dayName, localDate } from '../time';
import { Avatar, useEscape, useStore } from './common';
import { fmt, mediaWords } from './format';
import { IcBack, IcChevronDown, IcDownload, IcShare, shareText, watchLink } from './entryParts';
import { IconSliders } from './icons';
import { compareFor, rankingFor } from './compareData';
import { bestBits } from './bestBits';
import { Bests, Elevation, numbersBack, numbersWhose, OtherDays, openNumbers, RideTiles, Runs, SideBySide, Tiles, Watch } from './Numbers';
import { PhoneVsWatch } from './Compare';
import { Everyone, stripRange } from './Everyone';
import { momentMarks } from './MomentCard';
import { Bookmarks, fromLastSeen, Recording, useTracker } from './You';
import { inApp } from './entryBridge';
import { liftsOf } from '../dayline';
import { AddMediaButton } from './AddMedia';
import { LevelPicker, OnTheTv, SomethingNewButton } from './TvBits';
import './entry.css';

type RiderDay = components['schemas']['RiderDay'];

/** Every rider's track for the day, `me` (the page's rider) on top, fitted to a small card. */
function DayTracks({ me }: { me: string | null }) {
  const s = useStore();
  const paths = useMemo(() => {
    const W = 350, H = 150, PAD = 12;
    const all = [...state.tracks.entries()].filter(([, t]) => t.t.length > 1);
    if (!all.length) return null;
    let w = Infinity, e = -Infinity, so = Infinity, n = -Infinity;
    for (const [, t] of all) for (let i = 0; i < t.t.length; i++) {
      if (t.lon[i] < w) w = t.lon[i]; if (t.lon[i] > e) e = t.lon[i];
      if (t.lat[i] < so) so = t.lat[i]; if (t.lat[i] > n) n = t.lat[i];
    }
    const k = Math.cos(((so + n) / 2) * Math.PI / 180);
    const spanX = Math.max(1e-6, (e - w) * k), spanY = Math.max(1e-6, n - so);
    const scale = Math.min((W - 2 * PAD) / spanX, (H - 2 * PAD) / spanY);
    const ox = (W - spanX * scale) / 2, oy = (H - spanY * scale) / 2;
    const out = all.map(([id, t]) => {
      const step = Math.max(1, Math.floor(t.t.length / 500));
      let d = '';
      for (let i = 0; i < t.t.length; i += step) {
        const x = ox + (t.lon[i] - w) * k * scale, y = oy + (n - t.lat[i]) * scale;
        d += `${d ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`;
      }
      return { id, d, color: state.riders.get(id)?.color ?? '#8a929e' };
    });
    out.sort((a, b) => (a.id === me ? 1 : 0) - (b.id === me ? 1 : 0));
    return out;
  }, [s.tracksRev, s.tailRev, me]);
  if (!paths) return null;
  const meId = s.me?.rider.id;
  // Whose line is whose: the page's rider first, then everyone else in the order drawn.
  const key = [...paths].reverse().map((p) => ({ id: p.id, color: p.color, name: p.id === meId ? 'You' : state.riders.get(p.id)?.name ?? '' })).filter((k) => k.name);
  return (
    <div class="en-day-card">
      <svg class="en-day-map" viewBox="0 0 350 150" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
        {paths.map((p) => {
          const theirs = !me || p.id === me;
          return (
            <g key={p.id} opacity={theirs ? 1 : 0.4}>
              {theirs && <path d={p.d} fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" opacity=".85" />}
              <path d={p.d} fill="none" stroke={p.color} stroke-width={theirs ? 3.5 : 2} stroke-linecap="round" stroke-linejoin="round" />
            </g>
          );
        })}
      </svg>
      {key.length > 0 && (
        <div class="en-day-key">
          {key.map((k) => <span key={k.id} class={me && k.id !== me ? 'dim' : ''}><i style={{ background: k.color }} />{k.name}</span>)}
        </div>
      )}
    </div>
  );
}

/** When the runs were: this rider's row (everyone's on the group's day). A tap plays that run on the map. */
function DayStrip({ only }: { only: string | null }) {
  const range = stripRange(only);
  if (!range) return null;
  const [lo, hi] = range;
  return <div class="en-strip-card"><Everyone lo={lo} hi={hi} T={null} only={only} marks={momentMarks()} /></div>;
}

/**
 * The group on the shown day: riders who said yes to comparing, ranked by
 * downhill (at least two of them), then everyone else by name, each with one
 * best bit. For riders of the group a name opens that rider's day.
 */
function TheGroup({ here }: { here: 'you' | 'summary' }) {
  const s = useStore();
  const meId = s.me?.rider.id ?? null;
  const out = [...s.stats.values()].filter((st) => s.riders.has(st.rider_id) && (st.vertical_m > 0 || st.run_count > 0));
  const ids = new Set(out.map((g) => g.rider_id));
  let ranked = rankingFor().filter((id) => ids.has(id));
  if (ranked.length < 2) ranked = [];
  const name = (id: string) => (id === meId ? '' : s.riders.get(id)?.name ?? '');
  const rest = [...ids].filter((id) => !ranked.includes(id)).sort((a, b) => name(a).localeCompare(name(b)));
  const group = [...ranked, ...rest].map((id) => s.stats.get(id)!);
  // Your own page: the group is about the others, unless you are in the ranking.
  if (!group.length || (here === 'you' && group.every((g) => g.rider_id === meId))) return null;
  const bits = bestBits([...ids], ranked);
  const top = Math.max(1, ...ranked.map((id) => s.stats.get(id)!.vertical_m));
  return (
    <div class="en-group-card">
      <h3 class="en-label">The group</h3>
      <ol>
        {group.map((g) => {
          const r = s.riders.get(g.rider_id)!;
          const inRank = ranked.includes(g.rider_id);
          const bit = bits.get(g.rider_id);
          const who = (
            <>
              <span class="en-group-name">{r.id === meId ? 'You' : r.name}</span>
              {bit && <small class="en-group-bit">{bit}</small>}
            </>
          );
          const canOpen = !!s.me && r.id !== meId;
          return (
            <li key={g.rider_id} class={inRank ? 'ranked' : ''}>
              <Avatar r={r} size={32} />
              {canOpen ? (
                <button type="button" class="en-group-who" onClick={() => openNumbers(g.rider_id, here)}>{who}</button>
              ) : <span class="en-group-who">{who}</span>}
              {inRank && <span class="en-group-v">{fmt.height(g.vertical_m)} downhill</span>}
              {inRank && <span class="en-bar"><span style={{ width: `${Math.max(4, Math.round((g.vertical_m / top) * 100))}%`, background: r.color }} /></span>}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/** Save the shown day's photos and videos (everyone's), when there are any. */
function SavePhotos() {
  useStore();
  const { n, zip, words } = mediaWords();
  if (!zip || !n) return null;
  return <a class="en-mid yb-save" href={zip} download><IcDownload size={18} />Save {words}</a>;
}

/** The day page, for whichever of the three panels is open. */
export function DayPage() {
  const s = useStore();
  const panel = s.panel;
  const kind = panel === 'you' && s.me ? 'you' : panel === 'numbers' && s.me && numbersWhose() ? 'numbers' : panel === 'summary' ? 'summary' : null;
  const id = kind === 'you' ? s.me!.rider.id : kind === 'numbers' ? numbersWhose() : null;
  const tracker = useTracker();
  const [days, setDays] = useState<{ id: string; list: RiderDay[] } | null>(null);
  const close = () => update({ panel: kind === 'numbers' ? numbersBack() : null });
  useEscape(close, !!kind);
  useEffect(() => {
    if (!id) return;
    let live = true;
    api.riderDays(id).then((r) => live && setDays({ id, list: r.days }), () => live && setDays({ id, list: [] }));
    return () => { live = false; };
  }, [id, s.date, s.trip?.id]);

  if (!kind) return null;
  const r = id ? s.riders.get(id) ?? (kind === 'you' ? s.me!.rider : undefined) : undefined;
  if (id && !r) return null;
  const mine = kind === 'you';
  const learner = r?.level === 'first_time' || r?.level === 'a_few_times';
  const st = id ? s.stats.get(id) : undefined;
  const runs = !!st && st.run_count > 0;
  // Lift rides and no runs (the gondola with the kids): the rides get the tiles and the chart.
  const rides = id && !runs ? liftsOf(id) : [];
  const list = id && days?.id === id ? days.list : [];
  const vs = mine ? compareFor(id) : null;
  const today = s.trip ? localDate(serverNow(), s.trip.resort.timezone) : s.today;
  const sub = s.trip && s.date ? `${dayName(s.date, today, 'short')} · ${s.trip.resort.name}` : s.me?.group.name ?? '';
  const t = mine ? (inApp() ? tracker : fromLastSeen(id!)) : null;
  const whose = mine ? 'Your' : r ? `${r.name}'s` : '';
  const title = r ? r.name : 'Day summary';
  const label = mine ? 'Your day' : r ? `${r.name}'s day` : 'Day summary';
  const back = kind === 'numbers' && numbersBack() ? 'Back' : 'Map';
  const shareDay = () => void shareText({ text: s.trip ? `Our day at ${s.trip.resort.name}.` : 'Our day.', url: watchLink() });

  return (
    <section class="en-overlay" role="dialog" aria-label={label}>
      <div class="en-scroll">
        <div class="en-body top you">
          <div class="en-you-top">
            <button type="button" class="en-back" onClick={close}><IcBack />{back}</button>
            {mine && <button type="button" class="en-pill-btn" onClick={() => update({ panel: 'invite' })}><IcShare size={16} />Share</button>}
            {kind === 'summary' && <button type="button" class="en-pill-btn" onClick={shareDay}><IcShare size={16} />Share</button>}
          </div>
          <div class="en-you-head">
            {r && <Avatar r={r} size={64} />}
            <div class="yb-who">
              <b>{title}</b>
              <button type="button" class="yb-day" disabled={!s.trips.length} onClick={() => update({ panel: 'days' })}>
                <span>{sub}</span>{s.trips.length > 0 && <IcChevronDown />}
              </button>
            </div>
            {mine && <button type="button" class="en-icon-btn big yb-gear" aria-label="Settings" onClick={() => update({ panel: 'settings' })}><IconSliders size={20} /></button>}
          </div>
          {t && <Recording t={t} />}
          {/* A learner's parent, first thing: what no phone can tell. */}
          {r && learner && runs && <div class="tvb-about"><SomethingNewButton rider={r} /></div>}
          <DayTracks me={id} />
          {runs && <Tiles st={st!} id={id!} />}
          {rides.length > 0 && <RideTiles id={id!} rides={rides} />}
          <DayStrip only={id} />
          {(runs || rides.length > 0) && <Elevation id={id!} color={r!.color} />}
          {mine && <Bookmarks id={id!} />}
          {mine && <AddMediaButton />}
          {(mine || kind === 'summary') && <SavePhotos />}
          {runs && <Runs id={id!} />}
          {id && !runs && !rides.length && s.trip && s.date && <p class="en-text">{mine ? 'No runs this day.' : `${r!.name} has no runs this day.`}</p>}
          {kind === 'numbers' && <SideBySide id={id!} name={r!.name} />}
          {kind !== 'numbers' && <TheGroup here={mine ? 'you' : 'summary'} />}
          {kind === 'summary' && ![...s.stats.values()].some((x) => x.run_count > 0) && <p class="en-text">{s.date === s.today ? 'Nobody has skied yet today.' : 'Nobody skied this day.'}</p>}
          <OnTheTv />
          {kind === 'numbers' && r && r.level !== undefined && (
            <div class="tvb-about">
              <LevelPicker rider={r} />
              {!learner && runs && <SomethingNewButton rider={r} />}
            </div>
          )}
          {vs && <PhoneVsWatch c={vs} from="you" />}
          {id && <OtherDays days={list} title={`${whose} other days`} />}
          {id && <Bests days={list} title={`${whose} personal bests`} />}
          {st && <Watch st={st} id={id!} title={mine ? 'From your watch' : `From ${r!.name}'s watch`} />}
        </div>
      </div>
    </section>
  );
}
