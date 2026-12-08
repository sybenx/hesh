// Add a Garmin watch day: pick .fit files exported from Garmin Connect; each
// goes up to POST /api/import/fit with a progress line, and the days added
// from this phone stay listed.
import { useEffect, useRef, useState } from 'preact/hooks';
import { HttpError } from '../api';
import { getToken } from '../auth';
import { refreshTripsSoon, reloadDay } from '../live';
import { update } from '../store';
import type { components } from '../generated/api';
import { useEscape, useStore } from './common';
import { fmt } from './format';
import { IcCheck, IcClose, IcDownload, IcNext } from './entryParts';
import { openCompare } from './Compare';
import './entry.css';
import { filesInZip } from '../unzip';

type FitResult = components['schemas']['FitImportResult'];

interface Item {
  key: string;
  file: string;
  status: 'sending' | 'done' | 'failed';
  pct?: number;
  result?: FitResult;
  error?: string;
}

const KEY = 'corduroy.fitImports';
function saved(): Item[] {
  try { return (JSON.parse(localStorage.getItem(KEY) ?? '[]') as Item[]).filter((i) => i.status === 'done'); } catch { return []; }
}
function keep(items: Item[]) {
  try { localStorage.setItem(KEY, JSON.stringify(items.filter((i) => i.status === 'done').slice(0, 30))); } catch { /* fine */ }
}

/** POST the file with upload progress (fetch has none). */
function upload(file: File, onPct: (p: number) => void): Promise<FitResult> {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', '/api/import/fit');
    x.setRequestHeader('Content-Type', 'application/vnd.ant.fit');
    x.setRequestHeader('Accept', 'application/json');
    const t = getToken();
    if (t) x.setRequestHeader('Authorization', `Bearer ${t}`);
    x.upload.onprogress = (e) => { if (e.lengthComputable) onPct(Math.min(99, Math.round((e.loaded / e.total) * 100))); };
    x.onload = () => {
      let body: { error?: string; message?: string } | FitResult | null = null;
      try { body = JSON.parse(x.responseText); } catch { /* not json */ }
      if (x.status >= 200 && x.status < 300 && body) resolve(body as FitResult);
      else {
        const b = body as { error?: string; message?: string } | null;
        reject(new HttpError(x.status, b?.error, Number(x.getResponseHeader('Retry-After')) || undefined, b?.message));
      }
    };
    x.onerror = () => reject(new Error('network'));
    x.send(file);
  });
}

function fitError(e: unknown): string {
  if (e instanceof HttpError) {
    if (e.code === 'too_large' || e.status === 413) return 'That file is too big for one go.';
    if (e.code === 'invalid' || e.status === 422) return "That isn't a watch file Hesh can read. Pick the file Garmin Connect downloaded.";
    if (e.status === 401) return 'This phone needs to join again.';
    if (e.status >= 500) return 'Something went wrong on the server. Try again in a moment.';
  }
  return "Can't reach the map right now. Check the connection and try again.";
}

function dateLabel(date: string | null, t: number): string {
  const at = date ? new Date(`${date}T12:00:00`) : new Date(t);
  return new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'short', day: 'numeric' }).format(at);
}

/** One line per ride day the file went to (a file can span two days). */
function lines(i: Item): { title: string; detail: string; ok: boolean; day?: { trip_id: string; date: string } }[] {
  const r = i.result;
  if (!r) return [{ title: i.file, detail: detail(i), ok: false }];
  const days = r.days ?? [];
  if (!r.duplicate && r.points > 0 && days.length) {
    return days.map((d) => ({
      title: dateLabel(d.date, r.start),
      detail: `${d.run_count} ${d.run_count === 1 ? 'run' : 'runs'} · ${fmt.height(d.vertical_m)} downhill`,
      ok: true,
      day: { trip_id: d.trip_id, date: d.date },
    }));
  }
  return [{ title: dateLabel(days[0]?.date ?? null, r.start), detail: detail(i), ok: !r.duplicate && r.points > 0 }];
}

function detail(i: Item): string {
  if (i.status === 'sending') return `Adding… ${i.pct ?? 0}%`;
  if (i.status === 'failed') return i.error ?? "That didn't work.";
  const r = i.result!;
  if (r.duplicate) return 'Already added';
  if (r.points <= 0) return 'Nothing in it was at a mountain';
  const mins = Math.max(1, Math.round((r.end - r.start) / 60_000));
  return mins < 90 ? `${mins} minutes of riding` : `${Math.round(mins / 60)} hours of riding`;
}

export function Garmin() {
  const s = useStore();
  const open = s.panel === 'garmin';
  const [items, setItems] = useState<Item[]>(saved);
  const input = useRef<HTMLInputElement>(null);
  const back = () => update({ panel: s.me ? 'settings' : null });
  useEscape(back, open);
  useEffect(() => { if (open) setItems((cur) => (cur.some((i) => i.status === 'sending') ? cur : saved())); }, [open]);
  if (!open) return null;

  const set = (key: string, patch: Partial<Item>) => setItems((cur) => {
    const next = cur.map((i) => (i.key === key ? { ...i, ...patch } : i));
    keep(next);
    return next;
  });

  const add = async (files: FileList | null | undefined) => {
    if (!files?.length) return;
    const picked = [...files];
    if (input.current) input.current.value = '';
    // Garmin Connect's website downloads the day as a .zip: send the .fit files inside it.
    const list: File[] = [];
    for (const f of picked) {
      if (!/\.zip$/i.test(f.name)) { list.push(f); continue; }
      try {
        const fits = await filesInZip(f, '.fit');
        list.push(...(fits.length ? fits : [f]));
      } catch { list.push(f); }
    }
    const fresh = list.map((f, n) => ({ key: `${Date.now()}-${n}`, file: f.name, status: 'sending' as const, pct: 0 }));
    setItems((cur) => [...fresh, ...cur]);
    let added = false;
    for (let n = 0; n < list.length; n++) {
      const key = fresh[n].key;
      try {
        const r = await upload(list[n], (pct) => set(key, { pct }));
        set(key, { status: 'done', result: r, pct: 100 });
        if (r.points > 0 && !r.duplicate) added = true;
      } catch (e) {
        set(key, { status: 'failed', error: fitError(e) });
      }
    }
    if (added) { void reloadDay(); refreshTripsSoon(0); }
  };

  return (
    <>
      <div class="en-scrim" onClick={back} />
      <section class="en-sheet tall" role="dialog" aria-label="Add a Garmin watch day">
        <header class="en-sheet-head">
          <h2>Add a Garmin watch day</h2>
          <button type="button" class="en-icon-btn" aria-label="Close" onClick={back}><IcClose /></button>
        </header>
        <div class="en-sheet-body">
          <p class="en-text">Download the day from Garmin Connect and pick the file here. Its runs join your track for that day, and your phone's own numbers stay so you can compare.</p>
          <button type="button" class="en-big primary" onClick={() => input.current?.click()}>Choose the file</button>
          <input ref={input} type="file" multiple accept=".fit,.zip,application/vnd.ant.fit,application/zip,application/octet-stream" hidden
            onChange={(e) => void add((e.currentTarget as HTMLInputElement).files)} />
          {items.length > 0 && (
            <>
              <h3 class="en-label">Added</h3>
              <div class="en-rows tight" aria-live="polite">
                {items.flatMap((i) => lines(i).map((l, n) => {
                  const body = (
                    <>
                      <span class={`en-row-icon${l.ok ? ' ok' : ''}`}>{i.status === 'done' ? <IcCheck /> : <IcDownload />}</span>
                      <span class="en-row-text">
                        <b class={l.ok ? 'tone-ok' : i.status === 'failed' ? 'tone-danger' : ''}>{l.title}</b>
                        <small>{l.detail}</small>
                      </span>
                    </>
                  );
                  const day = l.day;
                  return day ? (
                    <button type="button" class="en-row" key={`${i.key}-${n}`} onClick={() => void openCompare(day.trip_id, day.date, 'garmin')}>
                      {body}
                      <span class="en-row-end word">Compare<IcNext /></span>
                    </button>
                  ) : <div class="en-row" key={`${i.key}-${n}`}>{body}</div>;
                }))}
              </div>
            </>
          )}
        </div>
      </section>
    </>
  );
}

