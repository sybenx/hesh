// The TV view's picture on top of the map (tv.ts and reel.ts drive it).
// The show: one card or replay at a time (reelPlan.ts says which), one thin
// bar for how far through the show it is, and a small clock while the day
// plays. Live: LIVE, who is on screen, and where everyone is down the side
// like a race's running order (never a ranking: the order is just who is
// out). The TV names everyone, never "You". Also TvPick: Play on a TV's two
// choices.
import { useEffect, useState } from 'preact/hooks';
import type { Media, Rider } from '../api';
import { placeOf, showingLive, shownSpeed } from '../derive';
import { baseLiftFeatures, baseRunFeatures } from '../map/status';
import { namesOf, weekday, type Beat, type ReelItem, type ShowKind, type TripPlan } from '../reelPlan';
import { lookOfLive, riderNow, type RiderNow } from '../replay';
import { state, update, viewT } from '../store';
import { dayName, rangeLabel } from '../time';
import { enterTv, fullScreen, leaveTv } from '../tv';
import { Avatar, useEscape, useStore } from './common';
import { fmt, statusLine } from './format';
import { IconChevron, IconClose, IconTv } from './icons';

const nameOf = (id: string) => state.riders.get(id)?.name ?? '';
const colorOf = (id: string) => state.riders.get(id)?.color ?? '#8a929e';
const riderOf = (id: string, plan?: TripPlan): Rider | null => state.riders.get(id) ?? plan?.riders.get(id) ?? null;

/** "31 mph" as a big number and its unit. */
function split(text: string): { n: string; unit: string } {
  const m = /^([\d.,]+)\s*(.*)$/.exec(text);
  return m ? { n: m[1], unit: m[2] } : { n: text, unit: '' };
}

type Third = { ids: string[]; tag?: string; title: string; line?: string | null; big: { n: string; unit: string } | null };

function LowerThird({ t }: { t: Third }) {
  return (
    <div class="tv-third">
      {t.ids.slice(0, 4).map((id) => <i key={id} class="tv-stripe" style={{ background: colorOf(id) }} />)}
      <div class="tv-name">
        {t.tag && <small class="tv-tag">{t.tag}</small>}
        <span>{t.title}</span>
        {t.line && <small class="tv-line">{t.line}</small>}
      </div>
      {t.big && (
        <div class="tv-num" style={{ background: colorOf(t.ids[0]) }}>
          {t.big.n}{t.big.unit && <small>{t.big.unit}</small>}
        </div>
      )}
    </div>
  );
}

/** Live: who the camera is on, and the run they're on. Nothing while they ride a lift (their dot says who). */
function riderThird(ids: string[]): Third | null {
  if (!ids.length) return null;
  const place = placeOf(ids[0]);
  const onRun = place?.kind === 'run';
  if (!onRun) return null;
  let big: Third['big'] = null;
  if (ids.length === 1 && onRun) {
    const v = shownSpeed(ids[0], riderNow(ids[0]));
    if (v != null && !learnerId(ids[0])) big = split(fmt.speed(v));
  }
  return { ids, title: namesOf(state.riders, ids), line: place!.name, big };
}

const learnerId = (id: string) => {
  const l = state.riders.get(id)?.level;
  return l === 'first_time' || l === 'a_few_times';
};

function itemThird(x: ReelItem, plan?: TripPlan): Third {
  const riders = plan?.riders ?? state.riders;
  // Down several trails: the one they're on now.
  const T = viewT();
  const leg = x.legs?.filter((l) => l.start <= T).pop() ?? x.legs?.[0];
  return { ids: x.riders, tag: x.kind === 'note' ? 'A first' : x.what, title: namesOf(riders, x.riders), line: x.kind === 'note' ? x.what : leg?.name ?? x.place, big: x.big };
}

// ---------------------------------------------------------------- live

/** Where everyone is right now, from what their phones last said. */
function liveNow(id: string): RiderNow {
  const ls = state.lastSeen.get(id);
  return { pos: null, look: ls?.away || ls?.place ? 'away' : lookOfLive(ls), t: (ls?.away ?? ls?.place ?? ls?.fix)?.t ?? null, spd: ls?.speed_mps ?? null, alt: null, ls };
}

/** Down the side, while live: everyone out today, those riding first. Not a ranking. */
function RunningOrder() {
  const ids = [...state.riders.keys()].filter((id) => state.tracks.has(id) || state.lastSeen.has(id));
  if (!ids.length) return null;
  const rows = ids.map((id) => {
    const now = liveNow(id);
    const riding = now.look === 'riding';
    const place = riding ? placeOf(id) : null;
    return { id, riding, where: place ? `On ${place.name}` : statusLine(now, true) };
  }).sort((a, b) => Number(b.riding) - Number(a.riding) || nameOf(a.id).localeCompare(nameOf(b.id)));
  return (
    <div class="tv-order">
      {rows.map((r) => (
        <div key={r.id} class={`tv-order-row${r.riding ? '' : ' is-off'}`}>
          <i style={{ background: colorOf(r.id) }} />
          <b>{nameOf(r.id)}</b>
          <span>{r.where}</span>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- the show's cards

function Faces({ ids, plan }: { ids: string[]; plan: TripPlan }) {
  const rs = ids.map((id) => riderOf(id, plan)).filter((r): r is Rider => !!r);
  return (
    <div class="tv-faces">
      {rs.map((r) => <div key={r.id} class="tv-face"><Avatar r={r} size={Math.round(window.innerHeight * 0.09)} /><span>{r.name}</span></div>)}
    </div>
  );
}

const tripRiders = (plan: TripPlan) => [...new Set(plan.days.flatMap((d) => d.out))];
const dayOf = (plan: TripPlan, date: string) => plan.days.find((d) => d.date === date);

/** "38 runs · 61,200 ft downhill": always the whole group's, never one person against another. */
const totals = (runs: number, vertical: number) => `${runs.toLocaleString()} ${runs === 1 ? 'run' : 'runs'} · ${fmt.height(vertical)} downhill`;

/** A run or lift by name where a rider was at time t, from the day's segments. */
function placeAt(plan: TripPlan, date: string, id: string, t: number): string | null {
  const d = dayOf(plan, date);
  const g = d?.day.segments.find((x) => x.rider_id === id && x.type !== 'idle' && x.start - 60_000 <= t && t <= x.end + 60_000);
  return g?.trails?.find((x) => x.name)?.name ?? g?.name ?? null;
}

// The small map next to a photo: the resort's runs and lifts as lines, and a pin.
let mini: { key: unknown; w: number; h: number; path: string; lifts: string; box: [number, number, number, number]; k: number } | null = null;
function miniMap() {
  const runs = baseRunFeatures(), lifts = baseLiftFeatures();
  if (mini?.key === runs) return mini;
  const lines = (fs: GeoJSON.Feature[]) => fs.flatMap((f) => {
    const g = f.geometry;
    if (!g) return [];
    if (g.type === 'LineString') return [g.coordinates];
    if (g.type === 'MultiLineString') return g.coordinates;
    if (g.type === 'Polygon') return [g.coordinates[0]];
    if (g.type === 'MultiPolygon') return g.coordinates.map((p) => p[0]);
    return [];
  }) as number[][][];
  const rl = lines(runs), ll = lines(lifts);
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const l of [...rl, ...ll]) for (const [x, y] of l) { w = Math.min(w, x); e = Math.max(e, x); s = Math.min(s, y); n = Math.max(n, y); }
  if (!Number.isFinite(w)) return null;
  const k = Math.cos(((s + n) / 2) * Math.PI / 180);
  const W = 300, H = Math.max(120, Math.min(300, W * (n - s) / ((e - w) * k)));
  const P = (l: number[][]) => {
    const step = Math.max(1, Math.floor(l.length / 30));
    return 'M' + l.filter((_, i) => i % step === 0 || i === l.length - 1).map(([x, y]) => `${(((x - w) * k) / ((e - w) * k) * W).toFixed(1)},${((n - y) / (n - s) * H).toFixed(1)}`).join('L');
  };
  mini = { key: runs, w: W, h: H, path: rl.map(P).join(''), lifts: ll.map(P).join(''), box: [w, s, e, n], k };
  return mini;
}

function MiniMap({ lon, lat }: { lon: number; lat: number }) {
  const m = miniMap();
  if (!m) return null;
  const [w, s, e, n] = m.box;
  const x = ((lon - w) / (e - w)) * m.w, y = ((n - lat) / (n - s)) * m.h;
  return (
    <svg class="tv-mini" viewBox={`-10 -10 ${m.w + 20} ${m.h + 20}`} aria-hidden="true">
      <path d={m.path} fill="none" stroke="rgba(255,255,255,0.55)" stroke-width="1.6" stroke-linejoin="round" />
      <path d={m.lifts} fill="none" stroke="rgba(255,255,255,0.9)" stroke-width="1.2" stroke-dasharray="3 3" />
      <circle cx={x} cy={y} r="9" fill="#ff4b4b" stroke="#fff" stroke-width="3" />
    </svg>
  );
}

/**
 * The full-size photo or the video itself over the preview, once it can show:
 * the preview stays up until then, so nothing blinks. A video plays through,
 * muted (a TV plays it without a tap), and the preview stays if it can't.
 */
function TvFull({ media }: { media: Media }) {
  // PhotoCard is keyed by the photo, so each one starts hidden.
  const [shown, setShown] = useState(false);
  const src = media.original_url;
  if (!src) return null;
  const cls = `tv-photo-img tv-photo-full${shown ? ' is-shown' : ''}`;
  if (media.kind === 'video') {
    return <video class={cls} src={src} autoplay muted playsInline preload="auto" onPlaying={() => setShown(true)} onError={() => setShown(false)} />;
  }
  // Already loaded (it loads ahead during the beat before): show it at once.
  return <img class={cls} src={src} alt="" decoding="async" ref={(el) => { if (el?.complete && el.naturalWidth && !shown) setShown(true); }} onLoad={() => setShown(true)} onError={() => setShown(false)} />;
}

function PhotoCard({ media, item, plan, date }: { media: Media; item: ReelItem | null; plan: TripPlan; date: string }) {
  const who = riderOf(media.rider_id, plan);
  const place = placeAt(plan, date, media.rider_id, media.taken_at);
  const title = item ? item.sentence : who?.name ?? '';
  const line = [when(plan, date, media.taken_at), place].filter(Boolean).join(' · ');
  return (
    <div class="tv-photo">
      <img class="tv-photo-fill" src={media.preview_url ?? undefined} alt="" aria-hidden="true" />
      <img class="tv-photo-img" src={media.preview_url ?? undefined} alt="" />
      <TvFull media={media} />
      {media.lat != null && media.lon != null && <MiniMap lon={media.lon} lat={media.lat} />}
      <div class="tv-photo-cap">
        <i style={{ background: who?.color ?? '#fff' }} />
        <div><b>{title}</b><span>{line}</span></div>
      </div>
    </div>
  );
}

function Card({ b, plan }: { b: Beat; plan: TripPlan }) {
  switch (b.kind) {
    case 'opener': {
      const first = plan.days[0]?.date, last = plan.days[plan.days.length - 1]?.date;
      const n = plan.days.length;
      return (
        <div class="tv-card tv-opener">
          <div class="tv-big">{state.trip?.resort.name}</div>
          {first && <div class="tv-sub">{rangeLabel(first, last!, state.today)} · {n} {n === 1 ? 'day' : 'days'}</div>}
          <Faces ids={tripRiders(plan)} plan={plan} />
        </div>
      );
    }
    case 'trip':
      return (
        <div class="tv-card">
          <div class="tv-small">The trip so far</div>
          <div class="tv-big">{totals(plan.runs, plan.vertical)}</div>
        </div>
      );
    case 'day':
      return (
        <div class="tv-card tv-daycard">
          <div class="tv-big">{weekday(b.date)}</div>
          <div class="tv-small">Day {b.n}</div>
          {b.headline && <div class="tv-sub">{b.headline}</div>}
        </div>
      );
    case 'chat': {
      const r = riderOf(b.message.rider_id, plan);
      return (
        <div class="tv-card tv-quote">
          <div class="tv-quote-text">“{b.message.text}”</div>
          <div class="tv-quote-who"><i style={{ background: r?.color ?? '#fff' }} />{r?.name} · {when(plan, b.date, b.message.t)}</div>
        </div>
      );
    }
    case 'person': {
      const d = dayOf(plan, b.date);
      const c = d?.cards.get(b.rider);
      const r = riderOf(b.rider, plan);
      if (!c || !r) return null;
      return (
        <div class="tv-card tv-person">
          <div class="tv-person-head"><Avatar r={r} size={Math.round(window.innerHeight * 0.14)} /><div class="tv-big">{r.name}</div></div>
          {c.dayCount && <div class="tv-small">{nth(c.dayCount)} day on the mountain</div>}
          {c.line && <div class="tv-sub">{c.line}</div>}
          {c.runs && <div class="tv-small">{c.runs}</div>}
        </div>
      );
    }
    case 'dayend': {
      const d = dayOf(plan, b.date);
      if (!d) return null;
      return (
        <div class="tv-card tv-dayend">
          <div class="tv-big">{b.date === state.today ? 'Today' : `That was ${weekday(b.date)}`}</div>
          <div class="tv-sub">{totals(d.runs, d.vertical)}</div>
          <Faces ids={d.out} plan={plan} />
        </div>
      );
    }
    case 'ridden': {
      const n = plan.ridden.names.size, total = plan.ridden.total;
      return (
        <div class="tv-card">
          <div class="tv-small">Different runs ridden this trip</div>
          <div class="tv-big">{total >= n && total > 0 ? `${n} of ${total}` : n}</div>
        </div>
      );
    }
    case 'firsts': {
      const hidden = new Set(state.trip?.tv_hidden ?? []);
      const rows = plan.firsts.filter((x) => !hidden.has(x.key) && !hidden.has(`day:${x.date}`)).slice(-6);
      return (
        <div class="tv-card tv-firsts">
          <div class="tv-big">Firsts this trip</div>
          <div class="tv-rows">
            {rows.map((x) => (
              <div key={x.key} class="tv-row">
                <i style={{ background: colorOf(x.riders[0]) }} />
                <b>{namesOf(plan.riders, x.riders)}</b>
                <span>{x.what}</span>
                <small>{weekday(x.date)}</small>
              </div>
            ))}
          </div>
        </div>
      );
    }
    case 'closer':
      return (
        <div class="tv-card tv-closer">
          <div class="tv-big">{b.text}</div>
          <Faces ids={tripRiders(plan)} plan={plan} />
        </div>
      );
    default:
      return null;
  }
}

/** "11:44 AM", with the day in front once the trip has more than one. */
const when = (plan: TripPlan, date: string, t: number) => (plan.days.length > 1 ? `${weekday(date)} ${fmt.clock(t)}` : fmt.clock(t));

function nth(n: number): string {
  const w = ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh', 'Eighth', 'Ninth', 'Tenth'][n - 1];
  return w ?? `Day ${n}:`;
}

/** One thin bar for the whole show: this beat fills its share. */
function Progress({ p0, p1, ms, k }: { p0: number; p1: number; ms: number; k: number }) {
  return (
    <div class="tv-progress">
      <b key={k} style={{ '--p0': `${p0 * 100}%`, '--p1': `${p1 * 100}%`, '--ms': `${ms}ms` } as never} />
    </div>
  );
}

// ---------------------------------------------------------------- Play on a TV

/** Play on a TV: pick lazy mode or which highlights. */
export function playOnTv() {
  update({ panel: 'tv-pick' });
}

/** Play on a TV: on all day, or highlights of a day or the whole trip. */
export function TvPick() {
  const s = useStore();
  const open = s.panel === 'tv-pick';
  const close = () => update({ panel: null });
  useEscape(close, open);
  if (!open) return null;
  const days = [...s.days].reverse();
  const go = (mode: 'lazy' | 'highlights', show?: ShowKind) => { update({ panel: null }); enterTv(mode, show); };
  return (
    <>
      <div class="scrim" onClick={close} />
      <section class="tv-pick" role="dialog" aria-label="Play on a TV">
        <i class="tv-pick-grip" aria-hidden="true" />
        <div class="tv-pick-head">
          <h2><IconTv size={22} />Play on a TV</h2>
          <button type="button" class="icon-btn" aria-label="Close" onClick={close}><IconClose size={18} /></button>
        </div>
        <button type="button" class="tv-pick-row is-first" onClick={() => go('lazy')}>
          <span><b>Lazy mode</b><small>Leave it on all day. Who's out now, and the day's best bits when nobody is.</small></span>
          <IconChevron dir="right" size={18} />
        </button>
        <div class="tv-pick-hl">
          <b>Highlights</b>
          <small>Sit down and watch. Lazy mode comes on when it's done.</small>
          <div class="tv-pick-days">
            {days.map((d) => (
              <button key={d} type="button" class="tv-pick-day" onClick={() => go('highlights', { kind: 'day', date: d })}>{dayName(d, s.today)}</button>
            ))}
            {days.length > 1 && <button type="button" class="tv-pick-day" onClick={() => go('highlights', { kind: 'trip' })}>Whole trip</button>}
          </div>
        </div>
      </section>
    </>
  );
}

// ---------------------------------------------------------------- the view

export function TvView() {
  const s = useStore();
  const [leave, setLeave] = useState(false);
  useEffect(() => {
    if (!leave) return;
    const t = setTimeout(() => setLeave(false), 4000);
    return () => clearTimeout(t);
  }, [leave]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') leaveTv(); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  const r = s.reel;
  const b = r?.beat ?? null;
  const live = !r && showingLive();
  const onScreen = s.following ? s.followIds : [];
  // Cards over a darker map; replays and live over the map itself.
  const card = !!b && b.kind !== 'moment' && b.kind !== 'draw' && b.kind !== 'photo';
  const third = b?.kind === 'moment' ? itemThird(b.item, r!.plan)
    : b?.kind === 'draw' ? { ids: r!.dots ?? [], tag: "Everyone's day", title: `${weekday(b.date)}, start to finish`, big: null }
    : live ? riderThird(onScreen) : null;
  const clock = b && (b.kind === 'moment' || b.kind === 'draw') ? fmt.clock(viewT()) : null;
  return (
    <div class="tv-view" onPointerDown={() => { fullScreen(); setLeave(true); }} onPointerMove={() => setLeave(true)}>
      <div class={`tv-vignette${card ? ' is-card' : ''}`} />
      {r?.instant && <div class="tv-frame" />}
      {live && <div class="tv-replay tv-live"><i class="tv-live-dot" />LIVE</div>}
      {r?.instant && <div class="tv-replay">Replay</div>}
      {r?.once && <Progress p0={r.p0} p1={r.p1} ms={r.ms} k={r.at} />}
      {clock && b && 'date' in b && (
        <div class={`tv-clock${b.kind === 'draw' ? ' is-big' : ''}`}><span>{weekday(b.date)}</span>{clock}</div>
      )}
      {b && b.kind === 'photo' && <PhotoCard key={b.media.id} media={b.media} item={b.item} plan={r!.plan} date={b.date} />}
      {b && card && <div key={r!.at} class="tv-card-wrap"><Card b={b} plan={r!.plan} /></div>}
      {third && <LowerThird key={b?.kind === 'moment' ? b.item.key : b?.kind ?? 'live'} t={third} />}
      {live && <RunningOrder />}
      {leave && (
        <button type="button" class="tv-leave" onPointerDown={(e) => e.stopPropagation()} onClick={leaveTv}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
          Leave TV view
        </button>
      )}
    </div>
  );
}
