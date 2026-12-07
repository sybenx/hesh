// Live stream fan-out: one set of open SSE connections per group.
import type { ServerResponse } from 'node:http';
import type { StreamEvent } from './contract.js';

export interface Client {
  res: ServerResponse;
  groupId: string;
  /** Rider whose token opened the stream, if any (adds private media later). */
  riderId: string | null;
  /** Pings sent to this connection, for the stream log. */
  pings?: number;
}

export class Hub {
  private groups = new Map<string, Set<Client>>();
  private timer: NodeJS.Timeout;

  constructor(keepaliveMs: number) {
    this.timer = setInterval(() => this.keepalive(), keepaliveMs);
    this.timer.unref();
  }

  add(c: Client): () => void {
    let set = this.groups.get(c.groupId);
    if (!set) this.groups.set(c.groupId, (set = new Set()));
    set.add(c);
    return () => {
      set!.delete(c);
      if (!set!.size) this.groups.delete(c.groupId);
    };
  }

  count(groupId?: string): number {
    if (groupId) return this.groups.get(groupId)?.size ?? 0;
    let n = 0;
    for (const s of this.groups.values()) n += s.size;
    return n;
  }

  static frame(ev: StreamEvent): string {
    return `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
  }

  send(c: Client, ev: StreamEvent): void {
    if (!c.res.writableEnded) c.res.write(Hub.frame(ev));
  }

  /**
   * [members]: a fuller copy of [ev] for connections opened with this group's
   * token (contract 0.9.4, `LastSeen.away`). Everyone else, and listeners, get [ev].
   */
  broadcast(groupId: string, ev: StreamEvent, members?: StreamEvent): void {
    const set = this.groups.get(groupId);
    if (set) {
      const frame = Hub.frame(ev);
      const memberFrame = members ? Hub.frame(members) : frame;
      for (const c of set) {
        if (c.res.writableEnded) continue;
        c.res.write(c.riderId ? memberFrame : frame);
        if (ev.type === 'ping') c.pings = (c.pings ?? 0) + 1;
      }
    }
    for (const l of this.listeners) {
      try { l(groupId, ev); } catch { /* a listener never breaks the stream */ }
    }
  }

  /** Sends each connection its own event (or nothing), e.g. media by visibility. */
  broadcastEach(groupId: string, make: (c: Client) => StreamEvent | null): void {
    const set = this.groups.get(groupId);
    if (!set) return;
    for (const c of set) {
      if (c.res.writableEnded) continue;
      const ev = make(c);
      if (ev) c.res.write(Hub.frame(ev));
    }
  }

  private listeners: Array<(groupId: string, ev: StreamEvent) => void> = [];

  /** Called for every broadcast event, after it is sent (push release, media placement). */
  listen(fn: (groupId: string, ev: StreamEvent) => void): void {
    this.listeners.push(fn);
  }

  private keepalive(): void {
    for (const set of this.groups.values()) {
      for (const c of set) if (!c.res.writableEnded) c.res.write(': keepalive\n\n');
    }
  }

  /** Sends to every open map, whatever its group (resort-wide news). */
  broadcastAll(ev: StreamEvent): void {
    for (const groupId of [...this.groups.keys()]) this.broadcast(groupId, ev);
  }

  close(): void {
    clearInterval(this.timer);
    for (const set of this.groups.values()) for (const c of set) c.res.end();
    this.groups.clear();
  }
}
