// Live stream client. Always read with fetch streaming (with the
// Authorization header only when there is a token), so the keepalive
// comments are visible and a silent, dead connection is noticed for
// everyone. Reconnects with backoff; every reconnect gets a fresh snapshot.
import type { StreamEvent } from './api';
import { withGroup } from './api';
import { getToken } from './auth';

export type StreamStatus = 'connecting' | 'live' | 'retrying';

export interface StreamHandlers {
  onEvent: (e: StreamEvent) => void;
  onStatus: (s: StreamStatus) => void;
}

const TYPES: StreamEvent['type'][] = ['snapshot', 'ping', 'event', 'media', 'media_removed', 'message', 'rider', 'day_updated', 'resort_status', 'resort', 'moment', 'spots', 'ski_days'];
// The server sends a keepalive every 20 s; silence this long means a dead line.
// (`?silence_ms=` shortens it for the headless checks.)
const SILENCE_MS = (() => {
  const v = Number(new URLSearchParams(location.search).get('silence_ms'));
  return v >= 1000 ? v : 50_000;
})();
// Back from the background after this long: reconnect without waiting.
const HIDDEN_MS = 20_000;

export class LiveStream {
  private abort: AbortController | null = null;
  private retryTimer: number | null = null;
  private silenceTimer: number | null = null;
  private attempt = 0;
  private stopped = false;
  private tokenRejected = false;
  private hiddenAt: number | null = null;

  constructor(private h: StreamHandlers) {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') { this.hiddenAt = Date.now(); return; }
      const away = this.hiddenAt !== null ? Date.now() - this.hiddenAt : 0;
      this.hiddenAt = null;
      // Phones freeze background pages; a connection that looks open may be dead.
      if (away > HIDDEN_MS || this.retryTimer !== null) this.reconnectNow();
    });
    window.addEventListener('online', () => this.reconnectNow());
  }

  start() {
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    this.teardown();
  }

  /** Drop the current connection and open a new one (e.g. after the token changed). */
  reconnectNow() {
    if (this.stopped) return;
    this.tokenRejected = false;
    this.attempt = 0;
    this.teardown();
    this.connect();
  }

  private teardown() {
    if (this.retryTimer !== null) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    if (this.silenceTimer !== null) { clearTimeout(this.silenceTimer); this.silenceTimer = null; }
    this.abort?.abort();
    this.abort = null;
  }

  private scheduleRetry() {
    if (this.stopped) return;
    this.teardown();
    this.h.onStatus('retrying');
    const base = Math.min(30_000, 1000 * 2 ** this.attempt);
    this.attempt++;
    const delay = base / 2 + Math.random() * (base / 2);
    this.retryTimer = window.setTimeout(() => { this.retryTimer = null; this.connect(); }, delay);
  }

  private dispatch(type: string, data: string) {
    if (!TYPES.includes(type as StreamEvent['type'])) return;
    let ev: StreamEvent;
    try { ev = JSON.parse(data); } catch { return; }
    if (ev.type === 'snapshot') {
      this.attempt = 0;
      this.h.onStatus('live');
    }
    this.h.onEvent(ev);
  }

  private connect() {
    if (this.stopped) return;
    this.h.onStatus(this.attempt === 0 ? 'connecting' : 'retrying');
    const token = this.tokenRejected ? null : getToken();
    void this.read(withGroup('/api/stream'), token);
  }

  private armSilence() {
    if (this.silenceTimer !== null) clearTimeout(this.silenceTimer);
    this.silenceTimer = window.setTimeout(() => this.scheduleRetry(), SILENCE_MS);
  }

  private async read(url: string, token: string | null) {
    const ctrl = new AbortController();
    this.abort = ctrl;
    try {
      const headers: Record<string, string> = { Accept: 'text/event-stream' };
      if (token) headers.Authorization = `Bearer ${token}`;
      this.armSilence();
      const res = await fetch(url, { headers, signal: ctrl.signal, cache: 'no-store' });
      if (res.status === 401 && token) {
        // Watching works without a token; carry on without it.
        this.tokenRejected = true;
        this.teardown();
        this.connect();
        return;
      }
      if (!res.ok || !res.body) throw new Error('stream ' + res.status);
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        this.armSilence();
        buf += value;
        let idx: number;
        while ((idx = buf.search(/\r?\n\r?\n/)) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx).replace(/^\r?\n\r?\n/, '');
          let type = 'message';
          const data: string[] = [];
          for (const line of frame.split(/\r?\n/)) {
            if (!line || line.startsWith(':')) continue;
            const c = line.indexOf(':');
            const field = c < 0 ? line : line.slice(0, c);
            const val = c < 0 ? '' : line.slice(c + 1).replace(/^ /, '');
            if (field === 'event') type = val;
            else if (field === 'data') data.push(val);
          }
          if (data.length) this.dispatch(type, data.join('\n'));
        }
      }
      if (this.abort === ctrl) this.scheduleRetry();
    } catch {
      if (this.abort === ctrl) this.scheduleRetry();
    }
  }
}
