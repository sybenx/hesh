// Adding or changing one of the group's named places: its name, Save, Delete.
// The pin on the map moves by dragging it or tapping somewhere else.
import { useEffect, useRef, useState } from 'preact/hooks';
import { deleteSpot, keepPinInSight, saveSpot } from '../spots';
import { update } from '../store';
import { useEscape, useStore } from './common';
import { IconClose } from './icons';

const close = () => update({ panel: null, spotEdit: null });

export function SpotCard() {
  const e = useStore().spotEdit;
  return e ? <Card key={e.id} name={e.name} isNew={e.isNew} /> : null;
}

function Card({ name: was, isNew }: { name: string; isNew: boolean }) {
  const [name, setName] = useState(was);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sure, setSure] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEscape(close, true);
  useEffect(() => {
    if (isNew) input.current?.focus();
    // The keyboard coming up moves the card.
    const up = () => setTimeout(keepPinInSight, 100);
    window.visualViewport?.addEventListener('resize', up);
    return () => window.visualViewport?.removeEventListener('resize', up);
  }, []);
  const run = async (what: () => Promise<void>, failed: string) => {
    setBusy(true);
    setError(null);
    try { await what(); } catch { setError(failed); setBusy(false); }
  };
  const save = (ev: Event) => {
    ev.preventDefault();
    if (name.trim() && !busy) void run(() => saveSpot(name.trim()), "That didn't save. Check your signal and try again.");
  };
  return (
    <section class="card glass spot-card" aria-label={isNew ? 'New place' : was}>
      <div class="trail-head">
        <div class="grow-col"><h2>{isNew ? 'New place' : was}</h2><small>Tap the map to move it</small></div>
        <button class="icon-btn" aria-label="Close" onClick={close}><IconClose size={18} /></button>
      </div>
      <form onSubmit={save}>
        <label class="field">
          <input ref={input} aria-label="Name" value={name} maxLength={40} placeholder="Name" autocapitalize="words" autocomplete="off" enterkeyhint="done"
            onInput={(ev) => setName((ev.currentTarget as HTMLInputElement).value)} />
        </label>
        {error && <p class="error" role="alert">{error}</p>}
        <div class="sheet-actions">
          {!isNew && (
            <button type="button" class="btn tone-danger" disabled={busy}
              onClick={() => (sure ? void run(deleteSpot, "That didn't delete. Check your signal and try again.") : setSure(true))}>
              {sure ? 'Yes, delete for everyone' : 'Delete'}
            </button>
          )}
          <button type="submit" class="btn primary" disabled={busy || !name.trim()}>Save</button>
        </div>
      </form>
    </section>
  );
}
