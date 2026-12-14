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
  ['approximate_location', { text: 'Hesh only gets a rough location', fix: SETUP }],
  ['only_while_open', { text: 'Only records while Hesh is open', fix: 'Open Hesh on their phone and tap Fix it.' }],
  ['background_limited', { text: 'May stop recording with the screen off', fix: SETUP }],
  ['auto_off', { text: 'Doesn\'t start recording by itself', fix: 'On their phone, open Hesh, go to Settings and turn on Track automatically.' }],
  ['notifications_off', { text: 'Won\'t be told if recording stops', fix: SETUP }],
];

/** Null when the phone is ready. `day` words a time as a date ("Wed, Dec 9"). */
export function phoneNote(p: GroupPhone, now: number, day: (t: number) => string): PhoneNote | null {
  const reinstall = 'Plug their iPhone into the Mac and install Hesh again.';
  if (p.works_until !== undefined && p.works_until <= now) return { text: `Hesh stopped opening ${day(p.works_until)}`, fix: reinstall };
  if (p.heard_at === undefined) return { text: 'Not heard from lately', fix: 'Open Hesh on their phone.' };
  if (now - p.heard_at > QUIET_MS[p.platform]) return { text: `Not heard from since ${day(p.heard_at)}`, fix: 'Open Hesh on their phone.' };
  if (p.checked_at === undefined) return { text: 'Needs the latest Hesh', fix: p.platform === 'ios' ? reinstall : 'Open Hesh on their phone and let it update.' };
  for (const [k, note] of PROBLEMS) if (p.problems.includes(k)) return note;
  if (p.works_until !== undefined && p.works_until - now < ENDS_SOON_MS) return { text: `Hesh stops opening ${day(p.works_until)}`, fix: reinstall };
  return null;
}
