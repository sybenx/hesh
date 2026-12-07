// Every entry screen that sits over the map, mounted once by App.tsx. Each
// shows itself when state.panel names it:
//   'join'       JoinOverlay (group code, then name, color and picture)
//   'you'        You (your day: recording, bookmarks, photos, numbers)
//   'settings'   Settings (the gear in You)
//   'garmin'     Garmin (from You)
//   'invite'     Invite (Share the mountain)
//   'watch-menu' WatchMenu (a watcher's More menu)
//   'days'       DayPicker
//   'summary'    DaySummary (from the day picker)
//   'compare'    ComparePanel (phone vs watch, from Your day or Garmin)
//   'scan'       ScanSheet (sign in with your phone, from the watcher's menu)
//   'numbers'    NumbersPanel (All the numbers, from a rider's card or Your day)
// CompareAsk asks once whether to compare your day, over the map or Your day.
import { ComparePanel } from './Compare';
import { NumbersPanel } from './Numbers';
import { CompareAsk } from './CompareAsk';
import { DayPicker } from './DayPicker';
import { DaySummary } from './DaySummary';
import { Garmin } from './Garmin';
import { Invite } from './Invite';
import { JoinOverlay } from './JoinFlow';
import { ScanSheet } from './ScanSignIn';
import { WatchMenu } from './WatchMenu';
import { Settings, You } from './You';
import './entry.css';

export function EntryScreens() {
  return (
    <>
      <DayPicker />
      <WatchMenu />
      <Invite />
      <DaySummary />
      <You />
      <Settings />
      <Garmin />
      <ComparePanel />
      <NumbersPanel />
      <JoinOverlay />
      <ScanSheet />
      <CompareAsk />
    </>
  );
}

export { TopBarActions } from './WatchMenu';
