// Thin typed wrappers over the endpoints the map uses.
import type { components } from './generated/api';
import { getToken } from './auth';

type S = components['schemas'];
export type Rider = S['Rider'];
export type Trip = S['Trip'];
export type Day = S['Day'];
export type Track = S['Track'];
export type LastSeen = S['LastSeen'];
export type DayStats = S['DayStats'];
export type Segment = S['Segment'];
export type Event = S['Event'];
export type Media = S['Media'];
export type Message = S['Message'];
export type Me = S['Me'];
export type StreamEvent = S['StreamEvent'];
export type ResortPackage = S['ResortPackage'];
export type Group = S['Group'];
export type JoinScreen = S['JoinScreen'];
export type JoinRequest = S['JoinRequest'];
export type JoinResponse = S['JoinResponse'];
export type ApiErrorBody = S['Error'];
export type ResortSummary = S['ResortSummary'];
export type GroupPhone = S['GroupPhone'];
export type ResortStatus = S['ResortStatus'];
export type Moment = S['Moment'];
export type Note = S['Note'];
export type Spot = S['Spot'];
export type SkiDay = S['SkiDay'];
export type Drive = S['Drive'];
export type RiderLevel = S['RiderLevel'];

/** Optional `?group=<id>` on the page URL is passed through to group-scoped reads. */
export const groupId: string | null = new URLSearchParams(location.search).get('group');

export function withGroup(path: string): string {
  if (!groupId) return path;
  return path + (path.includes('?') ? '&' : '?') + 'group=' + encodeURIComponent(groupId);
}

export class HttpError extends Error {
  constructor(public status: number, public code?: string, public retryAfter?: number, public serverMessage?: string) {
    super(`HTTP ${status}${code ? ' ' + code : ''}`);
  }
}

async function fail(res: Response): Promise<never> {
  let code: string | undefined;
  let message: string | undefined;
  try { const b = await res.json(); code = b.error; message = typeof b.message === 'string' ? b.message : undefined; } catch { /* not json */ }
  throw new HttpError(res.status, code, Number(res.headers.get('Retry-After')) || undefined, message);
}

export async function getJson<T>(path: string, opts: { auth?: boolean } = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  const token = opts.auth === false ? null : getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(path, { headers });
  if (!res.ok) {
    // A token the server no longer knows should not block reads, which are open.
    if (res.status === 401 && token) return getJson<T>(path, { auth: false });
    return fail(res);
  }
  return res.json() as Promise<T>;
}

export async function sendJson<T>(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown, opts: { auth?: boolean } = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const token = opts.auth === false ? null : getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!res.ok) return fail(res);
  if (res.status === 204 || res.headers.get('Content-Length') === '0') return undefined as T;
  return res.json() as Promise<T>;
}

/** Send raw bytes (a picture, a watch file) with the rider's token. */
export async function sendBytes<T>(method: 'POST' | 'PUT', path: string, body: Blob, type: string): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json', 'Content-Type': type };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(path, { method, headers, body });
  if (!res.ok) return fail(res);
  return res.json() as Promise<T>;
}

export const api = {
  trips: () => getJson<{ trips: Trip[] }>(withGroup('/api/trips')),
  resorts: () => getJson<{ resorts: ResortSummary[] }>('/api/resorts'),
  resortStatus: (id: string) => getJson<S['ResortStatus']>(`/api/resorts/${encodeURIComponent(id)}/status`),
  group: () => getJson<Group>(withGroup('/api/group')),
  me: () => getJson<Me>('/api/me'),
  // Scan to sign in (contract 0.9.4).
  startLink: () => sendJson<S['LinkStart']>('POST', '/api/link', undefined, { auth: false }),
  checkLink: (code: string, secret: string) => sendJson<S['LinkStatus']>('POST', `/api/link/${encodeURIComponent(code)}/check`, { secret }, { auth: false }),
  approveLink: (code: string) => sendJson<void>('POST', `/api/link/${encodeURIComponent(code)}/approve`),
  updateMe: (u: S['RiderUpdate']) => sendJson<Rider>('PATCH', '/api/me', u),
  putAvatar: (img: Blob) => sendBytes<Rider>('PUT', '/api/me/avatar', img, img.type || 'image/jpeg'),
  deleteAvatar: () => sendJson<void>('DELETE', '/api/me/avatar'),
  // Organizers (contract 0.6)
  groupPhones: () => getJson<{ phones: GroupPhone[] }>('/api/group/phones'),
  updateGroup: (u: { name?: string; code?: string }) => sendJson<Group>('PATCH', withGroup('/api/group'), u),
  setOrganizer: (id: string, organizer: boolean) => sendJson<Rider>('PATCH', `/api/riders/${encodeURIComponent(id)}`, { organizer }),
  // Rider level, "did something new" and what the TV leaves out (contract 0.9.20).
  setLevel: (id: string, level: RiderLevel) => sendJson<Rider>('PATCH', `/api/riders/${encodeURIComponent(id)}`, { level }),
  postNote: (n: S['NoteIn']) => sendJson<Note>('POST', '/api/notes', n),
  putSpot: (s: Spot) => sendJson<Spot>('POST', '/api/spots', s),
  removeSpot: (id: string) => sendJson<void>('DELETE', `/api/spots/${encodeURIComponent(id)}`),
  putSkiDay: (d: SkiDay) => sendJson<SkiDay>('POST', '/api/ski-days', { id: d.id, resort_id: d.resort_id, dates: d.dates, rider_ids: d.rider_ids }),
  removeSkiDay: (id: string) => sendJson<void>('DELETE', `/api/ski-days/${encodeURIComponent(id)}`),
  myDrive: (date: string) => getJson<{ drive?: Drive }>(`/api/me/drives/${date}`),
  removeNote: (id: string) => sendJson<void>('DELETE', `/api/notes/${encodeURIComponent(id)}`),
  setTvHidden: (tripId: string, keys: string[]) => sendJson<Trip>('PUT', `/api/trips/${encodeURIComponent(tripId)}/tv-hidden`, { keys }),
  removeRider: (id: string) => sendJson<void>('DELETE', `/api/riders/${encodeURIComponent(id)}`),
  removeTrip: (id: string) => sendJson<void>('DELETE', `/api/trips/${encodeURIComponent(id)}`),
  setResortHidden: (id: string, hidden: boolean) => sendJson<ResortSummary>('PATCH', `/api/resorts/${encodeURIComponent(id)}`, { hidden }),
  /** A trip's photos and videos, one rider's or everyone's. */
  tripMedia: (tripId: string, riderId?: string) => getJson<S['TripMedia']>(`/api/trips/${encodeURIComponent(tripId)}/media${riderId ? `?rider=${encodeURIComponent(riderId)}` : ''}`),
  riderDays: (id: string) => getJson<S['RiderDays']>(`/api/riders/${encodeURIComponent(id)}/days`),
  importFit: (file: Blob) => sendBytes<S['FitImportResult']>('POST', '/api/import/fit', file, 'application/vnd.ant.fit'),
  trackerConfig: () => getJson<S['TrackerConfig']>('/api/tracker/config'),
  pkg: (resortId: string) => getJson<ResortPackage>(`/api/resorts/${encodeURIComponent(resortId)}/package`),
  day: (tripId: string, date: string, since?: string) =>
    getJson<Day>(`/api/trips/${encodeURIComponent(tripId)}/days/${date}` + (since ? `?since=${encodeURIComponent(since)}` : '')),
  messages: (before?: number, limit = 50) =>
    getJson<{ messages: Message[] }>(withGroup(`/api/messages?limit=${limit}` + (before ? `&before=${before}` : ''))),
  postMessage: (m: { id: string; t: number; text: string }) => sendJson<Message>('POST', '/api/messages', m),
  joinScreen: (code: string) => getJson<JoinScreen>(`/api/group/riders?code=${encodeURIComponent(code)}`, { auth: false }),
  join: (req: JoinRequest) => sendJson<JoinResponse>('POST', '/api/join', req, { auth: false }),
  vapidKey: () => getJson<{ public_key: string }>('/api/push/vapid-key', { auth: false }),
  setPush: (subscription: PushSubscriptionJSON) => sendJson<void>('PUT', '/api/device/push', { kind: 'webpush', subscription }),
};

/** Resolve a package file URL (may be relative) against the page. */
export function absUrl(u: string, base: string = location.href): string {
  return new URL(u, base).href;
}

/** The server's URL with `download=1` added, for a save-to-device link. */
export function downloadUrl(u: string): string {
  return u + (u.includes('?') ? '&' : '?') + 'download=1';
}

export function uuid(): string {
  if (typeof crypto.randomUUID === 'function' && window.isSecureContext) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
