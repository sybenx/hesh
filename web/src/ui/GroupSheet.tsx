// Group settings, for organizers only: a page like Settings (reached from
// it) with the group's name and code, riders, trips and mountains. A rider's
// or trip's actions open with a tap on its row.
import { useEffect, useState } from 'preact/hooks';
import { api, HttpError, type GroupPhone, type ResortSummary, type Rider, type Trip } from '../api';
import { afterGroupChange } from '../live';
import { phoneNote } from '../phones';
import { serverNow, state, toast, update } from '../store';
import { localDate, rangeLabel } from '../time';
import { Avatar, useEscape, useStore } from './common';
import { groupCode } from './You';
import { IcBack, IcChevronDown } from './entryParts';
import './entry.css';

function plain(e: unknown): string {
  if (e instanceof HttpError) {
    if (e.code === 'last_organizer') return 'The group needs at least one organizer. Make someone else an organizer first.';
    if (e.status === 403) return 'Only organizers can do that.';
    if (e.status === 404) return "That's already gone.";
    if (e.status === 422) return "That didn't work. Check it and try again.";
    if (e.status >= 500) return "Hesh couldn't do that. Try again in a minute.";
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
  const [phones, setPhones] = useState<GroupPhone[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  /** The rider or trip row tapped open (its actions show under it). */
  const [picked, setPicked] = useState<string | null>(null);
  const back = () => update({ panel: 'settings' });
  useEscape(() => (confirm ? setConfirm(null) : back()), open);

  useEffect(() => {
    if (!open) return;
    setName(s.me?.group.name ?? ''); setCode(groupCode() ?? ''); setError(null); setConfirm(null); setPicked(null);
    api.resorts().then((r) => setResorts([...r.resorts].sort((a, b) => a.name.localeCompare(b.name))), () => setResorts([]));
    api.groupPhones().then((r) => setPhones(r.phones), () => setPhones(null));
    void afterGroupChange();
  }, [open]);

  if (!open) return null;
  const meId = s.me!.rider.id;
  const riders = [...s.riders.values()].sort((a, b) => Number(b.organizer) - Number(a.organizer) || a.name.localeCompare(b.name));
  const organizers = riders.filter((x) => x.organizer).length;
  const current = groupCode() ?? '';
  const day = (t: number) => new Date(t).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const notes = new Map((phones ?? []).map((p) => [p.rider_id, phoneNote(p, serverNow(), day)]));
  const allReady = notes.size > 0 && [...notes.values()].every((n) => !n);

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
    const c = code.trim();
    if (c === current) return;
    if (c.length < 4) { setError('A code needs at least 4 characters.'); return; }
    void run('code', async () => {
      await api.updateGroup({ code: c });
      if (state.me) update({ me: { ...state.me, group_code: c } });
    }, 'New code saved. Share it with anyone who still needs to join.');
  };
  const toggle = (key: string) => { setError(null); setPicked(picked === key ? null : key); };

  const nameChanged = !!name.trim() && name.trim() !== s.me!.group.name;
  const codeChanged = !!code.trim() && code.trim() !== current;

  return (
    <section class="en-overlay" role="dialog" aria-label="Group settings">
      <div class="en-scroll">
        <div class="en-body top you">
          <div class="en-you-top">
            <button type="button" class="en-back" onClick={back}><IcBack />Settings</button>
          </div>
          <h1 class="en-h1 en-settings-title">Group</h1>
          {error && !confirm && <p class="en-error" role="alert">{error}</p>}

          <form class="en-field" onSubmit={saveName}>
            <span>Group name</span>
            <div class="en-name-edit">
              <input value={name} maxLength={48} aria-label="Group name" onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)} />
              {nameChanged && <button class="en-chip-btn dark" disabled={busy === 'name'}>{busy === 'name' ? 'Saving' : 'Save'}</button>}
            </div>
          </form>
          <form class="en-field" onSubmit={saveCode}>
            <span>Group code</span>
            <div class="en-name-edit">
              <input class="en-code" value={code} aria-label="Group code" autoCapitalize="characters" autoComplete="off" spellcheck={false} maxLength={64}
                onInput={(e) => setCode((e.currentTarget as HTMLInputElement).value)} />
              {codeChanged && <button class="en-chip-btn dark" disabled={busy === 'code'}>{busy === 'code' ? 'Saving' : 'Change'}</button>}
            </div>
          </form>

          <div class="en-field">
            <span>Riders</span>
            {allReady && <p class="en-muted gs-ready">Every phone is ready to record.</p>}
            <ul class="gs-list">
              {riders.map((r) => {
                const isMe = r.id === meId;
                const canOrg = !isMe || organizers > 1;
                const canAct = canOrg || !isMe;
                const on = picked === 'r' + r.id;
                const note = notes.get(r.id);
                const row = (
                  <>
                    <Avatar r={r} size={36} />
                    <span class="en-row-text"><b>{r.name}{isMe ? ' (you)' : ''}</b>{r.organizer && <small>Organizer</small>}{note && <small class="gs-phone">{note.text}</small>}</span>
                    {canAct && <span class={`en-row-end gs-chev${on ? ' on' : ''}`}><IcChevronDown /></span>}
                  </>
                );
                return (
                  <li key={r.id}>
                    {canAct
                      ? <button type="button" class="en-row" aria-expanded={on} onClick={() => toggle('r' + r.id)}>{row}</button>
                      : <div class="en-row">{row}</div>}
                    {on && note && <p class="en-text gs-fix">{isMe ? note.fix.replace(/their/g, 'your') : note.fix}</p>}
                    {on && (
                      <div class="en-inline-actions gs-actions">
                        {canOrg && (
                          <button type="button" class="en-chip-btn grey" disabled={busy === 'org' + r.id}
                            onClick={() => void run('org' + r.id, async () => { await api.setOrganizer(r.id, !r.organizer); await afterGroupChange(); setPicked(null); })}>
                            {isMe ? 'Step down as organizer' : r.organizer ? 'Remove as organizer' : 'Make organizer'}
                          </button>
                        )}
                        {!isMe && <button type="button" class="en-chip-btn grey tone-danger" onClick={() => { setError(null); setConfirm({ kind: 'rider', rider: r }); }}>Remove from the group</button>}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>

          <div class="en-field">
            <span>Trips</span>
            {!s.trips.length ? <p class="en-text">No trips yet.</p> : (
              <ul class="gs-list">
                {s.trips.map((t) => {
                  const on = picked === 't' + t.id;
                  return (
                    <li key={t.id}>
                      <button type="button" class="en-row" aria-expanded={on} onClick={() => toggle('t' + t.id)}>
                        <span class="en-row-text"><b>{t.resort.name}</b><small>{rangeLabel(t.start_date, t.end_date, localDate(serverNow(), t.resort.timezone))}{t.status === 'current' ? ' · On now' : ''}</small></span>
                        <span class={`en-row-end gs-chev${on ? ' on' : ''}`}><IcChevronDown /></span>
                      </button>
                      {on && (
                        <div class="en-inline-actions gs-actions flat">
                          <button type="button" class="en-chip-btn grey tone-danger" onClick={() => { setError(null); setConfirm({ kind: 'trip', trip: t }); }}>Remove this trip</button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <div class="en-field">
            <span>Mountains</span>
            {resorts === null ? <p class="en-text">Loading</p> : (
              <ul class="gs-list">
                {resorts.map((r) => (
                  <li key={r.id}>
                    <div class="en-row">
                      <span class="en-row-text"><b class={r.hidden ? 'gs-hidden' : ''}>{r.name}</b>{r.hidden && <small>Hidden</small>}</span>
                      <button type="button" class="en-chip-btn grey" disabled={busy === 'res' + r.id} onClick={() => void run('res' + r.id, async () => {
                        const u = await api.setResortHidden(r.id, !r.hidden);
                        setResorts((list) => (list ?? []).map((x) => (x.id === r.id ? { ...x, hidden: u.hidden ?? !r.hidden } : x)));
                        await afterGroupChange();
                      })}>{r.hidden ? 'Show' : 'Hide'}</button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            <p class="en-muted">Only organizers see hidden mountains.</p>
          </div>
        </div>
      </div>

      {confirm && <ConfirmRemove confirm={confirm} busy={busy === 'confirm'} error={error}
        onKeep={() => { setConfirm(null); setError(null); }}
        onGo={async () => {
          const c = confirm;
          const ok = await run('confirm', async () => {
            if (c.kind === 'rider') { await api.removeRider(c.rider.id); await afterGroupChange({ removedRider: c.rider.id }); }
            else { await api.removeTrip(c.trip.id); await afterGroupChange(); }
          }, c.kind === 'rider' ? `${c.rider.name} was removed.` : 'Trip removed.');
          if (ok) { setConfirm(null); setPicked(null); }
        }} />}
    </section>
  );
}

function ConfirmRemove({ confirm, busy, error, onKeep, onGo }: {
  confirm: Confirm; busy: boolean; error: string | null; onKeep: () => void; onGo: () => void;
}) {
  const isRider = confirm.kind === 'rider';
  const text = confirm.kind === 'rider'
    ? `Remove ${confirm.rider.name} and everything they recorded?`
    : `Remove the ${confirm.trip.resort.name} trip (${rangeLabel(confirm.trip.start_date, confirm.trip.end_date, localDate(serverNow(), confirm.trip.resort.timezone))}) and everything recorded on it?`;
  return (
    <>
      <div class="en-scrim" onClick={onKeep} />
      <section class="en-sheet en-confirm" role="alertdialog" aria-label={isRider ? 'Remove rider' : 'Remove trip'}>
        <h2>{text}</h2>
        {isRider && <p>Their tracks, photos, videos and messages go away, and their phone stops sending.</p>}
        {error && <p class="en-error" role="alert">{error}</p>}
        <button type="button" class="en-big danger" disabled={busy} onClick={onGo}>{busy ? 'Removing' : 'Remove'}</button>
        <button type="button" class="en-big" disabled={busy} onClick={onKeep}>Keep</button>
      </section>
    </>
  );
}
