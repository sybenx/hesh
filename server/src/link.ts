// Scan to sign in (contract 0.9.4): a browser with no token shows a QR code;
// a group member's phone approves it and the browser gets a token of its own.
// Pending links live in memory only: a restart just means scanning again.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { ApiError } from './errors.js';

export const LINK_TTL_MS = 5 * 60_000;
const MAX_PER_IP = 20;
const MAX_ALL = 2000;

interface Pending {
  code: string;
  secret: string;
  ip: string;
  expiresAt: number;
  /** Set once a phone approves: the rider the browser signs in as. */
  riderId: string | null;
}

export class Links {
  private byCode = new Map<string, Pending>();

  constructor(private now: () => number = Date.now) {}

  private prune(): void {
    const now = this.now();
    for (const [k, p] of this.byCode) if (p.expiresAt <= now) this.byCode.delete(k);
  }

  /** [bucket] groups nearby addresses (ipBucket), so one network can't fill the table. */
  start(bucket: string): { code: string; secret: string; expires_at: number } {
    this.prune();
    let mine = 0;
    for (const p of this.byCode.values()) if (p.ip === bucket) mine++;
    if (mine >= MAX_PER_IP || this.byCode.size >= MAX_ALL) {
      throw new ApiError(429, 'rate_limited', 'Too many sign-in codes. Try again in a few minutes.', undefined, { 'Retry-After': '60' });
    }
    const p: Pending = {
      code: randomBytes(18).toString('base64url'),
      secret: randomBytes(24).toString('base64url'),
      ip: bucket,
      expiresAt: this.now() + LINK_TTL_MS,
      riderId: null,
    };
    this.byCode.set(p.code, p);
    return { code: p.code, secret: p.secret, expires_at: p.expiresAt };
  }

  private live(code: string): Pending {
    const p = this.byCode.get(code);
    if (!p || p.expiresAt <= this.now()) {
      if (p) this.byCode.delete(code);
      throw new ApiError(404, 'not_found', 'This code has run out. Show a new one.');
    }
    return p;
  }

  approve(code: string, riderId: string): void {
    const p = this.live(code);
    // First approval wins; a second phone scanning the same code changes nothing.
    if (p.riderId === null) p.riderId = riderId;
  }

  /** Waiting, or the approving rider exactly once (the link is then used up). */
  check(code: string, secret: string): { state: 'waiting' } | { state: 'done'; riderId: string } {
    const p = this.live(code);
    const a = Buffer.from(secret), b = Buffer.from(p.secret);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new ApiError(404, 'not_found', 'This code has run out. Show a new one.');
    if (p.riderId === null) return { state: 'waiting' };
    this.byCode.delete(code);
    return { state: 'done', riderId: p.riderId };
  }
}
