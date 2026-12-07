// "Compare your day with the others?" (step 5): asked once, the first time
// the shown day has someone else's runs next to your own. The answer goes to
// the server (`Rider.compare`); You has the switch to change it later.
import { useState } from 'preact/hooks';
import { api } from '../api';
import { state, toast, update } from '../store';
import { useStore } from './common';
import './entry.css';

/** My answer as the server last said: true, false, null (not asked), undefined (a server that doesn't ask). */
export function myCompare(): boolean | null | undefined {
  const me = state.me;
  if (!me) return undefined;
  return (state.riders.get(me.rider.id) ?? me.rider).compare;
}

/** Answer it (the ask, or the switch in You). Resolves false when it could not be saved. */
export async function setCompare(on: boolean): Promise<boolean> {
  try {
    const r = await api.updateMe({ compare: on });
    state.riders.set(r.id, r);
    if (state.me) state.me = { ...state.me, rider: r };
    update({});
    return true;
  } catch {
    toast("Couldn't save that. Check the connection and try again.");
    return false;
  }
}

export function CompareAsk() {
  const s = useStore();
  const [done, setDone] = useState(false);
  const meId = s.me?.rider.id;
  if (done || !meId || myCompare() !== null) return null;
  if (s.panel !== null && s.panel !== 'summary' && s.panel !== 'you') return null;
  if (s.highlights || s.selected) return null;
  // Something to compare: my runs and someone else's on the shown day.
  const runs = (id: string) => (s.stats.get(id)?.run_count ?? 0) > 0;
  if (!runs(meId) || ![...s.stats.keys()].some((id) => id !== meId && s.riders.has(id) && runs(id))) return null;

  const answer = (on: boolean) => { setDone(true); void setCompare(on); };
  return (
    <div class="en-overlay-ask">
      <div class="en-scrim" />
      <section class="en-sheet en-confirm en-ask" role="alertdialog" aria-label="Compare your day with the others?">
        <h2>Compare your day with the others?</h2>
        <p>See who went fastest and who has the most drop. Only people who say yes are compared. You can change this later by tapping your picture.</p>
        <button type="button" class="en-big primary" onClick={() => answer(true)}>Yes, compare me</button>
        <button type="button" class="en-big" onClick={() => answer(false)}>No thanks</button>
      </section>
    </div>
  );
}
