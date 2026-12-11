// Photos and videos a rider adds by hand from Your day: a video from another
// camera, say, which the phone apps leave alone. Picking reads what each
// file says about when it was filmed and settles on the time that fits the
// rider's day; adding sends a still first (it's on the map right away), then
// the file itself in pieces, for as long as it takes.
//
// What was started is remembered on this device, so when the app closes
// partway, picking the same video again carries on where it stopped.
import { HttpError, sendJson, uuid, type Day, type Trip, getJson } from './api';
import { getToken } from './auth';
import type { components } from './generated/api';
import { readInfo, stillOf, type Still, type TimeGuess } from './mediaInfo';
import { Sha256, sha256File } from './sha256';
import { serverNow, state, toast, update } from './store';
import { localDate, zonedMs } from './time';

type S = components['schemas'];
type Upload = S['MediaUpload'];
type Body = S['MediaCreate'];

// ---------------------------------------------------------------- remembered

/** One added file, kept on this device: which item it became and whether it all got there. */
interface Saved { key: string; riderId: string; body: Body; started: number; done: boolean }

const STORE = 'corduroy.added';
const KEEP_MS = 30 * 86_400_000;

function saved(): Saved[] {
  try {
    const all = JSON.parse(localStorage.getItem(STORE) ?? '[]') as Saved[];
    return all.filter((x) => x.riderId === state.me?.rider.id && Date.now() - x.started < KEEP_MS);
  } catch { return []; }
}
function remember(s: Saved) {
  try { localStorage.setItem(STORE, JSON.stringify([...saved().filter((x) => x.key !== s.key), s])); } catch { /* storage off: only picking up again is lost */ }
}
function forget(key: string) {
  try { localStorage.setItem(STORE, JSON.stringify(saved().filter((x) => x.key !== key))); } catch { /* same */ }
}

/** The same file picked twice gives the same key, whatever the phone calls it. */
async function keyOf(f: File): Promise<string> {
  const MB = 1024 * 1024;
  const s = new Sha256();
  s.update(new Uint8Array(await f.slice(0, MB).arrayBuffer()));
  if (f.size > MB) s.update(new Uint8Array(await f.slice(Math.max(MB, f.size - MB)).arrayBuffer()));
  return `${f.size}-${s.hex()}`;
}

/** Added earlier and cut off before it all got there, and not being sent now. */
export function unfinished(): Saved[] {
  return saved().filter((x) => !x.done && !sending.has(x.key));
}

/** Give up on the ones that were cut off: their stills leave the map too. */
export async function removeUnfinished() {
  const cut = unfinished();
  try {
    for (const s of cut) {
      await sendJson('DELETE', `/api/media/${encodeURIComponent(s.body.id)}`).catch((e) => { if (!(e instanceof HttpError && e.status === 404)) throw e; });
      state.media.delete(s.body.id);
      forget(s.key);
    }
  } catch { toast(`Couldn't remove the ${cut[0].body.kind}. Try again in a moment.`); }
  update({});
}

// ---------------------------------------------------------------- when

export interface RideDay { trip: Trip; date: string }

/** Every day someone in the group rode, newest first. */
export function rideDays(): RideDay[] {
  return state.trips.flatMap((trip) => trip.days.map((date) => ({ trip, date }))).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

const SPAN_MS = 10 * 60_000, NEAR_MS = 2 * 60_000;
/** Whether the rider's track says where they were at `t` (the server's own rule, media.ts fromTrack). */
export function onTrack(t: number, track: number[]): boolean {
  let lo = 0, hi = track.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (track[m] < t) lo = m + 1; else hi = m; }
  const before = lo > 0 ? t - track[lo - 1] : Infinity, after = lo < track.length ? track[lo] - t : Infinity;
  return (before <= SPAN_MS && after <= SPAN_MS) || Math.min(before, after) <= NEAR_MS;
}

const tracks = new Map<string, Promise<number[] | null>>();
/** The times of the rider's own track that day; null when it couldn't be loaded. */
export function trackTimes(d: RideDay): Promise<number[] | null> {
  const id = state.me!.rider.id, key = `${d.trip.id}|${d.date}|${id}`;
  let p = tracks.get(key);
  if (!p) {
    p = getJson<Day>(`/api/trips/${encodeURIComponent(d.trip.id)}/days/${d.date}?rider=${encodeURIComponent(id)}`)
      .then((r) => r.tracks.find((x) => x.rider_id === id)?.t ?? [], () => null);
    tracks.set(key, p);
  }
  return p;
}

interface When { day: RideDay; t: number }

function resolve(g: TimeGuess, days: RideDay[]): When | null {
  for (const day of days) {
    const tz = day.trip.resort.timezone;
    if ('at' in g) { if (localDate(g.at, tz) === day.date) return { day, t: g.at }; continue; }
    if (g.wall.slice(0, 10) !== day.date) continue;
    const [h, m, s] = g.wall.slice(11).split(':').map(Number);
    return { day, t: zonedMs(day.date, h, m, tz) + (s || 0) * 1000 };
  }
  return null;
}

/** The first time found that falls where the rider has a track; else the first on any ride day. */
async function settle(times: TimeGuess[], days: RideDay[]): Promise<When | null> {
  const now = serverNow();
  // "Just now" is when the phone made this copy, not when it was filmed.
  const all = times.filter((g) => !('at' in g) || g.at < now - 2 * 60_000)
    .map((g) => resolve(g, days)).filter((w): w is When => !!w && w.t <= now);
  for (const w of all) {
    const track = await trackTimes(w.day);
    if (track && onTrack(w.t, track)) return w;
  }
  return all[0] ?? null;
}

// ---------------------------------------------------------------- picking

export interface Pick {
  file: File;
  key: string;
  kind: 'photo' | 'video';
  still: Still;
  stillUrl: string;
  day: RideDay;
  /** Null: the file doesn't say, the rider has to. */
  t: number | null;
  lat?: number;
  lon?: number;
  /** Added before, all of it. */
  already: number | null;
}

/** The files being looked over on the Add page. */
export let picks: Pick[] = [];

export function clearPicks() {
  for (const p of picks) URL.revokeObjectURL(p.stillUrl);
  picks = [];
}

export function canAddMedia(): boolean {
  return !!state.me && state.trips.some((t) => t.days.length);
}

/** Read the picked files and open the Add page. */
export async function pickFiles(files: File[]) {
  if (!files.length) return;
  if (files.some((f) => /\.ins[vp]$/i.test(f.name))) {
    toast('Hesh can\'t play 360 files straight from the camera. Save it as a normal video in the Insta360 app, then add that one.', 9000);
    files = files.filter((f) => !/\.ins[vp]$/i.test(f.name));
  } else if (files.some((f) => !isMedia(f))) toast('Pick a photo or a video.');
  files = files.filter(isMedia);
  if (!files.length) return;
  clearPicks();
  tracks.clear();
  const days = rideDays();
  const shown = days.find((d) => d.date === state.date && d.trip.id === state.trip?.id) ?? days[0];
  const out: Pick[] = [];
  try {
    for (const file of files) {
      const [info, key] = [await readInfo(file), await keyOf(file)];
      if (out.some((p) => p.key === key) || sending.has(key)) continue;
      const still = await stillOf(file, info.kind);
      const before = saved().find((x) => x.key === key);
      const when = before ? resolve({ at: before.body.taken_at }, days) : await settle(info.times, days);
      out.push({
        file, key, kind: info.kind, still, stillUrl: URL.createObjectURL(still.blob), day: when?.day ?? shown, t: when?.t ?? null,
        lat: info.lat, lon: info.lon, already: before?.done ? before.body.taken_at : null,
      });
    }
  } catch (e) {
    console.warn('add media', e);
    toast("Couldn't open that one. Try picking it again.");
  }
  if (!out.length) return;
  picks = out;
  update({ panel: 'add-media' });
}

const isMedia = (f: File) => /^(image|video)\//.test(f.type) || (!f.type && /\.(mp4|mov|m4v|webm|3gp|jpe?g|png|heic|webp)$/i.test(f.name));

// ---------------------------------------------------------------- sending

/** What is on its way, for Your day. */
export interface Adding { n: number; of: number; kind: 'photo' | 'video'; /** 0 to 1; null while the file is being read. */ part: number | null; waiting: boolean }

const sending = new Set<string>();
let queue: Job[] = [];
let running = false;
let finished = 0;
interface Job { pick: Pick; t: number; rec?: Saved }

const PIECE = 4 * 1024 * 1024;

function show(p: Partial<Adding>) {
  const base = state.adding ?? { n: 1, of: 1, kind: 'video' as const, part: null, waiting: false };
  update({ adding: { ...base, ...p } });
}

/** Send everything on the Add page that has a time. Returns at once. */
export function addPicked() {
  const jobs = picks.filter((p) => p.t !== null && p.t !== p.already).map((pick): Job => ({ pick, t: pick.t! }));
  for (const j of jobs) sending.add(j.pick.key);
  queue.push(...jobs);
  clearPicks();
  if (!running && queue.length) void run();
}

/** Wait a while, or until the phone is back online or the page is looked at again. */
function pause(ms: number): Promise<void> {
  return new Promise((res) => {
    const done = () => { clearTimeout(t); window.removeEventListener('online', done); document.removeEventListener('visibilitychange', done); res(); };
    const t = window.setTimeout(done, ms);
    window.addEventListener('online', done);
    document.addEventListener('visibilitychange', done);
  });
}

/** Try until it goes through. Only a plain "no" from the server comes back as an error. */
async function persist<T>(fn: () => Promise<T>): Promise<T> {
  for (let ms = 1000; ; ms = Math.min(30_000, ms * 2)) {
    try {
      const r = await fn();
      if (state.adding?.waiting) show({ waiting: false });
      return r;
    } catch (e) {
      const no = e instanceof HttpError && e.status !== 408 && e.status !== 429 && (e.status < 500 || e.status === 507);
      const unreadable = e instanceof DOMException && e.name === 'NotReadableError';
      if (no || unreadable) throw e;
      if (ms > 1000) show({ waiting: true });
      await pause(ms);
    }
  }
}

const register = (body: Body) => persist(() => sendJson<Upload>('POST', '/api/media', body));

/** One variant, from wherever the server has got to. */
async function send(id: string, variant: 'preview' | 'original', blob: Blob, from: number, onSent?: (n: number) => void) {
  const size = Math.min(PIECE, state.tunables?.max_chunk_bytes ?? PIECE);
  let offset = from, moved = 0;
  while (offset < blob.size) {
    onSent?.(offset);
    offset = await persist(async () => {
      // Read first: a file the phone no longer lets us read is not a lost connection.
      const part = await blob.slice(offset, offset + size).arrayBuffer();
      const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream', 'Upload-Offset': String(offset) };
      const token = getToken();
      if (token) headers.Authorization = `Bearer ${token}`;
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), 180_000);
      try {
        const res = await fetch(`/api/media/${encodeURIComponent(id)}/${variant}`, { method: 'PATCH', headers, body: part, signal: stop.signal });
        const next = Number(res.headers.get('Upload-Offset') ?? NaN);
        if (res.ok) return isFinite(next) && next > offset ? next : offset + part.byteLength;
        // The server has another count (an answer got lost on the way): go on from there.
        if (res.status === 409 && isFinite(next) && ++moved < 50) return next;
        throw new HttpError(res.status);
      } finally { clearTimeout(timer); }
    });
  }
  onSent?.(blob.size);
}

/** Register it and send the still, which puts it on the map. */
async function first(job: Job) {
  const { pick, t } = job;
  const before = saved().find((x) => x.key === pick.key);
  if (before && before.body.taken_at === t) {
    try {
      const up = await register(before.body);
      if (up.preview.complete) {
        job.rec = { ...before, done: !!up.original?.complete };
        remember(job.rec);
        return;
      }
    } catch (e) { if (!(e instanceof HttpError)) throw e; /* gone since: start over */ }
  }
  const body: Body = {
    id: uuid(), kind: pick.kind, taken_at: t, lat: pick.lat, lon: pick.lon,
    width: pick.still.width, height: pick.still.height, duration_ms: pick.still.durationMs, file_name: pick.file.name || undefined,
    preview: { bytes: pick.still.blob.size, mime: 'image/jpeg', sha256: await sha256File(pick.still.blob) },
  };
  const up = await register(body);
  job.rec = { key: pick.key, riderId: state.me!.rider.id, body, started: Date.now(), done: false };
  remember(job.rec);
  await send(body.id, 'preview', pick.still.blob, up.preview.offset);
  // Added again with another time: this one takes the old one's place.
  if (before) {
    await persist(() => sendJson('DELETE', `/api/media/${encodeURIComponent(before.body.id)}`)).catch(() => {});
    state.media.delete(before.body.id);
  }
}

/** The file itself. */
async function rest(job: Job) {
  const { pick } = job;
  const rec = job.rec!;
  if (rec.done) return;
  if (!rec.body.original) {
    const original = { bytes: pick.file.size, mime: pick.file.type || (pick.kind === 'video' ? 'video/mp4' : 'image/jpeg'), sha256: await sha256File(pick.file) };
    rec.body = { ...rec.body, original };
  }
  const up = await register(rec.body);
  remember(rec);
  for (let again = false; ; again = true) {
    try {
      await send(rec.body.id, 'original', pick.file, again ? 0 : up.original?.offset ?? 0, (n) => show({ part: n / pick.file.size }));
      break;
    } catch (e) {
      // It arrived damaged and the server starts it over: once more, then give up.
      if (again || !(e instanceof HttpError && e.status === 422)) throw e;
    }
  }
  remember({ ...rec, done: true });
}

function whyNot(e: unknown, kind: 'photo' | 'video'): string {
  if (e instanceof HttpError) {
    if (e.status === 422 && e.code === 'outside_trip') return `Nobody was skiing that day, so the ${kind} wasn't added. Add it again and pick another day.`;
    if (e.status === 507) return `There's no room for that ${kind} right now. Try again later.`;
    if (e.status === 401) return 'This phone needs to join again.';
  }
  return `Couldn't add the ${kind}. Pick it again to try once more.`;
}

async function run() {
  running = true;
  finished = 0;
  let good = 0;
  let last: 'photo' | 'video' = 'video';
  try {
    while (queue.length) {
      // Stills first, so all of them are on the map before the long part starts.
      const fresh = queue.find((j) => !j.rec);
      const job = fresh ?? queue[0];
      const kind = job.pick.kind;
      show({ n: finished + 1, of: finished + queue.length, kind, part: null, waiting: false });
      try {
        if (fresh) { await first(job); continue; }
        await rest(job);
        good++;
        last = kind;
      } catch (e) {
        console.warn('add media', e);
        toast(whyNot(e, kind), 9000);
      }
      queue = queue.filter((j) => j !== job);
      sending.delete(job.pick.key);
      finished++;
    }
  } finally {
    running = false;
    update({ adding: null });
  }
  if (good) toast(good === 2 ? 'Both added.' : good > 1 ? `All ${good} added.` : last === 'video' ? 'Video added.' : 'Photo added.');
}
