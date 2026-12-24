// A rider's photos and videos from the whole trip, under the buttons on
// their card (RiderSheet.tsx), newest first like their runs: the first row peeks out, pull the card up
// for the rest. Save all downloads every original at once.
import { useEffect, useState } from 'preact/hooks';
import { api, type Media } from '../api';
import { state } from '../store';
import { openMediaList } from './MediaViewer';
import { IconDownload, IconPlay } from './icons';

export type RiderPhotos = { list: Media[]; zip: string | null };

/** Their trip's photos and videos, fetched again when one of theirs arrives or changes. */
export function useRiderPhotos(id: string | null): RiderPhotos | null {
  const tripId = state.trip?.id ?? null;
  // New or finished items of theirs on the shown day come in over the stream.
  const theirs = [...state.media.values()].filter((m) => m.rider_id === id && m.preview_url).map((m) => `${m.id}${m.original_url ? '+' : ''}`).join();
  const [got, setGot] = useState<{ key: string; v: RiderPhotos } | null>(null);
  const key = `${tripId}|${id}`;
  useEffect(() => {
    if (!tripId || !id) return;
    let live = true;
    api.tripMedia(tripId, id).then(
      (r) => live && setGot({ key, v: { list: r.media.filter((m) => m.preview_url).reverse(), zip: r.zip_url } }),
      () => live && setGot((g) => (g?.key === key ? g : { key, v: { list: [], zip: null } })),
    );
    return () => { live = false; };
  }, [key, theirs]);
  return got?.key === key ? got.v : null;
}

export function SaveAll({ zip, label = 'Save all' }: { zip: string; label?: string }) {
  return <a class="btn save-all" href={zip} download><IconDownload size={18} /> {label}</a>;
}

/** Square pictures, three across; a tap opens one full screen. */
export function MediaTiles({ list, open }: { list: Media[]; open: (id: string) => void }) {
  return (
    <ul class="rider-photos" aria-label="Photos and videos">
      {list.map((m) => (
        <li key={m.id}>
          <button type="button" aria-label={m.kind === 'video' ? 'Video' : 'Photo'} onClick={() => open(m.id)}>
            <img src={m.preview_url ?? undefined} alt="" loading="lazy" draggable={false} />
            {m.kind === 'video' && <span class="rp-play" aria-hidden="true"><IconPlay /></span>}
          </button>
        </li>
      ))}
    </ul>
  );
}

export function PhotoGrid({ list }: { list: Media[] }) {
  if (!list.length) return null;
  const what = list.some((m) => m.kind === 'video') ? 'Photos and videos' : 'Photos';
  return (
    <>
    <h3 class="label rp-head">{what} · {list.length}</h3>
    <MediaTiles list={list} open={(id) => openMediaList(list, id)} />
    </>
  );
}

