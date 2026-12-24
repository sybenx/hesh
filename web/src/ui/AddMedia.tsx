// Adding photos and videos by hand. AddMediaButton sits at the top of Photos,
// with what's on its way under it (AddProgress); AddMedia is the page after picking: each one's
// picture and when it was taken, to check, and Add.
import { useEffect, useRef, useState } from 'preact/hooks';
import { addPicked, canAddMedia, clearPicks, onTrack, pickFiles, picks, rideDays, removeUnfinished, trackTimes, unfinished, type Pick } from '../addMedia';
import { appInfo, appPlatform } from '../nativeApp';
import { serverNow, update } from '../store';
import { dayName, dtf, localDate, zonedMs } from '../time';
import { useEscape, useStore } from './common';
import { IcBack, IcPlus } from './entryParts';

export function AddMediaButton() {
  useStore();
  const input = useRef<HTMLInputElement>(null);
  const [opening, setOpening] = useState(false);
  if (!canAddMedia()) return null;
  // The Android app's picker takes one kind; asked for anything, it offers both. Before 0.6.4 it also took one file at a time.
  const android = appPlatform() === 'android';
  const many = !android || appInfo()?.pick_many === true;
  return (
    <>
      <button type="button" class="en-mid primary ph-add" disabled={opening} onClick={() => input.current?.click()}>
        <IcPlus size={18} />{opening ? 'Opening' : 'Add'}
      </button>
      <input ref={input} type="file" accept={android ? '*/*' : 'image/*,video/*'} multiple={many} hidden onChange={(e) => {
        const el = e.currentTarget as HTMLInputElement;
        const files = [...(el.files ?? [])];
        el.value = '';
        setOpening(true);
        void pickFiles(files).finally(() => setOpening(false));
      }} />
    </>
  );
}

/** What's on its way, and what was cut off. */
export function AddProgress() {
  const s = useStore();
  if (!canAddMedia()) return null;
  const a = s.adding;
  const cut = unfinished();
  if (!a && !cut.length) return null;
  const pct = a?.part != null ? `${Math.floor(a.part * 100)}%` : '';
  const what = a ? (a.of > 1 ? `Adding ${a.n} of ${a.of}` : `Adding your ${a.kind}`) : '';
  const one = cut.length === 1;
  return (
    <div class="am-block">
      {a && (
        <div class="am-going" role="status">
          <div class="am-line"><span>{a.waiting ? 'Waiting for a connection' : what}</span><span class="am-pct">{pct}</span></div>
          <div class="en-bar"><span class="am-fill" style={{ width: pct || '0%' }} /></div>
          <small class="am-keep">Keep Hesh open until it's done.</small>
        </div>
      )}
      {!a && cut.length > 0 && (
        <div class="am-line am-cut">
          <span>{one ? `Your ${clock(cut[0].body.taken_at)} ${cut[0].body.kind} stopped partway. Add it again to finish.` : `${cut.length} stopped partway. Add the same ones again to finish.`}</span>
          <button type="button" class="en-pill-btn" onClick={() => void removeUnfinished()}>Remove</button>
        </div>
      )}
    </div>
  );
}

/** "8:24 AM" on the mountain's clock, to say which one. */
function clock(t: number): string {
  const day = rideDays().find((d) => localDate(t, d.trip.resort.timezone) === d.date);
  return dtf('en-US', { hour: 'numeric', minute: '2-digit', timeZone: day?.trip.resort.timezone }).format(t);
}

/** "13:42" on the resort's clock, what a time field holds. */
function wall(t: number, tz: string): string {
  return dtf('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: tz }).format(t);
}

function Item({ p, onChange }: { p: Pick; onChange: () => void }) {
  const days = rideDays();
  const tz = p.day.trip.resort.timezone;
  const [track, setTrack] = useState<number[] | null>(null);
  useEffect(() => {
    let on = true;
    setTrack(null);
    void trackTimes(p.day).then((x) => on && setTrack(x));
    return () => { on = false; };
  }, [p.day.trip.id, p.day.date]);
  const id = `${p.day.trip.id}|${p.day.date}`;
  const setDay = (v: string) => {
    const d = days.find((x) => `${x.trip.id}|${x.date}` === v);
    if (!d) return;
    if (p.t !== null) {
      const [h, m] = wall(p.t, tz).split(':').map(Number);
      p.t = zonedMs(d.date, h, m, d.trip.resort.timezone);
    }
    p.day = d;
    onChange();
  };
  const setTime = (v: string) => {
    const [h, m] = v.split(':').map(Number);
    p.t = v ? zonedMs(p.day.date, h, m, tz) : null;
    onChange();
  };
  const note = p.t === null ? `Pick the time this was ${p.kind === 'video' ? 'filmed' : 'taken'}.`
    : p.t > serverNow() ? "That time hasn't come yet."
    : p.t === p.already ? "You've already added this one. Change the time if it was wrong."
    : track && p.lat === undefined && !onTrack(p.t, track) ? "It will be in the day's photos and videos but not on the map, because Hesh doesn't know where you were then. Change the time if it's wrong."
    : null;
  return (
    <div class="am-item">
      {p.still.shown ? <img class="am-still" src={p.stillUrl} alt="" /> : <div class="am-still am-blank">{p.file.name}</div>}
      <div class="am-when">
        <span class="am-label">{p.kind === 'video' ? 'Filmed' : 'Taken'}</span>
        <select aria-label="Day" value={id} onChange={(e) => setDay((e.currentTarget as HTMLSelectElement).value)}>
          {days.map((d) => (
            <option key={`${d.trip.id}|${d.date}`} value={`${d.trip.id}|${d.date}`}>
              {dayName(d.date, localDate(serverNow(), d.trip.resort.timezone))}
            </option>
          ))}
        </select>
        <input type="time" aria-label="Time" value={p.t === null ? '' : wall(p.t, tz)} onChange={(e) => setTime((e.currentTarget as HTMLInputElement).value)} />
      </div>
      {note && <p class="am-note">{note}</p>}
    </div>
  );
}

export function AddMedia() {
  const s = useStore();
  const [, redraw] = useState(0);
  const open = s.panel === 'add-media' && picks.length > 0;
  const close = () => { clearPicks(); update({ panel: 'photos' }); };
  useEscape(close, open);
  if (!open) return null;
  const ready = picks.every((p) => p.t !== null && p.t <= serverNow());
  const fresh = picks.filter((p) => p.t !== p.already).length;
  const videos = picks.filter((p) => p.kind === 'video').length;
  const one = picks.length === 1;
  const title = one ? (videos ? 'Add a video' : 'Add a photo')
    : `Add ${picks.length} ${videos === picks.length ? 'videos' : videos ? 'photos and videos' : 'photos'}`;
  return (
    <section class="en-overlay" role="dialog" aria-label={title}>
      <div class="en-scroll">
        <div class="en-body top you">
          <div class="en-you-top"><button type="button" class="en-back" onClick={close}><IcBack />Photos</button></div>
          <h1 class="en-display am-title">{title}</h1>
          {picks.map((p) => <Item key={p.key} p={p} onChange={() => redraw((n) => n + 1)} />)}
        </div>
      </div>
      <div class="am-foot">
        <button type="button" class="en-big primary" disabled={!ready || !fresh} onClick={() => { addPicked(); update({ panel: 'photos' }); }}>Add</button>
      </div>
    </section>
  );
}
