// Chat floats over the map, Twitch-style: the last few messages drift over
// the bottom left and fade. Under the riders in the bottom card, "Say
// something" (and a photo button) opens the day's whole chat as a sheet over
// the map, photos too, with a box to write; its chevron closes it. In replay
// it shows the chat as it was at the slider's time.
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Media } from '../api';
import { sendMessage } from '../live';
import { isLive, markChatRead, serverNow, state, update, viewT, type ChatItem } from '../store';
import { dayName, localDate } from '../time';
import { canSharePhotos, sharePhoto } from '../upload';
import { Avatar, useEscape, useStore } from './common';
import { IconCamera, IconChevron, IconSend } from './icons';

/** Messages this recent float over the map (before the map's time). */
const FLOAT_MS = 3 * 60_000;
const FLOAT_MAX = 3;
/** The last moments of a floating message fade it out. */
const FADE_MS = 30_000;

export function unreadCount(): number {
  const me = state.me?.rider.id;
  // Someone opening the map for the first time only sees the last few hours as new.
  const since = Math.max(state.chatReadT, serverNow() - 6 * 3600_000);
  let n = 0;
  for (const m of state.messages.values()) if (m.t > since && m.rider_id !== me) n++;
  return n;
}

type Line = { kind: 'msg'; t: number; m: ChatItem } | { kind: 'photo'; t: number; p: Media };

function Bubble({ line, opacity = 1 }: { line: Line; opacity?: number }) {
  const s = state;
  const rid = line.kind === 'msg' ? line.m.rider_id : line.p.rider_id;
  const r = s.riders.get(rid);
  const name = rid === s.me?.rider.id ? 'You' : r?.name ?? 'Someone';
  const open = () => (line.kind === 'photo' ? update({ viewer: line.p.id }) : update({ panel: 'chat' }));
  return (
    <button class={`cmsg${line.kind === 'msg' && line.m.failed ? ' failed' : ''}`} style={{ opacity }} onClick={(e) => {
      e.stopPropagation();
      if (line.kind === 'msg' && line.m.failed) { void sendMessage(line.m.text, line.m); return; }
      open();
    }}>
      {r ? <Avatar r={r} size={22} /> : <span class="av" style={{ width: 22, height: 22 }} />}
      <span class="cmsg-text">
        <b>{name}</b>
        {line.kind === 'msg' ? line.m.text : <img class="cmsg-photo" src={line.p.preview_url!} alt="Photo" loading="lazy" />}
        {line.kind === 'msg' && line.m.pending && <small> Sending</small>}
        {line.kind === 'msg' && line.m.failed && <small class="warn"> Not sent. Tap to try again</small>}
      </span>
    </button>
  );
}

/** The day's chat and photos up to time T, oldest first. */
function linesUpTo(T: number, withPhotos: boolean): Line[] {
  const s = state;
  const tz = s.trip?.resort.timezone ?? 'UTC';
  const day = s.date;
  const out: Line[] = [];
  for (const m of s.messages.values()) {
    if (m.t > T && !m.pending) continue;
    if (day && localDate(m.t, tz) !== day) continue;
    out.push({ kind: 'msg', t: m.t, m });
  }
  if (withPhotos) for (const p of s.media.values()) if (p.preview_url && p.kind === 'photo' && p.taken_at <= T) out.push({ kind: 'photo', t: p.taken_at, p });
  return out.sort((a, b) => a.t - b.t);
}

/** The photo button: pick a photo and it goes to the chat (and the map, where it was taken). */
function PhotoButton() {
  const file = useRef<HTMLInputElement>(null);
  if (!canSharePhotos()) return null;
  return (
    <>
      <button type="button" class="round chat-photo" aria-label="Add a photo" onClick={() => file.current?.click()}><IconCamera size={20} /></button>
      <input ref={file} type="file" accept="image/*" hidden onChange={(e) => {
        const f = (e.currentTarget as HTMLInputElement).files?.[0];
        (e.currentTarget as HTMLInputElement).value = '';
        if (f) void sharePhoto(f);
      }} />
    </>
  );
}

/** In the bottom card, under the riders: a photo, and Say something (opens the chat), with how many are new. */
export function ChatRow() {
  const s = useStore();
  if (!s.me) return null;
  const n = unreadCount();
  return (
    <div class="chat-row">
      <PhotoButton />
      <button type="button" class="chat-say" aria-label={n ? `Chat, ${n} new` : 'Chat'} onClick={() => update({ panel: 'chat', selected: null })}>
        <span>Say something</span>
        {n > 0 && <b class="chat-new">{n > 9 ? '9+' : n} new</b>}
      </button>
    </div>
  );
}

export function Chat() {
  const s = useStore();
  const open = s.panel === 'chat';
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState('');
  const [, tick] = useState(0);
  useEscape(() => update({ panel: null }), open);
  const live = isLive() && s.date === s.today;
  const T = live ? serverNow() : viewT();

  // Floating messages fade on a clock of their own.
  useEffect(() => {
    if (open) return;
    const id = window.setInterval(() => tick((n) => n + 1), 5000);
    return () => clearInterval(id);
  }, [open]);
  useEffect(() => { if (open) markChatRead(); }, [open, s.messages.size]);
  useEffect(() => { if (open && s.me) input.current?.focus({ preventScroll: true }); }, [open]);
  useLayoutEffect(() => {
    const el = list.current;
    if (el) el.scrollTop = el.scrollHeight;
  });

  const close = () => update({ panel: null });
  if (!open) {
    const recent = linesUpTo(T, false).filter((l) => T - l.t <= FLOAT_MS).slice(-FLOAT_MAX);
    if (!recent.length || s.selected || s.panel === 'trail' || s.viewer) return null;
    return (
      <div class="chat-float" aria-live="polite">
        {recent.map((l) => <Bubble key={l.kind === 'msg' ? l.m.id : l.p.id} line={l} opacity={Math.min(1, Math.max(0.25, (FLOAT_MS - (T - l.t)) / FADE_MS))} />)}
      </div>
    );
  }

  const lines = linesUpTo(live ? Infinity : T, true);
  const dayWord = s.date && s.today ? (s.date === s.today ? 'Today' : dayName(s.date, s.today, 'long')) : null;
  const submit = (e: Event) => {
    e.preventDefault();
    if (!text.trim()) return;
    void sendMessage(text);
    setText('');
  };
  return (
    <>
      <div class="chat-sheet-bg" aria-hidden="true" onClick={close} />
      <button type="button" class="chat-hide glass" aria-label="Close chat" onClick={close}><IconChevron dir="down" size={20} /></button>
      <div class="chat-float open" ref={list} aria-label="Chat">
        {dayWord && lines.length > 0 && <p class="chat-day">{dayWord}</p>}
        {!lines.length && <p class="chat-empty glass">{s.me ? 'No messages yet. Say hi.' : 'No messages yet.'}</p>}
        {lines.map((l) => <Bubble key={l.kind === 'msg' ? l.m.id : l.p.id} line={l} />)}
      </div>
      {s.me ? (
        <form class="composer glass" onSubmit={submit}>
          <PhotoButton />
          <input ref={input} class="composer-input" value={text} placeholder="Say something" aria-label="Message" maxLength={2000} enterKeyHint="send"
            onInput={(e) => setText((e.currentTarget as HTMLInputElement).value)} />
          <button class="send" type="submit" disabled={!text.trim()} aria-label="Send"><IconSend size={18} /></button>
        </form>
      ) : (
        <div class="composer glass composer-join">
          <button class="btn primary wide" onClick={() => update({ panel: 'join' })}>Join to chat</button>
        </div>
      )}
    </>
  );
}
