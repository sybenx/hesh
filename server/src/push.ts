// Chat alerts: web push for the home-screen web app, FCM for Android.
// Pushes to a rider who is riding wait on the server until they pause, stop
// or go quiet, so nobody's phone buzzes mid-run. Moment alerts (0.9.11) go
// to riders who turned them on, for each moment that gets a card; riding,
// they are skipped rather than held (the card is old news by the lift).
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import webpush from 'web-push';
import type { DB } from './db.js';
import type { Hub } from './hub.js';
import type { Message } from './messages.js';
import type { Moment } from './contract.js';
import { momentAlert } from './moments.js';
import type { Store } from './store.js';
import { isStale } from './ingest.js';
import { TUNABLE_DEFAULTS } from './contract.js';

export interface Note { title: string; body: string; tag: string; url: string; message_id: string }

/** Thrown by a transport when the target is gone for good; the target is cleared. */
export class TargetGone extends Error {}

export interface Transport {
  webpush(subscription: webpush.PushSubscription, note: Note): Promise<void>;
  /** Null when FCM is not set up. */
  fcm: ((token: string, note: Note) => Promise<void>) | null;
}

interface DeviceTarget { id: string; push_kind: 'fcm' | 'webpush'; push_token: string | null; push_sub: string | null }

export interface VapidKeys { publicKey: string; privateKey: string }

export function loadVapid(dataDir: string): VapidKeys {
  const p = join(dataDir, 'vapid.json');
  if (existsSync(p)) return JSON.parse(readFileSync(p, 'utf8')) as VapidKeys;
  const keys = webpush.generateVAPIDKeys();
  writeFileSync(p, JSON.stringify(keys, null, 2) + '\n', { mode: 0o600 });
  return keys;
}

/** Path of the Firebase service account JSON, if one has been placed. */
export function findServiceAccount(dataDir: string, explicit?: string): string | null {
  if (explicit) return existsSync(explicit) ? explicit : null;
  const dir = join(dataDir, 'secrets');
  mkdirSync(dir, { recursive: true });
  const preferred = join(dir, 'firebase-service-account.json');
  if (existsSync(preferred)) return preferred;
  const any = readdirSync(dir).filter((f) => f.endsWith('.json')).sort()[0];
  return any ? join(dir, any) : null;
}

export async function defaultTransport(vapid: VapidKeys, subject: string, serviceAccount: string | null, log: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void }): Promise<Transport> {
  let fcm: Transport['fcm'] = null;
  if (serviceAccount) {
    try {
      const { initializeApp, cert } = await import('firebase-admin/app');
      const { getMessaging } = await import('firebase-admin/messaging');
      const app = initializeApp({ credential: cert(JSON.parse(readFileSync(serviceAccount, 'utf8'))) }, 'corduroy');
      const messaging = getMessaging(app);
      fcm = async (token, note) => {
        try {
          await messaging.send({
            token,
            // Data only, so the app always draws the alert itself (ChatPushService): its tap opens the
            // map at note.url (a moment plays, a chat opens). With a notification block Android drew it
            // instead while the app was closed, and a tap only opened the app.
            data: { title: note.title, body: note.body, tag: note.tag, url: note.url, message_id: note.message_id },
            android: { priority: 'high', collapseKey: note.tag },
          });
        } catch (err) {
          const code = (err as { code?: string }).code ?? '';
          if (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token') throw new TargetGone(code);
          throw err;
        }
      };
      log.info({}, 'FCM ready');
    } catch (err) {
      log.warn({ err }, 'FCM service account could not be loaded; Android pushes are off');
    }
  } else {
    log.info({}, 'no Firebase service account in data/secrets; Android pushes are off');
  }
  return {
    fcm,
    webpush: async (subscription, note) => {
      try {
        await webpush.sendNotification(subscription, JSON.stringify(note), {
          TTL: 6 * 3600,
          timeout: 10_000,
          vapidDetails: { subject, publicKey: vapid.publicKey, privateKey: vapid.privateKey },
          topic: note.tag,
        });
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) throw new TargetGone(String(status));
        throw err;
      }
    },
  };
}

export class Push {
  constructor(
    private db: DB,
    private store: Store,
    hub: Hub,
    private transport: Transport,
    private log: { warn: (o: object, m: string) => void },
  ) {
    hub.listen((groupId, ev) => {
      if (ev.type === 'message' && ev.message) this.onMessage(groupId, ev.message);
      if (ev.type === 'moment' && ev.moment) this.onMoment(groupId, ev.moment, ev.trip_id ?? null);
      if (ev.type === 'ping' && ev.ping && (ev.ping.state !== 'riding' || ev.ping.stale)) this.release(ev.ping.rider_id);
    });
  }

  /** Riding now: last ping says riding and is not stale. */
  riding(riderId: string, now = Date.now()): boolean {
    const row = this.db.prepare('SELECT l.t, l.state, r.group_id FROM last_seen l JOIN riders r ON r.id = l.rider_id WHERE l.rider_id = ?').get(riderId) as { t: number; state: string; group_id: string } | undefined;
    if (!row || row.state !== 'riding') return false;
    const g = this.store.getGroup(row.group_id);
    return !isStale(row, g ? this.store.tunables(g) : TUNABLE_DEFAULTS, now);
  }

  private targets(riderId: string): DeviceTarget[] {
    return this.db.prepare('SELECT id, push_kind, push_token, push_sub FROM devices WHERE rider_id = ? AND push_kind IS NOT NULL').all(riderId) as DeviceTarget[];
  }

  onMessage(groupId: string, m: Message): void {
    for (const r of this.store.ridersOf(groupId)) {
      if (r.id === m.rider_id || !this.targets(r.id).length) continue;
      if (this.riding(r.id)) {
        this.db.prepare('INSERT OR IGNORE INTO push_held (rider_id, message_id, created_at) VALUES (?, ?, ?)').run(r.id, m.id, Date.now());
      } else {
        void this.send(r.id, [m]);
      }
    }
  }

  onMoment(groupId: string, m: Moment, tripId: string | null): void {
    if (!m.feed) return;
    const trip = tripId ? this.store.getTrip(tripId) : undefined;
    const tz = trip ? this.store.getResort(trip.resort_id)?.timezone : undefined;
    const name = (id: string) => this.store.getRider(id)?.name ?? '';
    const text = momentAlert(m, name, usesImperial(tz));
    if (!text) return;
    const note: Note = { title: text.title, body: text.body, tag: 'moment', url: `/?moment=${encodeURIComponent(m.id)}`, message_id: m.id };
    for (const r of this.store.ridersOf(groupId)) {
      if (!r.moment_alerts || m.rider_ids.includes(r.id) || this.riding(r.id)) continue;
      void this.deliver(r.id, note);
    }
  }

  /** Sends everything held for this rider. */
  release(riderId: string): void {
    const held = this.db.prepare(
      `SELECT m.id, m.rider_id, m.t, m.text, m.trip_id FROM push_held h JOIN messages m ON m.id = h.message_id
       WHERE h.rider_id = ? ORDER BY m.t`,
    ).all(riderId) as Message[];
    if (!held.length) return;
    this.db.prepare('DELETE FROM push_held WHERE rider_id = ?').run(riderId);
    void this.send(riderId, held);
  }

  held(riderId: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM push_held WHERE rider_id = ?').get(riderId) as { n: number }).n;
  }

  note(msgs: Message[]): Note {
    const last = msgs[msgs.length - 1];
    const sender = this.store.getRider(last.rider_id)?.name ?? 'Someone';
    const text = last.text.length > 180 ? last.text.slice(0, 177) + '...' : last.text;
    return msgs.length === 1
      ? { title: sender, body: text, tag: 'chat', url: '/', message_id: last.id }
      : { title: `${msgs.length} new messages`, body: `${sender}: ${text}`, tag: 'chat', url: '/', message_id: last.id };
  }

  async send(riderId: string, msgs: Message[]): Promise<void> {
    await this.deliver(riderId, this.note(msgs));
  }

  private async deliver(riderId: string, note: Note): Promise<void> {
    for (const d of this.targets(riderId)) {
      try {
        if (d.push_kind === 'webpush' && d.push_sub) await this.transport.webpush(JSON.parse(d.push_sub), note);
        else if (d.push_kind === 'fcm' && d.push_token && this.transport.fcm) await this.transport.fcm(d.push_token, note);
      } catch (err) {
        if (err instanceof TargetGone) {
          this.db.prepare('UPDATE devices SET push_kind = NULL, push_token = NULL, push_sub = NULL WHERE id = ?').run(d.id);
        } else {
          this.log.warn({ err, device: d.id }, 'push failed');
        }
      }
    }
  }
}

/** Feet and mph where the resort is in the US (moment alerts are written on the server). */
const US_ZONES = /^(America\/(New_York|Chicago|Denver|Los_Angeles|Phoenix|Boise|Anchorage|Juneau|Sitka|Nome|Yakutat|Metlakatla|Adak|Detroit|Menominee|Indiana\/.*|Kentucky\/.*|North_Dakota\/.*)|Pacific\/Honolulu)$/;
export function usesImperial(tz: string | undefined): boolean {
  return !tz || US_ZONES.test(tz);
}
