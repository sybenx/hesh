import type { Rider } from '../api';
import { isOld, type RiderNow } from '../replay';
import { addDays, dtf, localDate, minutes } from '../time';
import { spotWord } from '../spots';
import { serverNow, state } from '../store';

const imperial = (() => {
  try {
    const loc = new Intl.Locale(navigator.language || 'en-US');
    const region = (loc as Intl.Locale & { region?: string }).region ?? (navigator.language === 'en' ? 'US' : '');
    return ['US', 'LR', 'MM'].includes(region ?? '');
  } catch {
    return true;
  }
})();

export const fmt = {
  /** "28" and "mph", for big numbers with a small unit. */
  speedParts(mps: number | null | undefined): { n: string; unit: string } {
    const unit = imperial ? 'mph' : 'km/h';
    if (mps == null) return { n: '–', unit };
    return { n: String(Math.round(mps * (imperial ? 2.23694 : 3.6))), unit };
  },
  /** "9 min", "1 h 5 min" */
  duration(ms: number): string {
    const m = Math.max(1, Math.round(ms / 60_000));
    if (m < 60) return `${m} min`;
    return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
  },
  /** Time on the snow, the same everywhere: "3 h 1 min", "48 min"; "–" under a minute. */
  snowTime(ms: number | null | undefined): string {
    return !ms || ms < 60_000 ? '–' : fmt.duration(ms);
  },
  /** Time in the air: "0.8 seconds", "1 second". */
  air(ms: number): string {
    const s = (ms / 1000).toFixed(1).replace(/\.0$/, '');
    return `${s} ${s === '1' ? 'second' : 'seconds'}`;
  },
  /** "40 min ago", "2 h ago": short, for dot labels (cold read: "26 min" alone read as 26 min of what?). */
  agoShort(t: number): string {
    const m = Math.max(1, Math.round((serverNow() - t) / 60_000));
    if (m < 60) return `${m} min ago`;
    const h = Math.floor(m / 60);
    return h < 24 ? `${h} h ago` : 'a day ago';
  },
  speed(mps: number | null | undefined): string {
    if (mps == null) return '–';
    return imperial ? `${Math.round(mps * 2.23694)} mph` : `${Math.round(mps * 3.6)} km/h`;
  },
  height(m: number | null | undefined): string {
    if (m == null) return '–';
    return imperial ? `${Math.round(m * 3.28084).toLocaleString()} ft` : `${Math.round(m).toLocaleString()} m`;
  },
  /** Rough, for how far away someone is: "16 mi", "3.2 km". */
  far(m: number): string {
    const n = imperial ? m / 1609.34 : m / 1000;
    return `${n < 1 ? n.toFixed(1) : Math.round(n)} ${imperial ? 'mi' : 'km'}`;
  },
  distance(m: number): string {
    return imperial ? `${(m / 1609.34).toFixed(1)} mi` : `${(m / 1000).toFixed(1)} km`;
  },
  ago(t: number): string {
    const s = Math.max(0, (serverNow() - t) / 1000);
    if (s < 45) return 'just now';
    const m = Math.round(s / 60);
    if (m < 60) return `${m} min ago`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h} h ${m % 60 ? (m % 60) + ' min ' : ''}ago`;
    return 'over a day ago';
  },
  /** "8:07:32 AM": over the thumb while dragging through one run. */
  clockSec(t: number): string {
    const tz = state.trip?.resort.timezone;
    try {
      return dtf(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit', timeZone: tz }).format(t);
    } catch {
      return new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
    }
  },
  clock(t: number): string {
    const tz = state.trip?.resort.timezone;
    try {
      return dtf(undefined, { hour: 'numeric', minute: '2-digit', timeZone: tz }).format(t);
    } catch {
      return new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    }
  },
};

/**
 * When shared run and lift status is from, once it isn't recent
 * (`Tunables.status_fresh_s`): "as of 11:42 AM", "as of yesterday",
 * "as of Dec 5". Null while it is recent.
 */
export function statusAsOf(sourceTime: number): string | null {
  const now = serverNow();
  const freshMs = (state.tunables?.status_fresh_s ?? 5400) * 1000;
  if (now - sourceTime <= freshMs) return null;
  const tz = state.pkg?.resort.timezone ?? state.trip?.resort.timezone ?? 'UTC';
  const then = localDate(sourceTime, tz);
  const today = localDate(now, tz);
  if (then === today) {
    try {
      return `as of ${dtf(undefined, { hour: 'numeric', minute: '2-digit', timeZone: tz }).format(sourceTime)}`;
    } catch {
      return `as of ${fmt.clock(sourceTime)}`;
    }
  }
  if (then === addDays(today, -1)) return 'as of yesterday';
  return `as of ${dtf(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(Date.parse(then + 'T12:00:00Z'))}`;
}

export type { Look } from '../replay';

const REASON: Record<string, string> = {
  boundary: 'Left the area',
  day_over: 'Done for the day',
  user: 'Stopped',
  low_battery: 'Stopped, battery low',
};

/** A resort's name for the strip, or "the mountain" when the map doesn't know it. */
function resortNameOf(id: string): string {
  if (state.trip?.resort.id === id) return state.trip.resort.name;
  return state.resorts.find((r) => r.id === id)?.name ?? 'the mountain';
}

/** Closer than this (m) to a town's point is "In Avon"; farther, "Near Avon". */
const IN_TOWN_M = 2000;

/** A rough time: "about 20 min", "about 1 h 30 min". */
export function roughTime(sec: number): string {
  const min = sec / 60;
  if (min < 60) return `about ${Math.max(5, Math.round(min / 5) * 5)} min`;
  const total = Math.round(min / 10) * 10;
  const h = Math.floor(total / 60), m = total % 60;
  return m ? `about ${h} h ${m} min` : `about ${h} h`;
}

/**
 * Off the mountain (0.9.4), live only: back where they're staying, on the way,
 * heading back, or off the slopes nearby. Null when none of these applies.
 */
export function offMountainLine(now: RiderNow): string | null {
  const ls = now.ls;
  if (!ls) return null;
  // A place the group named (0.9.25) says it best. Never on a TV, where anyone in the room reads it.
  if (ls.spot && !state.tv) {
    const at = spotWord(ls.spot);
    return !isOld(now) && ls.here_since != null && !ls.spot.near ? `${at} since ${fmt.clock(ls.here_since)}` : withAge(at, now);
  }
  if (ls.back_at != null) return 'Back for the day';
  const h = ls.heading;
  if (h && !ls.place) {
    // On the way says where to; heading back is to wherever they're staying.
    const word = h.direction === 'toward' ? `On the way to ${resortNameOf(h.resort_id)}` : 'Heading back';
    if (h.direction === 'toward' && h.eta_s != null) return `${word} · ${roughTime(h.eta_s)}`;
    if (h.distance_m != null) return h.eta_s != null ? `${word} · ${fmt.far(h.distance_m)} · ${roughTime(h.eta_s)}` : `${word} · ${fmt.far(h.distance_m)} away`;
    return h.eta_s != null ? `${word} · ${roughTime(h.eta_s)}` : word;
  }
  // Around town (0.9.24), farther out: the town's name, never a dot.
  const p = ls.place;
  if (p) {
    const where = p.name ? ((p.inside !== undefined ? !p.inside : p.name_m != null && p.name_m > IN_TOWN_M) ? `Near ${p.name}` : `In ${p.name}`)
      : `${fmt.far(p.resort_m)} from ${resortNameOf(p.resort_id)}`;
    return withAge(where, now);
  }
  if (now.look === 'away' && ls.away) return withAge('Off the slopes', now);
  return null;
}

/** "In Avon · seen 12 min ago": how long ago they were there, once it isn't just now. Without "seen" it reads as when they left. */
function withAge(where: string, now: RiderNow): string {
  return isOld(now) ? `${where} · seen ${fmt.agoShort(now.t!)}` : where;
}

/** One short line about what a rider is doing, live or at the replay time. */
export function statusLine(now: RiderNow, live: boolean): string {
  const ls = now.ls;
  if (!live) {
    if (now.look === 'none') return 'Not out yet';
    if (now.look === 'stale') return now.t ? `Last seen at ${fmt.clock(now.t)}` : 'Not out yet';
    if (now.look === 'paused') return 'Taking a break';
    if (now.look === 'stopped') return 'Stopped';
    if (now.look === 'away') return 'Off the slopes';
    return now.spd != null && now.spd > 0.8 ? `Riding · ${fmt.speed(now.spd)}` : 'Riding';
  }
  if (!ls) return 'Not out today';
  const off = offMountainLine(now);
  if (off) return off;
  // When they were at the spot shown, never when the phone last checked in.
  if (now.look === 'stale' && now.t !== null) return `Last seen ${fmt.ago(now.t)}`;
  if (now.look === 'stale' && (ls.state === 'riding' || ls.state === 'paused')) return 'No location yet';
  const since = ls.state_since != null ? minutes(serverNow() - ls.state_since) : null;
  if (ls.state === 'paused') return since ? `On a break for ${since}` : 'Taking a break';
  if (ls.state === 'stopped') {
    const why = REASON[ls.reason ?? 'user'] ?? 'Stopped';
    return ls.state_since != null ? `${why} at ${fmt.clock(ls.state_since)}` : why;
  }
  if (now.look === 'away') return 'Off the slopes';
  const spd = ls.fix?.spd;
  return spd != null && spd > 0.8 ? `Riding · ${fmt.speed(spd)}` : 'Riding';
}

export function initials(r: Rider): string {
  return r.name.trim().slice(0, 1).toUpperCase() || '?';
}

/** Readable text color on top of a rider color. */
export function onColor(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return 0.299 * r + 0.587 * g + 0.114 * b > 170 ? '#1b1f26' : '#ffffff';
}

/**
 * The shown day's photos and videos, counted one way everywhere (the viewer,
 * Save on the day page and in the day picker): the ones you can look at.
 */
export function shownMedia() {
  return [...state.media.values()].filter((m) => m.preview_url).sort((a, b) => a.taken_at - b.taken_at);
}

/** "6 photos", "the video", "5 photos and videos": what Save would save. */
export function mediaWords(): { n: number; zip: string | null; words: string } {
  const list = shownMedia();
  const videos = list.filter((m) => m.kind === 'video').length;
  const n = list.length;
  const words = videos === 0 ? (n === 1 ? 'the photo' : `${n} photos`)
    : videos === n ? (n === 1 ? 'the video' : `${n} videos`)
    : `${n} photos and videos`;
  return { n, zip: state.mediaZipUrl, words };
}
