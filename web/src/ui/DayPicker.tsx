// The picker under the resort name: every trip (newest first) with its ride
// days, any resort, any day. The shown trip is open; older trips fold to
// "3 days" until tapped. The shown day offers its summary and its photos and
// videos as one download. Mountains with no trip yet are at the end, to look
// around.
import { useEffect, useState } from 'preact/hooks';
import type { Trip } from '../api';
import { openDay } from '../highlights';
import { loadResorts, lookAround } from '../live';
import { serverNow, update } from '../store';
import { dayName, localDate, rangeLabel } from '../time';
import { useEscape, useStore } from './common';
import { IcDownload, IcStats } from './entryParts';
import './entry.css';

const todayFor = (t: Trip) => localDate(serverNow(), t.resort.timezone);

export function DayPicker() {
  const s = useStore();
  const open = s.panel === 'days';
  const [unfolded, setUnfolded] = useState<Set<string>>(new Set());
  const close = () => update({ panel: null });
  useEscape(close, open);
  useEffect(() => {
    if (!open) return;
    setUnfolded(new Set());
    if (!s.resorts.length) void loadResorts();
  }, [open]);
  if (!open) return null;

  const pick = (t: Trip, d: string) => {
    update({ panel: null });
    openDay(t, d);
  };
  const lookable = s.resorts;

  return (
    <>
      <div class="en-scrim light" onClick={close} />
      <div class="en-popover glass" role="dialog" aria-label="Trips and days">
        {s.trips.map((t) => {
          const today = todayFor(t);
          const shown = t.id === s.trip?.id;
          const isOpen = shown || t.status === 'current' || unfolded.has(t.id);
          const days = [...(shown ? s.days : t.days)].reverse();
          const info = (d: string) => t.day_info?.find((x) => x.date === d);
          // The shown day's download: the trip list's count, else what the map has loaded.
          const shownInfo = shown && s.date ? info(s.date) : undefined;
          const zip = shownInfo ? shownInfo.media_zip_url : shown ? s.mediaZipUrl : null;
          const count = shownInfo ? shownInfo.media_count : s.media.size;
          return (
            <section key={t.id} class="en-trip" aria-label={t.resort.name}>
              <div class="en-trip-head"><b>{t.resort.name}</b><small>{rangeLabel(t.start_date, t.end_date, today)}</small></div>
              {isOpen ? (
                <div role="listbox" aria-label={`Days at ${t.resort.name}`}>
                  {days.map((d) => {
                    const on = shown && d === s.date;
                    const live = t.status === 'current' && d === today;
                    return (
                      <button type="button" key={d} role="option" aria-selected={on} class={`en-day${on ? ' on' : ''}`} onClick={() => pick(t, d)}>
                        <span>{dayName(d, today, 'long')}</span>
                        {live && <small class="en-live"><i />Live</small>}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <button type="button" class="en-day" onClick={() => setUnfolded(new Set([...unfolded, t.id]))} aria-expanded={false}>
                  <span>{t.days.length === 1 ? '1 day' : `${t.days.length} days`}</span>
                </button>
              )}
              {shown && s.date && (
                <div class="en-trip-actions">
                  <button type="button" class="en-day-action" onClick={() => update({ panel: 'summary' })}>
                    <IcStats size={18} />{s.me ? 'See your day' : 'See the day'}
                  </button>
                  {zip && count > 0 && (
                    <a class="en-day-action" href={zip} download>
                      <IcDownload size={18} />
                      Save {s.date === today ? "today's" : "this day's"} {count === 1 ? 'photo' : `${count} photos and videos`}
                    </a>
                  )}
                </div>
              )}
            </section>
          );
        })}
        {lookable.length > 0 && (
          <section class="en-trip en-mountains" aria-label="Mountains">
            <div class="en-trip-head"><b>Mountains</b><small>Look around</small></div>
            {lookable.map((r) => {
              const on = !s.trip && s.lookResort === r.id;
              return (
                <button type="button" key={r.id} class={`en-day${on ? ' on' : ''}`} aria-pressed={on} onClick={() => { update({ panel: null }); lookAround(r.id); }}>
                  <span>{r.name}</span>
                  {r.hidden && <small class="en-muted">Hidden</small>}
                </button>
              );
            })}
          </section>
        )}
      </div>
    </>
  );
}
