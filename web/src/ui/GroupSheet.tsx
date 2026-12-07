// Group settings, for organizers only: the group's name and code, riders,
// trips and areas. Reached from the You sheet.
import { useEffect, useState } from 'preact/hooks';
import { api, HttpError, type ResortSummary, type Rider, type Trip } from '../api';
import { afterGroupChange } from '../live';
import { state, toast, update } from '../store';
import { localDate, rangeLabel } from '../time';
import { serverNow } from '../store';
import { Avatar, useEscape, useStore } from './common';
import { IconChevron, IconClose } from './icons';

function plain(e: unknown): string {
  if (e instanceof HttpError) {
    if (e.code === 'last_organizer') return 'The group needs at least one organizer. Make someone else an organizer first.';
    if (e.status === 403) return 'Only organizers can do that.';
    if (e.status === 404) return "That's already gone.";
    if (e.status === 422) return "That didn't work. Check it and try again.";
    if (e.status >= 500) return 'Something went wrong on the server. Try again in a moment.';
  }
  return "Can't reach the map right now. Check the connection and try again.";
}

type Confirm =
  | { kind: 'rider'; rider: Rider }
  | { kind: 'trip'; trip: Trip };

export function GroupSheet() {
  const s = useStore();
  const open = s.panel === 'group' && !!s.me?.rider.organizer;
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [resorts, setResorts] = useState<ResortSummary[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const back = () => update({ panel: 'settings' });
  const close = () => update({ panel: null });
  useEscape(() => (confirm ? setConfirm(null) : close()), open);

  useEffect(() => {
    if (!open) return;
    setName(s.me?.group.name ?? ''); setCode(''); setError(null); setConfirm(null);
    api.resorts().then((r) => setResorts([...r.resorts].sort((a, b) => a.name.localeCompare(b.name))), () => setResorts([]));
    void afterGroupChange();
  }, [open]);

  if (!open) return null;
  const meId = s.me!.rider.id;
  const riders = [...s.riders.values()].sort((a, b) => Number(b.organizer) - Number(a.organizer) || a.name.localeCompare(b.name));

  const run = async (key: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(key); setError(null);
    try { await fn(); if (done) toast(done); return true; }
    catch (e) { setError(plain(e)); return false; }
    finally { setBusy(null); }
  };

  const saveName = (e: Event) => {
    e.preventDefault();
    const n = name.trim();
    if (!n || n === s.me!.group.name) return;
    void run('name', async () => {
      const g = await api.updateGroup({ name: n });
      if (state.me) update({ me: { ...state.me, group: { ...state.me.group, name: g.name } } });
    }, 'Group name saved.');
  };
  const saveCode = (e: Event) => {
    e.preventDefault();
    if (code.trim().length < 4) { setError('A code needs at least 4 characters.'); return; }
    void run('code', async () => { await api.updateGroup({ code: code.trim() }); setCode(''); }, 'New code saved. Share it with anyone who still needs to join.');
  };

  if (confirm) {
    const isRider = confirm.kind === 'rider';
    const text = isRider
      ? `Remove ${confirm.rider.name} and everything they recorded?`
      : `Remove the ${confirm.trip.resort.name} trip (${rangeLabel(confirm.trip.start_date, confirm.trip.end_date, localDate(serverNow(), confirm.trip.resort.timezone))}) and everything recorded on it?`;
    const detail = isRider
      ? 'Their tracks, photos, videos and messages go away, and their phone stops sending.'
      : 'Chat messages stay. This is for test trips.';
    const go = async () => {
      const ok = await run('confirm', async () => {
        if (confirm.kind === 'rider') { await api.removeRider(confirm.rider.id); await afterGroupChange({ removedRider: confirm.rider.id }); }
        else { await api.removeTrip(confirm.trip.id); await afterGroupChange(); }
      }, isRider ? `${confirm.rider.name} was removed.` : 'Trip removed.');
      if (ok) setConfirm(null);
    };
    return (
      <>
        <div class="scrim" onClick={() => setConfirm(null)} />
        <section class="dialog glass" role="alertdialog" aria-label="Confirm">
          <header class="dialog-head"><h2>{isRider ? 'Remove rider' : 'Remove trip'}</h2></header>
          <div class="dialog-body">
            <p class="confirm-q">{text}</p>
            <p>{detail}</p>
            {error && <p class="error" role="alert">{error}</p>}
            <button class="btn danger wide" disabled={busy === 'confirm'} onClick={go}>{busy === 'confirm' ? 'Removing' : 'Remove'}</button>
            <button class="btn wide" disabled={busy === 'confirm'} onClick={() => { setConfirm(null); setError(null); }}>Keep</button>
          </div>
        </section>
      </>
    );
  }

  return (
    <>
      <div class="scrim" onClick={close} />
      <section class="dialog glass group-sheet" role="dialog" aria-label="Group settings">
        <header class="dialog-head">
          <button class="icon-btn" aria-label="Back to Settings" onClick={back}><IconChevron size={18} dir="left" /></button>
          <h2 class="grow">Group</h2>
          <button class="icon-btn" aria-label="Close" onClick={close}><IconClose size={18} /></button>
        </header>
        <div class="dialog-body">
          {error && <p class="error" role="alert">{error}</p>}
          <form class="field" onSubmit={saveName}>
            <span>Group name</span>
            <div class="inline">
              <input value={name} maxLength={48} onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)} />
              {name.trim() && name.trim() !== s.me!.group.name && <button class="btn primary" disabled={busy === 'name'}>{busy === 'name' ? 'Saving' : 'Save'}</button>}
            </div>
          </form>
          <form class="field" onSubmit={saveCode}>
            <span>Group code</span>
            <div class="inline">
              <input value={code} placeholder="New code" autoCapitalize="characters" autoComplete="off" spellcheck={false} maxLength={64}
                onInput={(e) => setCode((e.currentTarget as HTMLInputElement).value)} />
              {code.trim() && <button class="btn primary" disabled={busy === 'code'}>{busy === 'code' ? 'Saving' : 'Change'}</button>}
            </div>
            <p class="hint">People who already joined keep working.</p>
          </form>

          <div class="field">
            <span>Riders</span>
            <ul class="list">
              {riders.map((r) => (
                <li key={r.id}>
                  <Avatar r={r} size={32} />
                  <div class="list-main"><b>{r.name}{r.id === meId ? ' (you)' : ''}</b>{r.organizer && <small>Organizer</small>}</div>
                  {(r.id !== meId || riders.filter((x) => x.organizer).length > 1) && (
                    <button class="link" disabled={busy === 'org' + r.id} onClick={() => void run('org' + r.id, async () => { await api.setOrganizer(r.id, !r.organizer); await afterGroupChange(); })}>
                      {r.id === meId ? 'Step down as organizer' : r.organizer ? 'Remove as organizer' : 'Make organizer'}
                    </button>
                  )}
                  {r.id !== meId && <button class="link danger" onClick={() => { setError(null); setConfirm({ kind: 'rider', rider: r }); }}>Remove</button>}
                </li>
              ))}
            </ul>
          </div>

          <div class="field">
            <span>Trips</span>
            {!s.trips.length ? <p class="hint">No trips yet.</p> : (
              <ul class="list">
                {s.trips.map((t) => (
                  <li key={t.id}>
                    <div class="list-main"><b>{t.resort.name}</b><small>{rangeLabel(t.start_date, t.end_date, localDate(serverNow(), t.resort.timezone))}{t.status === 'current' ? ' · On now' : ''}</small></div>
                    <button class="link danger" onClick={() => { setError(null); setConfirm({ kind: 'trip', trip: t }); }}>Remove trip</button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div class="field">
            <span>Areas</span>
            {resorts === null ? <p class="hint">Loading</p> : (
              <ul class="list">
                {resorts.map((r) => (
                  <li key={r.id} class={r.hidden ? 'is-hidden' : ''}>
                    <div class="list-main"><b>{r.name}</b>{r.hidden && <small>Hidden</small>}</div>
                    <button class="link" disabled={busy === 'res' + r.id} onClick={() => void run('res' + r.id, async () => {
                      const u = await api.setResortHidden(r.id, !r.hidden);
                      setResorts((list) => (list ?? []).map((x) => (x.id === r.id ? { ...x, hidden: u.hidden ?? !r.hidden } : x)));
                      await afterGroupChange();
                    })}>{r.hidden ? 'Show' : 'Hide'}</button>
                  </li>
                ))}
              </ul>
            )}
            <p class="hint">Hidden areas are only visible to organizers.</p>
          </div>
        </div>
      </section>
    </>
  );
}
