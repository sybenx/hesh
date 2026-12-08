// Runs and lifts (RunsLifts): the resort's run and lift status as last
// shared, lifts or runs, from the map menu or a run's card.
import { useState } from 'preact/hooks';
import { openStatusPage } from '../live';
import { baseFeature } from '../map/status';
import { DIFFICULTY_COLOR } from '../map/style';
import { state, update } from '../store';
import { useEscape, useStore } from './common';
import { fmt } from './format';
import { IconClose, IconLift, IconSearch } from './icons';

// The status page's difficulty words to the map's trail marks.
const DIFF: Record<string, { color: string; shape: 'dot' | 'sq' | 'dia'; double?: boolean }> = {
  green: { color: DIFFICULTY_COLOR.easy, shape: 'dot' },
  blue: { color: DIFFICULTY_COLOR.intermediate, shape: 'sq' },
  black: { color: DIFFICULTY_COLOR.advanced, shape: 'dia' },
  double_black: { color: DIFFICULTY_COLOR.expert, shape: 'dia', double: true },
  extreme: { color: DIFFICULTY_COLOR.extreme, shape: 'dia', double: true },
  park: { color: DIFFICULTY_COLOR.freeride, shape: 'sq' },
};

/** "12:30" from the status page's HH:MM, in the viewer's clock style. */
function hhmm(v: string | undefined): string | null {
  const m = v && /^(\d{2}):(\d{2})$/.exec(v);
  if (!m) return null;
  const d = new Date(2000, 0, 1, Number(m[1]), Number(m[2]));
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/** The word on a lift's pill: Open, On hold, Opens 10:30 AM, Closed. */
export function liftWord(status: string | null | undefined, opens?: string): { text: string; cls: string } {
  switch (status) {
    case 'open': return { text: 'Open', cls: 'st-open' };
    case 'hold': return { text: 'On hold', cls: 'st-hold' };
    case 'scheduled': { const t = hhmm(opens); return { text: t ? `Opens ${t}` : 'Opens later', cls: 'st-scheduled' }; }
    case 'closed': return { text: 'Closed', cls: 'st-closed' };
    default: return { text: 'Not known', cls: '' };
  }
}

// How a list is ordered, remembered on this device for each tab.
type Sort = 'open' | 'az' | 'area' | 'easy' | 'hard';
const SORTS: Record<'lifts' | 'runs', { id: Sort; label: string }[]> = {
  lifts: [{ id: 'open', label: 'Open first' }, { id: 'az', label: 'A to Z' }, { id: 'area', label: 'By area' }],
  runs: [{ id: 'area', label: 'By area' }, { id: 'open', label: 'Open first' }, { id: 'az', label: 'A to Z' }, { id: 'easy', label: 'Easiest' }, { id: 'hard', label: 'Hardest' }],
};
const SORT_KEY = 'corduroy.statusSort';

function savedSorts(): Record<'lifts' | 'runs', Sort> {
  const out: Record<'lifts' | 'runs', Sort> = { lifts: 'open', runs: 'area' };
  try {
    const v = JSON.parse(localStorage.getItem(SORT_KEY) ?? '{}');
    for (const t of ['lifts', 'runs'] as const) if (SORTS[t].some((o) => o.id === v?.[t])) out[t] = v[t];
  } catch { /* fine */ }
  return out;
}

// Open, then what opens later today, then closed.
const LIFT_RANK: Record<string, number> = { open: 0, hold: 1, scheduled: 2, closed: 3 };
const liftRank = (s: string | null | undefined) => LIFT_RANK[s ?? ''] ?? 4;
const RUN_RANK: Record<string, number> = { green: 0, blue: 1, black: 2, double_black: 3, extreme: 4, park: 5 };
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, undefined, { numeric: true });

/** Splits a list into named areas, A to Z, or one unnamed group. */
function grouped<T extends { area?: string }>(items: T[], byArea: boolean, other: string): [string, T[]][] {
  if (!byArea) return [['', items]];
  const areas = new Map<string, T[]>();
  for (const it of items) {
    const a = it.area || other;
    (areas.get(a) ?? areas.set(a, []).get(a)!).push(it);
  }
  const list = [...areas.entries()].sort((a, b) => Number(a[0] === other) - Number(b[0] === other) || a[0].localeCompare(b[0]));
  return list.length > 1 ? list : [['', items]];
}

/** Lowercase words without accents or punctuation: "Ridge Gondola #7" -> "ridge gondola 7". */
const plain = (v: string) => v.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Every typed word appears in the name or the area, in any order. */
function matches(item: { name: string; area?: string }, words: string[]): boolean {
  if (!words.length) return true;
  const hay = plain(item.name + ' ' + (item.area ?? ''));
  return words.every((w) => hay.includes(w));
}

/**
 * The map's own name for an entry of the resort's list that stands for one
 * run or lift on the map by itself ("Kestrel" for "Kestrel - Upper"), so the
 * list and the map say the same. Entries sharing one (a run in two parts)
 * keep the resort's names, which tell them apart.
 */
function asOnTheMap<T extends { name: string; osm_ids: string[] }>(list: T[], kind: 'run' | 'lift'): T[] {
  const uses = new Map<string, number>();
  for (const x of list) for (const id of x.osm_ids) uses.set(id, (uses.get(id) ?? 0) + 1);
  return list.map((x) => {
    if (x.osm_ids.length !== 1 || uses.get(x.osm_ids[0]) !== 1) return x;
    const n = baseFeature(kind, x.osm_ids[0])?.properties?.name;
    return typeof n === 'string' && n.trim() ? { ...x, name: n } : x;
  });
}

export function statusUrl(): string | null {
  const id = state.pkg?.resort.id;
  return state.pkg?.resort.status_url ?? state.resorts.find((r) => r.id === id)?.status_url ?? state.trip?.resort.status_url ?? null;
}

export function RunsLifts() {
  const s = useStore();
  const [tab, setTab] = useState<'lifts' | 'runs'>('lifts');
  const [sorts, setSorts] = useState(savedSorts);
  const sort = sorts[tab];
  const pickSort = (v: Sort) => {
    const next = { ...sorts, [tab]: v };
    setSorts(next);
    try { localStorage.setItem(SORT_KEY, JSON.stringify(next)); } catch { /* fine */ }
  };
  const open = s.panel === 'status';
  const [query, setQuery] = useState('');
  const close = () => { setQuery(''); update({ panel: null }); };
  useEscape(close, open);
  if (!open) return null;
  const st = s.resortStatus && s.resortStatus.resort_id === s.pkg?.resort.id ? s.resortStatus : null;
  const url = statusUrl();
  const resort = s.pkg?.resort.name ?? '';
  const by = st?.shared_by ? s.riders.get(st.shared_by)?.name : null;
  const head = (
    <header class="dialog-head">
      <div class="grow-col">
        <h2>Runs and lifts</h2>
        {st && <small>{resort} · updated {fmt.ago(st.source_time)}{by ? ` by ${by}` : ''}</small>}
      </div>
      <button class="icon-btn" aria-label="Close" onClick={close}><IconClose size={18} /></button>
    </header>
  );
  if (!st) {
    return (
      <>
        <div class="scrim" onClick={close} />
        <section class="dialog glass runs-lifts" role="dialog" aria-label="Runs and lifts">
          {head}
          <div class="dialog-body">
            <p>Nobody has shared what's open at {resort || 'this mountain'} today.</p>
            {url && s.pkg && <button class="btn primary wide" onClick={() => openStatusPage(s.pkg!.resort.id, url)}>Open the resort's page</button>}
          </div>
        </section>
      </>
    );
  }
  const runsOpen = st.runs.filter((r) => r.open).length;
  const liftsOpen = st.lifts.filter((l) => l.status === 'open').length;
  const liftOrder = (a: typeof st.lifts[number], b: typeof st.lifts[number]) =>
    sort === 'az' ? byName(a, b) : liftRank(a.status) - liftRank(b.status) || byName(a, b);
  const runOrder = (a: typeof st.runs[number], b: typeof st.runs[number]) => {
    const open = Number(b.open) - Number(a.open);
    const diff = (r: typeof a) => RUN_RANK[r.difficulty ?? ''] ?? 9;
    if (sort === 'az') return byName(a, b);
    if (sort === 'easy') return diff(a) - diff(b) || open || byName(a, b);
    // Hardest: extreme down to green, then park and unrated runs.
    const hard = (r: typeof a) => (diff(r) <= 4 ? 4 - diff(r) : diff(r));
    if (sort === 'hard') return hard(a) - hard(b) || open || byName(a, b);
    return open || byName(a, b);
  };
  const words = plain(query).split(' ').filter(Boolean);
  const lifts = asOnTheMap(st.lifts, 'lift').filter((l) => matches(l, words));
  const runs = asOnTheMap(st.runs, 'run').filter((r) => matches(r, words));
  const liftGroups = grouped(lifts.sort(liftOrder), sort === 'area', 'Other lifts');
  const runGroups = grouped(runs.sort(runOrder), sort === 'area', 'Other runs');
  const none = (tab === 'lifts' ? lifts : runs).length === 0;
  return (
    <>
      <div class="scrim" onClick={close} />
      <section class={`dialog glass runs-lifts${query ? ' is-searching' : ''}`} role="dialog" aria-label="Runs and lifts">
        {head}
        <div class="dialog-body">
          <p class="status-sum"><b>{runsOpen} of {st.runs.length} runs</b> and <b>{liftsOpen} of {st.lifts.length} lifts</b> open</p>
          <div class="seg-toggle" role="tablist">
            <button role="tab" aria-selected={tab === 'lifts'} class={tab === 'lifts' ? 'on' : ''} onClick={() => setTab('lifts')}>Lifts</button>
            <button role="tab" aria-selected={tab === 'runs'} class={tab === 'runs' ? 'on' : ''} onClick={() => setTab('runs')}>Runs</button>
          </div>
          <label class="list-search">
            <IconSearch size={18} />
            <input type="search" value={query} placeholder={tab === 'lifts' ? 'Find a lift' : 'Find a run'} aria-label={tab === 'lifts' ? 'Find a lift' : 'Find a run'}
              autoComplete="off" autoCorrect="off" spellcheck={false} enterKeyHint="search"
              onInput={(e) => setQuery((e.currentTarget as HTMLInputElement).value)}
              onKeyDown={(e) => { if (e.key === 'Enter') (e.currentTarget as HTMLInputElement).blur(); }} />
            {query && <button type="button" class="list-search-clear" aria-label="Clear" onClick={() => setQuery('')}><IconClose size={14} /></button>}
          </label>
          <div class="sort-row" role="radiogroup" aria-label="Sort">
            {SORTS[tab].map((o) => (
              <button key={o.id} role="radio" aria-checked={sort === o.id} class={sort === o.id ? 'on' : ''} onClick={() => pickSort(o.id)}>{o.label}</button>
            ))}
          </div>
          {none && <p class="list-none">No {tab} match "{query.trim()}".</p>}
          {none ? null : tab === 'lifts' ? liftGroups.map(([area, lifts]) => (
            <div class="field" key={'l' + area}>
              {area && <span class="label">{area}</span>}
              <ul class="list status-list">
                {lifts.map((l) => {
                  const w = liftWord(l.status, l.opens);
                  return (
                    <li key={'l' + l.name} class={l.status === 'closed' ? 'is-closed' : ''}>
                      <span class="diff-slot lift-ico"><IconLift size={18} /></span>
                      <div class="list-main"><b>{l.name}</b></div>
                      <span class={`st ${w.cls}`}>{w.text}</span>
                    </li>
                  );
                })}
              </ul>
            </div>
          )) : runGroups.map(([area, runs]) => (
            <div class="field" key={'r' + area}>
              {area && <span class="label">{area}</span>}
              <ul class="list status-list">
                {runs.map((r) => {
                  const d = r.difficulty ? DIFF[r.difficulty] : undefined;
                  return (
                    <li key={'r' + r.name} class={r.open ? '' : 'is-closed'}>
                      <span class="diff-slot"><i class={`diff diff-${d?.shape ?? 'dot'}${d?.double ? ' double' : ''}`} style={{ '--c': d?.color ?? '#8a929e' } as never} /></span>
                      <div class="list-main"><b>{r.name}</b>{r.groomed && r.open && <small class="groomed">Groomed</small>}</div>
                      <span class={`st ${r.open ? 'st-open' : 'st-closed'}`}>{r.open ? 'Open' : 'Closed'}</span>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
          {url && s.pkg && <button class="btn wide" onClick={() => openStatusPage(s.pkg!.resort.id, url)}>Open the resort's page</button>}
        </div>
      </section>
    </>
  );
}
