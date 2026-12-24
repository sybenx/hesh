// The Photos page (panel 'photos', the picture button over Chat on the map):
// everyone's photos and videos from every trip, newest trip first, by day.
// Add is at the top; each trip has its own Save all.
import { useEffect, useState } from 'preact/hooks';
import { api, type Media } from '../api';
import { serverNow, update } from '../store';
import { dayName, localDate, rangeLabel } from '../time';
import { AddMediaButton, AddProgress } from './AddMedia';
import { useEscape, useStore } from './common';
import { IcBack } from './entryParts';
import { openMediaList } from './MediaViewer';
import { MediaTiles, SaveAll } from './RiderPhotos';

/** A trip's photos, newest first; null when they couldn't be loaded. */
type Got = Map<string, { list: Media[]; zip: string | null } | null>;

/** Every trip's photos, fetched again when some are added or arrive while the page is open. */
function useAllPhotos(open: boolean): Got {
  const s = useStore();
  const [got, setGot] = useState<Got>(new Map());
  const ids = s.trips.map((t) => t.id).join();
  // Adding: the previews are all there once the first file itself starts going, and again at the end.
  const adding = s.adding ? `${s.adding.n}${s.adding.part !== null}` : '';
  const arrived = open ? [...s.media.values()].filter((m) => m.preview_url).map((m) => `${m.id}${m.original_url ? '+' : ''}`).join() : '';
  useEffect(() => {
    if (!open) return;
    let on = true;
    for (const id of ids ? ids.split(',') : []) {
      api.tripMedia(id).then(
        (r) => on && setGot((g) => new Map(g).set(id, { list: r.media.filter((m) => m.preview_url).sort((a, b) => b.taken_at - a.taken_at), zip: r.zip_url })),
        // What loaded before stays.
        () => on && setGot((g) => (g.get(id) ? g : new Map(g).set(id, null))),
      );
    }
    return () => { on = false; };
  }, [open, ids, adding, arrived, s.online]);
  return got;
}

function byDay(list: Media[], tz: string): [string, Media[]][] {
  const days = new Map<string, Media[]>();
  for (const m of list) {
    const d = localDate(m.taken_at, tz);
    days.set(d, [...(days.get(d) ?? []), m]);
  }
  return [...days];
}

export function Photos() {
  const s = useStore();
  const open = s.panel === 'photos';
  const got = useAllPhotos(open);
  const close = () => update({ panel: null });
  useEscape(close, open && !s.viewer);
  if (!open) return null;
  // In order from the top: a trip still loading holds back the ones under it, so nothing jumps.
  const waiting = s.trips.findIndex((t) => !got.has(t.id));
  const loading = waiting >= 0 || s.phase === 'loading';
  const trips = (waiting >= 0 ? s.trips.slice(0, waiting) : s.trips)
    .flatMap((t) => { const g = got.get(t.id); return g?.list.length ? [{ t, ...g }] : []; });
  const failed = s.trips.some((t) => got.get(t.id) === null);
  const all = trips.flatMap((x) => x.list);
  return (
    <section class="en-overlay" role="dialog" aria-label="Photos">
      <div class="en-scroll">
        <div class="en-body top you ph-page">
          <div class="en-you-top"><button type="button" class="en-back" onClick={close}><IcBack />Map</button></div>
          <div class="ph-head"><h1 class="en-display">Photos</h1><AddMediaButton /></div>
          <AddProgress />
          {trips.map(({ t, list, zip }) => {
            const today = localDate(serverNow(), t.resort.timezone);
            // Only the ones that are all here: the rest aren't in the download yet.
            const n = list.filter((m) => m.original_url).length;
            return (
              <section key={t.id} class="ph-trip" aria-label={t.resort.name}>
                <div class="ph-trip-head">
                  <div><h2>{t.resort.name}</h2><small>{rangeLabel(t.start_date, t.end_date, today)}</small></div>
                  {zip && n > 0 && <SaveAll zip={zip} label={n > 1 ? `Save all ${n}` : 'Save'} />}
                </div>
                {byDay(list, t.resort.timezone).map(([d, items]) => (
                  <div key={d}>
                    <h3>{dayName(d, today, 'long')}</h3>
                    <MediaTiles list={items} open={(id) => openMediaList(all, id)} />
                  </div>
                ))}
              </section>
            );
          })}
          {failed ? <p class="en-text" role="status">{all.length ? "Some photos didn't load." : "The photos didn't load."} Check your connection and open this again.</p>
            : loading ? <p class="en-text" role="status">Loading</p>
            : !all.length && <p class="en-text">No photos yet.</p>}
        </div>
      </div>
    </section>
  );
}
