// The phone's Back button (Android): `window.Corduroy.back()` closes the
// topmost thing on the map, the way its own close or back button would, and
// returns true. False when nothing is open: the app then goes to the background.
//
// Order: the photo viewer, a "Leave the group?"-style question, a full-screen
// page (its own back button, so Settings goes back to Your day), chat, a card or
// sheet (run, lift, rider, lift status), any other panel, the rider being
// followed, highlights, an earlier time back to live, and a mountain back to all
// of them when nobody is skiing, and those back to how they opened.

import { goLive, hasMountains, openMountains } from './live';
import { mountainsBack } from './map/mountains';
import { state, update } from './store';

function shown(el: Element | null): el is HTMLElement {
  return !!el && (el as HTMLElement).getClientRects().length > 0;
}

/** The last shown element matching, in page order (later is drawn on top). */
function last(sel: string, root: ParentNode = document): HTMLElement | null {
  const all = [...root.querySelectorAll(sel)].filter(shown);
  return (all[all.length - 1] as HTMLElement | undefined) ?? null;
}

function press(el: HTMLElement | null): boolean {
  if (!el || (el as HTMLButtonElement).disabled) return false;
  el.click();
  return true;
}

export function back(): boolean {
  if (state.viewer) { update({ viewer: null }); return true; }

  // A question over a page: its quiet answer (Stay, Keep). Not the compare question,
  // which records an answer.
  const ask = last('[role="alertdialog"]:not(.en-ask)');
  if (ask) return press(last('.en-big:not(.danger):not(.primary)', ask)) || true;

  const page = last('.en-overlay');
  if (page && press(last('.en-back', page) ?? last('[aria-label="Close"], .en-close-float', page))) return true;

  if (press(last('.chat-hide'))) return true;
  if (press(last('#ui [aria-label="Close"], #ui [aria-label="Back to everyone"]'))) return true;

  if (state.panel) { update({ panel: null }); return true; }
  if (state.history) { update({ history: false }); return true; }
  if (state.selected) { update({ selected: null }); return true; }
  if (state.following && !state.followAuto) { update({ following: false, followIds: [] }); return true; }
  if (state.highlights) { update({ highlights: null, playing: false }); return true; }
  if (state.viewTime !== null && state.trip) { update({ playing: false }); goLive(); return true; }
  // A mountain's map, nobody skiing: out to all of them.
  if (!state.mountains && (state.trip || state.lookResort) && hasMountains() && !state.trips.some((t) => t.status === 'current')) { openMountains(); return true; }
  // All the mountains, zoomed or dragged: back to how they opened.
  return state.mountains && mountainsBack();
}

/** Hook `window.Corduroy.back` up. */
export function installBack() {
  const w = window as unknown as { Corduroy?: Record<string, unknown> };
  (w.Corduroy ??= {}).back = back;
}
