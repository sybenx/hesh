// The phone's side of the TV show (contract 0.9.20): how much someone has
// skied (so the TV knows a learner's firsts), "Did something new" for what
// no phone can tell, and a day's "On the TV" list to leave things out.
import { createPortal } from 'preact/compat';
import { useEffect, useState } from 'preact/hooks';
import { api, HttpError, uuid, type Rider, type RiderLevel } from '../api';
import { reloadDay } from '../live';
import { forgetDay, loadPlan } from '../reel';
import { itemLine, type ReelItem, type TripPlan } from '../reelPlan';
import { serverNow, state, toast, update } from '../store';
import { useStore } from './common';
import { Switch } from './entryParts';
import './entry.css';

const LEVELS: Array<{ v: Exclude<RiderLevel, null>; label: string }> = [
  { v: 'first_time', label: 'First time' },
  { v: 'a_few_times', label: 'A few times' },
  { v: 'lots', label: 'Lots' },
];

function saved(r: Rider) {
  state.riders.set(r.id, r);
  if (state.me?.rider.id === r.id) state.me = { ...state.me, rider: r };
  update({});
}

/** "How much have you skied?": three choices; tapping the chosen one again clears it. */
export function LevelPicker({ rider }: { rider: Rider }) {
  const [busy, setBusy] = useState(false);
  const mine = rider.id === state.me?.rider.id;
  const pick = async (v: RiderLevel) => {
    setBusy(true);
    try { saved(mine ? await api.updateMe({ level: v }) : await api.setLevel(rider.id, v)); }
    catch { toast("Can't reach the map right now. Try again in a minute."); }
    finally { setBusy(false); }
  };
  return (
    <div class="en-field tvb-level">
      <span>{mine ? 'How much have you skied or boarded?' : `How much has ${rider.name} skied or boarded?`}</span>
      <div class="tvb-chips" role="radiogroup">
        {LEVELS.map((l) => {
          const on = rider.level === l.v;
          return (
            <button key={l.v} type="button" role="radio" aria-checked={on} disabled={busy}
              class={`en-chip-btn${on ? ' dark' : ''}`} onClick={() => void pick(on ? null : l.v)}>{l.label}</button>
          );
        })}
      </div>
    </div>
  );
}

const IDEAS = ['Rode the chairlift alone', 'First run without help', 'Linked turns all the way down', 'Stopped without help'];

/** "Did something new": a few words about someone, shown on the TV as one of their firsts. */
export function SomethingNew({ rider, onClose }: { rider: Rider; onClose: () => void }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async (t: string) => {
    const words = t.trim();
    if (!words) return;
    setBusy(true); setError(null);
    try {
      await api.postNote({ id: uuid(), rider_id: rider.id, t: serverNow(), text: words.slice(0, 80) });
      toast(`Added to ${rider.name}'s day`);
      onClose();
      if (state.date) forgetDay(state.date);
      void reloadDay();
    } catch (e) {
      if (e instanceof HttpError && e.code === 'outside_trip') setError(`${rider.name} hasn't been out on the mountain today.`);
      else setError("Can't reach the map right now. Try again in a minute.");
    } finally { setBusy(false); }
  };
  // Over everything, whatever card it was opened from.
  return createPortal(
    <>
      <div class="en-scrim tvb-scrim" onClick={onClose} />
      <section class="en-sheet en-confirm tvb-new" role="dialog" aria-label={`Add a first for ${rider.name}`}>
        <h2>What did {rider.name} do?</h2>
        <div class="tvb-chips">
          {IDEAS.map((x) => <button key={x} type="button" class="en-chip-btn" disabled={busy} onClick={() => void send(x)}>{x}</button>)}
        </div>
        <form class="en-name-edit tvb-form" onSubmit={(e) => { e.preventDefault(); void send(text); }}>
          <input value={text} maxLength={80} placeholder="Or say it in a few words" aria-label="What they did"
            onInput={(e) => setText((e.currentTarget as HTMLInputElement).value)} />
          <button class="en-chip-btn dark" disabled={busy || !text.trim()}>{busy ? 'Adding' : 'Add'}</button>
        </form>
        {error && <p class="strong">{error}</p>}
      </section>
    </>,
    document.body,
  );
}

/** The button that opens it. */
export function SomethingNewButton({ rider, class: cls = 'en-chip-btn' }: { rider: Rider; class?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" class={cls} onClick={() => setOpen(true)}>Add a first for {rider.name}</button>
      {open && <SomethingNew rider={rider} onClose={() => setOpen(false)} />}
    </>
  );
}

async function setHidden(keys: string[]) {
  const trip = state.trip;
  if (!trip) return;
  const before = trip.tv_hidden ?? [];
  // At once on this phone; the server's answer settles it.
  state.trip = { ...trip, tv_hidden: keys };
  update({});
  try {
    const t = await api.setTvHidden(trip.id, keys);
    if (state.trip?.id === t.id) { state.trip = { ...state.trip, tv_hidden: t.tv_hidden ?? keys }; update({}); }
  } catch {
    if (state.trip?.id === trip.id) { state.trip = { ...state.trip, tv_hidden: before }; update({}); }
    toast("Can't reach the map right now. Try again in a minute.");
  }
}

/** The day's page: what the TV shows of this day, each one can be left out, or the whole day. */
export function OnTheTv() {
  const s = useStore();
  const [plan, setPlan] = useState<TripPlan | null>(null);
  const date = s.date;
  useEffect(() => {
    let live = true;
    void loadPlan().then((p) => live && setPlan(p));
    return () => { live = false; };
  }, [s.trip?.id, date, s.notes.length]);
  const day = plan?.days.find((d) => d.date === date);
  if (!s.trip || !date || !s.me || !day || day.short) return null;
  const hidden = new Set(s.trip.tv_hidden ?? []);
  const dayKey = `day:${date}`;
  const dayOff = hidden.has(dayKey);
  const toggle = (k: string, show: boolean) => {
    const next = new Set(hidden);
    if (show) next.delete(k); else next.add(k);
    void setHidden([...next]);
  };
  const items: ReelItem[] = day.items.filter((x) => x.kind !== 'met_up');
  return (
    <div class="tvb-tv">
      <h3 class="en-label">On the TV</h3>
      <div class="en-switches">
        <Switch title="Show this day" checked={!dayOff} onChange={(on) => toggle(dayKey, on)} />
        {!dayOff && items.map((x) => (
          <Switch key={x.key} title={itemLine(plan!, x)} checked={!hidden.has(x.key)} onChange={(on) => toggle(x.key, on)} />
        ))}
      </div>
    </div>
  );
}
