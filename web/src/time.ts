// Dates and times in the resort's zone.

const formatters = new Map<string, Intl.DateTimeFormat>();
/** A shared date formatter. Building one costs far more than using it, and
 *  clocks are drawn many times a frame while the replay plays. Throws, like
 *  the constructor, for a zone the browser doesn't know. */
export function dtf(locale: string | undefined, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${locale ?? ''}|${JSON.stringify(opts)}`;
  let f = formatters.get(key);
  if (!f) { f = new Intl.DateTimeFormat(locale, opts); formatters.set(key, f); }
  return f;
}

export function localDate(ms: number, tz: string): string {
  try {
    return dtf('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

export function addDays(date: string, n: number): string {
  const d = new Date(date + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** UTC ms of a local wall time (date, hh:mm) in the zone. */
export function zonedMs(date: string, hh: number, mm: number, tz: string): number {
  const guess = Date.parse(`${date}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00Z`);
  try {
    const parts = dtf('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }).formatToParts(guess);
    const g = Object.fromEntries(parts.map((x) => [x.type, x.value]));
    const asLocal = Date.parse(`${g.year}-${g.month}-${g.day}T${g.hour === '24' ? '00' : g.hour}:${g.minute}:00Z`);
    return guess + (guess - asLocal);
  } catch {
    return guess;
  }
}

/** Trip dates from start to end (inclusive), never past `today`. */
export function tripDays(start: string, end: string, today: string): string[] {
  const out: string[] = [];
  const last = end < today ? end : today;
  for (let d = start; d <= last && out.length < 60; d = addDays(d, 1)) out.push(d);
  return out;
}

export function dayName(date: string, today: string | null, style: 'short' | 'long' = 'short'): string {
  if (date === today) return 'Today';
  if (today && date === addDays(today, -1)) return 'Yesterday';
  return dtf(undefined, style === 'long'
    ? { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' }
    : { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(Date.parse(date + 'T12:00:00Z'));
}

const md = (d: string, o: Intl.DateTimeFormatOptions) => dtf(undefined, { ...o, timeZone: 'UTC' }).format(Date.parse(d + 'T12:00:00Z'));

/** "Dec 7 to 12", "Dec 28 to Jan 3", "Dec 7"; the year only when it isn't this one. */
export function rangeLabel(start: string, end: string, today?: string | null): string {
  const year = (today ?? new Date().toISOString().slice(0, 10)).slice(0, 4);
  const otherYear = start.slice(0, 4) !== year || end.slice(0, 4) !== year;
  const crossYear = start.slice(0, 4) !== end.slice(0, 4);
  if (start === end) return md(start, { month: 'short', day: 'numeric', ...(otherYear ? { year: 'numeric' } : {}) });
  const a = md(start, { month: 'short', day: 'numeric', ...(crossYear ? { year: 'numeric' } : {}) });
  const b = start.slice(0, 7) === end.slice(0, 7) ? md(end, { day: 'numeric' }) : md(end, { month: 'short', day: 'numeric' });
  return `${a} to ${b}${otherYear ? `, ${end.slice(0, 4)}` : ''}`;
}

export function minutes(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}
