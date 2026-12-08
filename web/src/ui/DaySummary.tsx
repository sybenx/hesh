// Your day: the shown day in numbers (runs, vertical, top speed, biggest
// air, named runs, time on snow), your track, and the group side by side.
// Watchers get "The day" with the group. Opened from the day picker.
import { useMemo } from 'preact/hooks';
import type { DayStats } from '../api';
import { serverNow, state, update } from '../store';
import { dayName, localDate } from '../time';
import { Avatar, useEscape, useStore } from './common';
import { fmt } from './format';
import { highestOf } from '../derive';
import { IcClose, IcDownload, IcShare, shareText, watchLink } from './entryParts';
import { compareFor, rankingFor } from './compareData';
import { bestBits } from './bestBits';
import { openNumbers } from './Numbers';
import { PhoneVsWatch } from './Compare';
import { Everyone, stripRange } from './Everyone';
import { momentMarks } from './MomentCard';
import './entry.css';

/** "22.4k ft" for big imperial numbers, as the summary tiles have little room. */
function shortHeight(m: number): string {
  const s = fmt.height(m);
  const ft = s.endsWith(' ft') ? Number(s.slice(0, -3).replace(/[^\d]/g, '')) : NaN;
  return ft >= 10_000 ? `${(ft / 1000).toFixed(1)}k ft` : s;
}

/** "5 h 12", "48 min". */
function onSnow(ms: number | undefined): string {
  if (!ms || ms < 60_000) return '–';
  const m = Math.round(ms / 60_000);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`;
}

/** Every rider's track for the day, mine on top, fitted to a small card. */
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
  // Whose line is whose: you first, then everyone else in the order drawn.
  const key = [...paths].reverse().map((p) => ({ id: p.id, color: p.color, name: p.id === me ? 'You' : state.riders.get(p.id)?.name ?? '' })).filter((k) => k.name);
  return (
    <>
    <svg class="en-day-map" viewBox="0 0 350 150" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
      {paths.map((p) => {
        const mine = !me || p.id === me;
        return (
          <g key={p.id} opacity={mine ? 1 : 0.4}>
            {mine && <path d={p.d} fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" opacity=".85" />}
            <path d={p.d} fill="none" stroke={p.color} stroke-width={mine ? 3.5 : 2} stroke-linecap="round" stroke-linejoin="round" />
          </g>
        );
      })}
    </svg>
    {key.length > 0 && (
      <div class="en-day-key">
        {key.map((k) => <span key={k.id} class={me && k.id !== me ? 'dim' : ''}><i style={{ background: k.color }} />{k.name}</span>)}
      </div>
    )}
    </>
  );
}

function Tiles({ st }: { st: DayStats }) {
  const tiles: [string, string][] = [
    [String(st.run_count), st.run_count === 1 ? 'Run' : 'Runs'],
    [shortHeight(st.vertical_m), 'Downhill'],
    [fmt.speed(st.top_speed_mps), 'Top speed'],
    [st.biggest_air_ms ? `${(st.biggest_air_ms / 1000).toFixed(1)} s` : '–', 'Biggest air'],
    [highestOf(st.rider_id) == null ? '–' : shortHeight(highestOf(st.rider_id)!), 'Highest'],
    [onSnow(st.on_snow_ms), 'On snow'],
  ];
  return (
    <div class="en-tiles">
      {tiles.map(([v, l]) => <div class="en-tile" key={l}><b>{v}</b><small>{l}</small></div>)}
    </div>
  );
}

/** Your day (everyone's for watchers), the way the timeline shows it. A tap on a run opens it on the map. */
function DayStrip({ only }: { only: string | null }) {
  const range = stripRange(only);
  if (!range) return null;
  const [lo, hi] = range;
  return <div class="en-strip-card"><Everyone lo={lo} hi={hi} T={null} only={only} marks={momentMarks()} /></div>;
}

export function DaySummary() {
  const s = useStore();
  const open = s.panel === 'summary';
  const close = () => update({ panel: null });
  useEscape(close, open);
  if (!open || !s.trip || !s.date) return null;

  const meId = s.me?.rider.id ?? null;
  const mine = meId ? s.stats.get(meId) : undefined;
  const vs = mine ? compareFor(meId) : null;
  // The group: riders who said yes to comparing, ranked by drop (at least two
  // of them), then everyone else by name. Everyone gets one best bit.
  const out = [...s.stats.values()].filter((st) => s.riders.has(st.rider_id) && (st.vertical_m > 0 || st.run_count > 0));
  const ids = new Set(out.map((g) => g.rider_id));
  let ranked = rankingFor().filter((id) => ids.has(id));
  if (ranked.length < 2) ranked = [];
  const name = (id: string) => (id === meId ? '' : s.riders.get(id)?.name ?? '');
  const rest = [...ids].filter((id) => !ranked.includes(id)).sort((a, b) => name(a).localeCompare(name(b)));
  const group = [...ranked, ...rest].map((id) => s.stats.get(id)!);
  const bits = bestBits([...ids], ranked);
  const top = Math.max(1, ...ranked.map((id) => s.stats.get(id)!.vertical_m));
  const today = localDate(serverNow(), s.trip.resort.timezone);
  const info = s.trip.day_info?.find((d) => d.date === s.date);
  const zip = info ? info.media_zip_url : s.mediaZipUrl;
  const count = info ? info.media_count : s.media.size;
  const resort = s.trip.resort.name;

  const share = () => {
    const link = watchLink();
    if (mine) {
      const bits = [`${mine.run_count} ${mine.run_count === 1 ? 'run' : 'runs'}`, `${fmt.height(mine.vertical_m)} downhill`, `top speed ${fmt.speed(mine.top_speed_mps)}`];
      void shareText({ text: `My day at ${resort}: ${bits.join(', ')}.`, url: link });
    } else {
      void shareText({ text: `Our day at ${resort}.`, url: link });
    }
  };

  return (
    <section class="en-overlay" role="dialog" aria-label={s.me ? 'Your day' : 'The day'}>
      <div class="en-scroll">
        <div class="en-body top summary">
          <div class="en-summary-head">
            <div>
              <p class="en-label">{dayName(s.date, today, 'long')} · {resort}</p>
              <h1 class="en-h1">{s.me ? 'Your day' : 'The day'}</h1>
            </div>
            <button type="button" class="en-icon-btn big" aria-label="Close" onClick={close}><IcClose /></button>
          </div>
          <div class="en-day-card"><DayTracks me={mine ? meId : null} /></div>
          <DayStrip only={mine ? meId : null} />
          {mine ? <Tiles st={mine} /> : s.me ? <p class="en-text">You weren't out this day. Here is how the group did.</p> : null}
          {vs && <PhoneVsWatch c={vs} />}
          {group.length > 0 && (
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
                  return (
                    <li key={g.rider_id} class={inRank ? 'ranked' : ''}>
                      <Avatar r={r} size={32} />
                      {s.me ? (
                        <button type="button" class="en-group-who" onClick={() => openNumbers(g.rider_id, 'summary')}>{who}</button>
                      ) : <span class="en-group-who">{who}</span>}
                      {inRank && <span class="en-group-v">{fmt.height(g.vertical_m)} drop</span>}
                      {inRank && <span class="en-bar"><span style={{ width: `${Math.max(4, Math.round((g.vertical_m / top) * 100))}%`, background: r.color }} /></span>}
                    </li>
                  );
                })}
              </ol>
            </div>
          )}
          {!mine && !group.length && <p class="en-text">Nobody has runs this day yet.</p>}
          <div class="en-summary-actions">
            <button type="button" class="en-mid primary" onClick={share}><IcShare />Share</button>
            {zip && count > 0 && (
              <a class="en-mid" href={zip} download><IcDownload size={18} />Save {count === 1 ? 'the photo' : `${count} photos`}</a>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
