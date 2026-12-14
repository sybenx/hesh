// What an organizer sees about each rider's phone in Group settings (contract
// 0.9.29): the one thing most likely to leave a day unrecorded, and what to do.
import type { GroupPhone } from './api';

export interface PhoneNote { text: string; fix: string }

const DAY_MS = 86_400_000;
/** An Android phone checks in through the day on its own; an iPhone only when Hesh is awake. */
const QUIET_MS = { android: DAY_MS, ios: 3 * DAY_MS };
/** A free iPhone install lasts 7 days: only its last ones are worth a line. */
const ENDS_SOON_MS = 3 * DAY_MS;

const SETUP = 'On their phone, open Hesh, go to Settings and tap Finish setting up.';

const PROBLEMS: Array<[GroupPhone['problems'][number], PhoneNote]> = [
  ['location_off', { text: 'Location is turned off', fix: 'Turn on location in their phone\'s settings.' }],
  ['no_permission', { text: 'Hesh can\'t use location', fix: SETUP }],
  ['approximate_location', { text: 'Location is too rough to record', fix: SETUP }],
  ['only_while_open', { text: 'Won\'t start unless they open Hesh', fix: SETUP }],
  ['background_limited', { text: 'May stop recording with the screen off', fix: SETUP }],
  ['auto_off', { text: 'Track automatically is off', fix: 'On their phone, open Hesh, go to Settings and turn on Track automatically.' }],
  ['notifications_off', { text: 'Notifications are off', fix: SETUP }],
];

const day = (t: number) => new Date(t).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });

/** Null when the phone is ready. */
export function phoneNote(p: GroupPhone, now: number): PhoneNote | null {
  const reinstall = 'Install Hesh on their iPhone again with the cable. Nothing recorded is lost.';
  if (p.works_until !== undefined && p.works_until <= now) return { text: `Hesh expired ${day(p.works_until)}`, fix: reinstall };
  if (p.heard_at === undefined) return { text: 'Phone hasn\'t checked in lately', fix: 'Open Hesh on their phone.' };
  if (now - p.heard_at > QUIET_MS[p.platform]) return { text: `Phone last checked in ${day(p.heard_at)}`, fix: 'Open Hesh on their phone.' };
  if (p.checked_at === undefined) return { text: 'Needs the latest Hesh', fix: p.platform === 'ios' ? reinstall : 'Open Hesh on their phone to update it.' };
  for (const [k, note] of PROBLEMS) if (p.problems.includes(k)) return note;
  if (p.works_until !== undefined && p.works_until - now < ENDS_SOON_MS) return { text: `Hesh expires ${day(p.works_until)}`, fix: reinstall };
  return null;
}
