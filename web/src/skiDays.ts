// Ski days (contract 0.9.32): one person sets a mountain, the days and who is
// going, on the map of all the mountains. That morning the rider strip there
// says how far along the drive each of them is.
import { api, uuid, type GroupPhone, type SkiDay } from './api';
import { phoneNote } from './phones';
import { changed, serverNow, state, update } from './store';
import { addDays, dtf, localDate } from './time';

const HOUR_MS = 3600_000;
const zoneOf = (resortId: string) => state.resorts.find((r) => r.id === resortId)?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
/** Which day it is at a mountain. A ski day runs from 4 AM to 4 AM, so a late drive home still belongs to it. */
export const skiToday = (resortId: string, t = serverNow()) => localDate(t - 4 * HOUR_MS, zoneOf(resortId));

const resortName = (id: string) => state.resorts.find((r) => r.id === id)?.name;

/** The ones not over yet, at mountains this map knows, soonest first. */
export function upcoming(): SkiDay[] {
  return state.skiDays
    .filter((d) => resortName(d.resort_id) && d.dates[d.dates.length - 1] >= skiToday(d.resort_id))
    .sort((a, b) => next(a).localeCompare(next(b)));
}
const next = (d: SkiDay) => { const today = skiToday(d.resort_id); return d.dates.find((x) => x >= today) ?? d.dates[0]; };

export const isToday = (d: SkiDay) => d.dates.includes(skiToday(d.resort_id));
/** The ski day a rider is on today, if any. */
export const goingToday = (riderId: string) => state.skiDays.find((d) => isToday(d) && d.rider_ids.includes(riderId));

const md = (d: string, weekday = false) => dtf(undefined, { ...(weekday ? { weekday: 'short' } : {}), month: 'short', day: 'numeric', timeZone: 'UTC' }).format(Date.parse(d + 'T12:00:00Z'));

/** "Wed, Jan 6", "Jan 6 to 8", "Jan 6, Jan 8 to 9", "Jan 3 and 5 more days". */
export function datesLabel(dates: string[]): string {
  if (dates.length === 1) return md(dates[0], true);
  const spans: Array<[string, string]> = [];
  for (const x of dates) {
    const last = spans[spans.length - 1];
    if (last && addDays(last[1], 1) === x) last[1] = x; else spans.push([x, x]);
  }
  if (spans.length > 2) return `${md(dates[0])} and ${dates.length - 1} more days`;
  return spans.map(([a, b]) => (a === b ? md(a) : `${md(a)} to ${a.slice(0, 7) === b.slice(0, 7) ? Number(b.slice(8)) : md(b)}`)).join(', ');
}

export function daysLabel(d: Pick<SkiDay, 'dates' | 'resort_id'>): string {
  return d.dates.length === 1 && d.dates[0] === skiToday(d.resort_id) ? 'Today' : datesLabel(d.dates);
}

/** Looking at the mountains, or around one, with nobody skiing: there is no day on the map. */
export const noDay = () => state.mountains || (!state.trip && !!state.lookResort);

export const skiDayName = (d: SkiDay) => `${resortName(d.resort_id) ?? 'the mountain'}, ${daysLabel(d)}`;

export function openSkiDay(d?: SkiDay) {
  if (!state.me) return;
  update({ panel: 'ski-day', skiDayEdit: d ? { ...d, isNew: false } : { id: uuid(), resort_id: '', dates: [], rider_ids: [], isNew: true } });
  void loadPhones();
}

export function setSkiDays(list: SkiDay[]) {
  state.skiDays = list;
  if (list.some(isToday)) void loadPhones();
  changed();
}

export async function saveSkiDay(d: SkiDay): Promise<void> {
  const s = await api.putSkiDay(d);
  setSkiDays([...state.skiDays.filter((x) => x.id !== s.id), s]);
  update({ panel: null, skiDayEdit: null });
}

export async function removeSkiDay(id: string): Promise<void> {
  // Already removed by someone else is removed.
  await api.removeSkiDay(id).catch((e) => { if ((e as { status?: number }).status !== 404) throw e; });
  setSkiDays(state.skiDays.filter((x) => x.id !== id));
  update({ panel: null, skiDayEdit: null });
}

// ---------------------------------------------------------------- phones

let phones: Map<string, GroupPhone> | null = null;
let loadedAt = 0;
async function loadPhones() {
  if (!state.me || Date.now() - loadedAt < 30_000) return;
  loadedAt = Date.now();
  try {
    phones = new Map((await api.groupPhones()).phones.map((p) => [p.rider_id, p]));
    changed();
  } catch { /* asked again in a while */ }
}

/** Why this rider's drive would not show on `date`, and what to do. Null when it will (or nobody knows yet). */
export function driveProblem(riderId: string, date: string): string | null {
  // Asked for when the ski day arrives, unless who I am wasn't known yet.
  if (!phones) { void loadPhones(); return null; }
  const me = riderId === state.me?.rider.id;
  const who = me ? 'Your' : `${state.riders.get(riderId)?.name ?? 'Their'}'s`;
  const p = phones.get(riderId);
  if (!p) return `${who} drive won't show. ${me ? 'You need' : 'They need'} the Hesh app on ${me ? 'your' : 'their'} phone.`;
  // Notifications don't matter to the drive.
  const seen = { ...p, problems: p.problems.filter((x) => x !== 'notifications_off') };
  // An iPhone whose Hesh runs out before that day.
  const over = p.works_until !== undefined && localDate(p.works_until, Intl.DateTimeFormat().resolvedOptions().timeZone) <= date;
  const note = phoneNote({ ...seen, works_until: over ? p.works_until : undefined }, over ? Math.max(serverNow(), p.works_until!) : serverNow());
  if (!note) return null;
  const fix = me ? note.fix.replace(/\btheir\b/g, 'your') : note.fix;
  return `${who} drive won't show yet. ${fix}`;
}
