// Every entry screen that sits over the map, mounted once by App.tsx. Each
// shows itself when state.panel names it:
//   'join'       JoinOverlay (group code, then name, color and picture)
//   'you'        DayPage, your day (recording, bookmarks, numbers)
//   'numbers'    DayPage, another rider's day (their card, The group)
//   'summary'    DayPage, the group's day for someone watching (the day picker)
//   'photos'     Photos (everyone's, every trip: Add, and Save all for a trip)
//   'add-media'  AddMedia (photos and videos picked on Photos)
//   'settings'   Settings (the gear on your day)
//   'garmin'     Garmin (from Settings)
//   'invite'     Invite (Share the mountain)
//   'watch-menu' WatchMenu (a watcher's More menu)
//   'days'       DayPicker
//   'compare'    ComparePanel (phone vs watch, from Your day or Garmin)
//   'ski-day'    SkiDayPage (Set a ski day, on the map of all the mountains)
//   'drive'      DrivePage (your own drive, from Your day)
//   'scan'       ScanSheet (sign in with your phone, from joining)
// LinkSheet asks "Sign in on the other screen?" inside the app (state.approveLink).
// CompareAsk asks once whether to compare your day, over the map or Your day.
import { AddMedia } from './AddMedia';
import { ComparePanel } from './Compare';
import { CompareAsk } from './CompareAsk';
import { DayPicker } from './DayPicker';
import { DayPage } from './DayPage';
import { Garmin } from './Garmin';
import { Invite } from './Invite';
import { JoinOverlay } from './JoinFlow';
import { LinkSheet, ScanSheet } from './ScanSignIn';
import { Photos } from './Photos';
import { DrivePage, SkiDayPage } from './SkiDay';
import { WatchMenu } from './WatchMenu';
import { Settings } from './You';
import './entry.css';

export function EntryScreens() {
  return (
    <>
      <DayPicker />
      <WatchMenu />
      <Invite />
      <DayPage />
      <DrivePage />
      <SkiDayPage />
      <Photos />
      <AddMedia />
      <Settings />
      <Garmin />
      <ComparePanel />
      <JoinOverlay />
      <ScanSheet />
      <LinkSheet />
      <CompareAsk />
    </>
  );
}

export { TopBarActions } from './WatchMenu';
