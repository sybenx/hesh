// Ski days on the map of all the mountains: a card for each one coming up, the
// button that sets one, and the page where someone picks the mountain, the days
// and who's going. Also your own drive there and back (from Your day).
import { useEffect, useRef, useState } from 'preact/hooks';
import maplibregl from 'maplibre-gl';
import { api, type Drive, type SkiDay } from '../api';
import { addRoads } from '../map/roads';
import { glyphsUrl } from '../map/map';
import { datesLabel, daysLabel, driveProblem, isToday, openSkiDay, removeSkiDay, saveSkiDay, skiDayName, skiToday, upcoming } from '../skiDays';
import { state, update } from '../store';
import { addDays, dtf } from '../time';
import { Avatar, useEscape, useStore } from './common';
import { IcBack } from './entryParts';
import { fmt } from './format';
import { IconChevron } from './icons';

/** Over the rider strip on the map of all the mountains, for the group. */
export function SkiDayBar() {
  const s = useStore();
  if (!s.mountains || !s.me || s.tv) return null;
  const list = upcoming();
  return (
    <div class="skd-bar">
      {list.length > 0 && (
        <div class="skd-cards">
          {list.map((d) => (
            <button key={d.id} type="button" class="skd-card glass" onClick={() => openSkiDay(d)}>
              <b>{s.resorts.find((r) => r.id === d.resort_id)?.name} · {daysLabel(d)}</b><IconChevron size={18} dir="right" />
            </button>
          ))}
        </div>
      )}
      {!list.some(isToday) && <button type="button" class="skd-set glass" onClick={() => openSkiDay()}>Set a ski day</button>}
    </div>
  );
}

const monthOf = (date: string) => date.slice(0, 7);
const addMonths = (month: string, n: number) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
};
const long = (date: string) => dtf(undefined, { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' }).format(Date.parse(date + 'T12:00:00Z'));

function Calendar({ dates, today, onChange }: { dates: string[]; today: string; onChange: (d: string[]) => void }) {
  const [month, setMonth] = useState(monthOf(dates.find((d) => d >= today) ?? today));
  const first = `${month}-01`;
  const lead = new Date(first + 'T12:00:00Z').getUTCDay();
  const days: string[] = [];
  for (let d = first; monthOf(d) === month; d = addDays(d, 1)) days.push(d);
  return (
    <div class="skd-cal">
      <div class="skd-month">
        <button type="button" aria-label="Month before" disabled={month <= monthOf(today)} onClick={() => setMonth(addMonths(month, -1))}><IconChevron size={20} dir="left" /></button>
        <b aria-live="polite">{dtf(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(Date.parse(first + 'T12:00:00Z'))}</b>
        <button type="button" aria-label="Month after" disabled={month >= addMonths(monthOf(today), 11)} onClick={() => setMonth(addMonths(month, 1))}><IconChevron size={20} dir="right" /></button>
      </div>
      <div class="skd-grid">
        {['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((x, i) => <i key={i} aria-hidden="true">{x}</i>)}
        {Array.from({ length: lead }, (_, i) => <span key={`x${i}`} />)}
        {days.map((d) => {
          const on = dates.includes(d);
          return (
            <button key={d} type="button" class={on ? 'on' : ''} disabled={d < today} aria-pressed={on} aria-label={long(d)}
              onClick={() => onChange(on ? dates.filter((x) => x !== d) : [...dates, d].sort().slice(0, 31))}>{Number(d.slice(8))}</button>
          );
        })}
      </div>
      {/* Picked days on another month's page. */}
      {dates.some((d) => monthOf(d) !== month) && <p class="skd-picked">{datesLabel(dates)}</p>}
    </div>
  );
}

export function SkiDayPage() {
  const s = useStore();
  const e = s.panel === 'ski-day' && s.me ? s.skiDayEdit : null;
  return e ? <Form key={e.id} was={e} isNew={e.isNew} /> : null;
}

const close = () => update({ panel: null, skiDayEdit: null });

function Form({ was, isNew }: { was: SkiDay; isNew: boolean }) {
  const s = useStore();
  const [resort, setResort] = useState(was.resort_id);
  const [dates, setDates] = useState(was.dates);
  const [who, setWho] = useState(was.rider_ids);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  useEscape(() => (asking ? setAsking(false) : close()), true);
  const resorts = s.resorts.filter((r) => !r.hidden || r.id === was.resort_id);
  const meId = s.me!.rider.id;
  const riders = [...s.riders.values()].sort((a, b) => (a.id === meId ? -1 : b.id === meId ? 1 : a.name.localeCompare(b.name)));
  const going = who.filter((id) => s.riders.has(id));
  const today = skiToday(resort || resorts[0]?.id || '');
  const ready = !!resort && dates.length > 0 && going.length > 0;
  const last = dates[dates.length - 1] ?? today;
  const problems = going.map((id) => driveProblem(id, last)).filter((x): x is string => !!x);
  const run = async (what: () => Promise<void>, failed: string) => {
    setBusy(true);
    setError(null);
    try { await what(); } catch { setError(failed); setBusy(false); }
  };
  return (
    <section class="en-overlay skd-page" role="dialog" aria-label="Ski day">
      <div class="en-scroll">
        <div class="en-body top skd-body">
          <div class="en-you-top">
            <button type="button" class="en-back skd-cancel" onClick={close}>Cancel</button>
            {!isNew && <button type="button" class="skd-remove" disabled={busy} onClick={() => { setError(null); setAsking(true); }}>Remove ski day</button>}
          </div>
          <div class="skd-resorts" role="group" aria-label="Mountain">
            {resorts.map((r) => <button key={r.id} type="button" class={r.id === resort ? 'on' : ''} aria-pressed={r.id === resort} onClick={() => setResort(r.id)}>{r.name}</button>)}
          </div>
          <div>
            <h2 class="skd-h">Which days</h2>
            <Calendar dates={dates} today={today} onChange={setDates} />
          </div>
          <div>
            <h2 class="skd-h">Who's going</h2>
            <p class="skd-say">The family sees how far along their drive is.</p>
            <div class="skd-who">
              {riders.map((r) => {
                const on = going.includes(r.id);
                return (
                  <button key={r.id} type="button" class={on ? 'on' : ''} aria-pressed={on} onClick={() => setWho(on ? who.filter((x) => x !== r.id) : [...who, r.id])}>
                    <span class="skd-face"><Avatar r={r} size={48} />{on && <i aria-hidden="true">✓</i>}</span>
                    <span>{r.id === meId ? 'You' : r.name}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>
      <div class="skd-foot">
        {problems.length > 0 && <div class="skd-warns">{problems.map((p) => <p key={p} class="skd-warn">{p}</p>)}</div>}
        {error && !asking && <p class="en-error" role="alert">{error}</p>}
        <button type="button" class="en-big primary" disabled={!ready || busy}
          onClick={() => void run(() => saveSkiDay({ id: was.id, resort_id: resort, dates, rider_ids: going }), 'Not saved. Check your connection and try again.')}>Save</button>
      </div>
      {asking && (
        <>
          <div class="en-scrim" onClick={() => !busy && setAsking(false)} />
          <section class="en-sheet en-confirm" role="alertdialog" aria-label="Remove ski day">
            <h2>Remove {skiDayName(was)}?</h2>
            {error && <p class="en-error" role="alert">{error}</p>}
            <button type="button" class="en-big danger" disabled={busy} onClick={() => void run(() => removeSkiDay(was.id), 'Not removed. Check your connection and try again.')}>Remove</button>
            <button type="button" class="en-big" disabled={busy} onClick={() => { setError(null); setAsking(false); }}>Keep</button>
          </section>
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- your own drive

let shown: Drive | null = null;

/** On Your day, when you drove there on a ski day. */
export function SeeYourDrive({ date }: { date: string | null }) {
  const [drive, setDrive] = useState<Drive | null>(null);
  useEffect(() => {
    let on = true;
    setDrive(null);
    if (date) api.myDrive(date).then((r) => { if (on) setDrive(r.drive ?? null); }, () => {});
    return () => { on = false; };
  }, [date]);
  if (!drive) return null;
  return <button type="button" class="en-big" onClick={() => { shown = drive; update({ panel: 'drive' }); }}>See your drive</button>;
}

export function DrivePage() {
  const s = useStore();
  const open = s.panel === 'drive' && !!shown;
  useEscape(() => update({ panel: 'you' }), open);
  return open ? <DriveMap d={shown!} /> : null;
}

function DriveMap({ d }: { d: Drive }) {
  const box = useRef<HTMLDivElement>(null);
  const refit = useRef(() => {});
  const [lost, setLost] = useState(false);
  const color = state.me?.rider.color ?? '#2368e1';
  const times = [d.left_at !== undefined && `Left ${fmt.clock(d.left_at)}`, d.back_at !== undefined && `Back ${fmt.clock(d.back_at)}`].filter(Boolean).join(' · ');
  useEffect(() => {
    const resort = state.trip?.resort.id === d.resort_id ? state.trip.resort : state.resorts.find((r) => r.id === d.resort_id);
    const pts = d.legs.flat();
    const fit = { padding: { top: 110, bottom: 60, left: 45, right: 45 }, maxZoom: 13 };
    const bounds = new maplibregl.LngLatBounds();
    for (const p of pts) bounds.extend([p.lon, p.lat]);
    const m = new maplibregl.Map({
      container: box.current!, attributionControl: false, dragRotate: false, pitchWithRotate: false, touchPitch: false, maxZoom: 15,
      style: { version: 8, glyphs: glyphsUrl(), sources: {}, layers: [{ id: 'ground', type: 'background', paint: { 'background-color': '#eef2f5' } }] },
      bounds, fitBoundsOptions: fit,
    });
    m.touchZoomRotate.disableRotation();
    m.on('load', () => {
      m.addSource('drive', { type: 'geojson', data: { type: 'FeatureCollection', features: d.legs.map((l) => ({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: l.map((p) => [p.lon, p.lat]) } })) } });
      const layout = { 'line-cap': 'round' as const, 'line-join': 'round' as const };
      m.addLayer({ id: 'drive-edge', type: 'line', source: 'drive', layout, paint: { 'line-color': '#fff', 'line-width': 9 } });
      m.addLayer({ id: 'drive', type: 'line', source: 'drive', layout, paint: { 'line-color': color, 'line-width': 5 } });
      void addRoads(m, 'drive-edge', resort?.name);
    });
    const dot = (lon: number, lat: number, cls: string) => {
      const el = document.createElement(cls === 'stop' ? 'button' : 'div');
      el.className = `skd-dot ${cls}`;
      el.style.setProperty('--c', color);
      new maplibregl.Marker({ element: el }).setLngLat([lon, lat]).addTo(m);
      return el;
    };
    const start = d.legs[0][0];
    if (d.left_at !== undefined) dot(start.lon, start.lat, 'start');
    // The mountain is where the way up ends, or the way back begins.
    const top = d.left_at !== undefined ? d.legs[0][d.legs[0].length - 1] : start;
    if (resort) dot(top.lon, top.lat, 'mountain').textContent = resort.name;
    for (const x of d.stops) {
      const el = dot(x.lon, x.lat, 'stop');
      const label = `${fmt.clock(x.start)} to ${fmt.clock(x.end)}`;
      el.setAttribute('aria-label', `Stopped ${label}`);
      el.innerHTML = `<span>Stopped ${label}</span>`;
      el.addEventListener('click', () => {
        const was = el.classList.contains('open');
        for (const o of box.current?.querySelectorAll('.skd-dot.open') ?? []) o.classList.remove('open');
        el.classList.toggle('open', !was);
        // Kept on the screen beside an edge.
        const tip = el.querySelector('span')!;
        tip.style.marginLeft = '';
        if (was) return;
        const t = tip.getBoundingClientRect(), b = box.current!.getBoundingClientRect();
        const by = Math.max(0, b.left + 8 - t.left) - Math.max(0, t.right - b.right + 8);
        if (by) tip.style.marginLeft = `${by}px`;
      });
    }
    m.on('moveend', () => setLost(!pts.some((p) => m.getBounds().contains([p.lon, p.lat]))));
    refit.current = () => m.fitBounds(bounds, fit);
    return () => m.remove();
  }, [d]);
  return (
    <section class="en-overlay skd-drive" role="dialog" aria-label="Your drive">
      <div class="skd-map" ref={box} />
      <header class="skd-head glass">
        <button type="button" class="en-back" aria-label="Back" onClick={() => update({ panel: 'you' })}><IcBack /></button>
        <div><b>Your drive</b>{times && <small>{times}</small>}</div>
      </header>
      {lost && <button type="button" class="skd-refit glass" onClick={() => refit.current()}>Back to your drive</button>}
    </section>
  );
}
