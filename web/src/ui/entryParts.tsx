// Shared pieces of the entry screens (welcome, join, watch, invite, You,
// Garmin, day picker, day summary): icons, swatches, switches, list rows,
// the mountain art, and a few helpers.
import type { ComponentChildren, JSX } from 'preact';
import { groupId, HttpError, uuid } from '../api';
import { toast } from '../store';
import { appDevice, appShare } from './entryBridge';
import { onColor } from './format';
import art from './welcome-art.svg';

// ---------------------------------------------------------------- icons

const I = ({ d, size = 20, ...rest }: { d: string; size?: number } & JSX.SVGAttributes<SVGSVGElement>) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" {...rest}><path d={d} /></svg>
);
type P = { size?: number };
export const IcBack = (p: P) => <I size={20} {...p} d="M15 6l-6 6 6 6" />;
export const IcNext = (p: P) => <I size={18} {...p} d="M9 6l6 6-6 6" />;
export const IcShare = (p: P) => <I size={18} {...p} d="M12 3v12M7 8l5-5 5 5M5 14v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5" />;
export const IcMore = (p: P) => <I size={20} {...p} d="M5 12h.01M12 12h.01M19 12h.01" />;
export const IcDownload = (p: P) => <I size={19} {...p} d="M12 4v11M7 10.5l5 5 5-5M5 20h14" />;
export const IcPlus = (p: P) => <I size={19} {...p} d="M12 5v14M5 12h14" />;
export const IcCamera = (p: P) => <I size={22} {...p} d="M4 8a2 2 0 0 1 2-2h2l1.5-2h5L16 6h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2Z M12 16a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z" />;
export const IcPeople = (p: P) => <I size={19} {...p} d="M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z M2.5 20c.6-3.4 3.2-5.5 6.5-5.5s5.9 2.1 6.5 5.5 M16 4.3a3.5 3.5 0 0 1 0 6.4 M18 14.8c2 .8 3.2 2.6 3.5 5.2" />;
export const IcPin = (p: P) => <I size={19} {...p} d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11Z M12 12.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z" />;
export const IcCheck = (p: P) => <I size={19} {...p} d="M5 12.5l4.5 4.5L19 7.5" />;
export const IcPhone = (p: P) => <I size={19} {...p} d="M8 3h8a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM11 18h2" />;
export const IcClose = (p: P) => <I size={18} {...p} d="M6 6l12 12M18 6L6 18" />;
export const IcBell = (p: P) => <I size={19} {...p} d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15Z M10 20.5a2 2 0 0 0 4 0" />;
export const IcStats = (p: P) => <I size={19} {...p} d="M5 20V11M12 20V5M19 20v-6" />;
export const IcChevronDown = (p: P) => <I size={14} {...p} d="M6 9l6 6 6-6" />;

// ---------------------------------------------------------------- pieces

/** The welcome art: sky, mountains, corduroy, three riders' tracks. */
export function MountainArt() {
  return <div class="en-art" aria-hidden="true"><img src={art} alt="" /></div>;
}

export function AppIcon() {
  return <img class="en-app-icon" src="/icons/icon-large.svg" alt="Hesh" width={64} height={64} />;
}

/** The group's colors; a taken one carries the first letter of whoever has it (crossed out when we don't know who) and can't be picked. */
export function Swatches({ colors, value, taken, onPick, disabled }: {
  colors: string[]; value: string | null; taken: (c: string) => string | null; onPick: (c: string) => void; disabled?: boolean;
}) {
  return (
    <div class="en-swatches" role="radiogroup" aria-label="Colors">
      {colors.map((c) => {
        const by = taken(c);
        const on = value === c;
        const isTaken = by !== null && !on;
        return (
          <button type="button" key={c} role="radio" aria-checked={on} class={`en-swatch${on ? ' on' : ''}${isTaken ? (by ? ' taken named' : ' taken') : ''}`}
            style={{ '--c': c, color: onColor(c) } as never} disabled={disabled || isTaken}
            aria-label={isTaken ? (by ? `Taken by ${by}` : 'Taken') : on ? 'Your color' : 'Pick this color'}
            onClick={() => !on && onPick(c)}>
            {isTaken && by ? <span aria-hidden="true">{by.trim().slice(0, 1).toUpperCase()}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

export function Switch({ title, detail, checked, disabled, onChange }: {
  title: string; detail?: string; checked: boolean; disabled?: boolean; onChange: (on: boolean) => void;
}) {
  return (
    <label class="en-switch">
      <span class="en-switch-text"><span>{title}</span>{detail && <small>{detail}</small>}</span>
      <input type="checkbox" role="switch" checked={checked} disabled={disabled}
        onChange={(e) => onChange((e.currentTarget as HTMLInputElement).checked)} />
      <i aria-hidden="true" />
    </label>
  );
}

/** A list row: icon tile, title and detail, and something at the end. */
export function Row({ icon, title, detail, end, onClick, href, download, tone, label }: {
  icon?: ComponentChildren; title: ComponentChildren; detail?: ComponentChildren; end?: ComponentChildren;
  onClick?: () => void; href?: string; download?: boolean | string; tone?: 'link' | 'ok' | 'danger'; label?: string;
}) {
  const body = (
    <>
      {icon && <span class={`en-row-icon${tone === 'ok' ? ' ok' : ''}`}>{icon}</span>}
      <span class="en-row-text">
        <b class={tone ? `tone-${tone}` : ''}>{title}</b>
        {detail && <small>{detail}</small>}
      </span>
      {end}
    </>
  );
  if (href) return <a class="en-row" href={href} download={download} aria-label={label}>{body}</a>;
  if (onClick) return <button type="button" class="en-row" onClick={onClick} aria-label={label}>{body}</button>;
  return <div class="en-row">{body}</div>;
}

/** Initials for a name (up to two letters), for a rider who has no picture yet. */
export function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}

/** "Maya, Sam and Jo", "Maya, Sam, Jo and 3 more". */
export function namesList(names: string[], max = 4): string {
  if (names.length <= 1) return names.join('');
  if (names.length <= max) return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `${names.slice(0, max - 1).join(', ')} and ${names.length - (max - 1)} more`;
}

// ---------------------------------------------------------------- helpers

/** The one watch link: the live map on this server, for this group. */
/** The link people share: the welcome page (live map, or get the app), which carries the group on to the map. */
export function watchLink(): string {
  return `${location.origin}/welcome${groupId ? `?group=${encodeURIComponent(groupId)}` : ''}`;
}

export async function copyText(text: string, done = 'Copied') {
  let ok = false;
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); ok = true; }
  } catch { /* fall back */ }
  if (!ok) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-1000px;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
  }
  toast(ok ? done : "Couldn't copy. Press and hold to copy it.");
}

/** The phone's share sheet when there is one, else copy. */
export async function shareText(opts: { text: string; url?: string; title?: string }) {
  const nav = navigator as Navigator & { share?: (d: ShareData) => Promise<void> };
  if (nav.share) {
    try { await nav.share({ title: opts.title ?? 'Hesh', text: opts.text, url: opts.url }); return; }
    catch (e) { if ((e as Error)?.name === 'AbortError') return; }
  }
  const full = opts.url ? `${opts.text} ${opts.url}` : opts.text;
  if (appShare(full)) return;
  await copyText(opts.url ?? full, opts.url ? 'Link copied' : 'Copied');
}

// Made once and kept; remembered in memory too, so a storage failure never
// turns a retry into a second device (and a second rider).
let device: string | null = null;
export function deviceId(): string {
  if (device) return device;
  try {
    device = localStorage.getItem('corduroy.device');
    if (!device) { device = uuid(); localStorage.setItem('corduroy.device', device); }
  } catch {
    device = device ?? uuid();
  }
  return device;
}

/** Who this join is: the app's own device inside the app, this browser otherwise. */
export function joinDevice(): { platform: 'android' | 'ios' | 'web'; device_id: string; device_name: string } {
  const app = appDevice();
  if (app) return { platform: app.platform, device_id: app.id, device_name: app.name };
  return { platform: 'web', device_id: deviceId(), device_name: 'Web browser' };
}

export function joinError(e: unknown): string {
  if (e instanceof HttpError) {
    if (e.code === 'bad_code') return "That code didn't work. Check it with your group.";
    if (e.code === 'name_taken') return 'Someone already has that name. Try another, or pick yourself below.';
    if (e.code === 'color_taken') return 'That color was just taken. Pick another.';
    if (e.code === 'rate_limited') return `Too many tries. Wait ${e.retryAfter ? Math.ceil(e.retryAfter / 60) + ' min' : 'a minute'} and try again.`;
    if (e.status >= 500) return "Hesh couldn't do that. Try again in a minute.";
  }
  return "Can't reach the map right now. Check the connection.";
}

export function riderError(e: unknown): string {
  if (e instanceof HttpError) {
    if (e.code === 'name_taken') return 'Someone in the group already has that name. Try another.';
    if (e.code === 'color_taken') return 'Someone just took that color. Pick another.';
    if (e.code === 'too_large') return 'That picture is too big. Try another one.';
    if (e.code === 'invalid') return e.serverMessage && /color/i.test(e.serverMessage) ? 'Pick one of the group colors.' : "That didn't work. Check the name and try again.";
    if (e.status === 401) return 'This phone needs to join again.';
    if (e.status >= 500) return "Hesh couldn't do that. Try again in a minute.";
  }
  return "Can't reach the map right now. Check the connection and try again.";
}

/** Shrink a picked photo before sending: quicker on cell, and HEIC becomes JPEG. */
export async function shrink(file: Blob, max = 1024): Promise<Blob> {
  try {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    URL.revokeObjectURL(url);
    const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * k);
    c.height = Math.round(img.naturalHeight * k);
    c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise<Blob | null>((r) => c.toBlob(r, 'image/jpeg', 0.86));
    return blob ?? file;
  } catch {
    return file; // the server takes JPEG, PNG and WebP as they are
  }
}
