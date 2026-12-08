# Bookmarks on the iPhone: built, check on a real phone

Built (contract 0.9.13 bookmark events, Android's rules):

- **Map.** The web map's Bookmark button calls `window.CorduroyApp.bookmark()`; the app queues the
  event (`Corduroy/App/Bookmarks.swift`) and returns `{"id","t"}`, or `""` when there's nothing to
  bookmark.
- **Lock Screen and Control Center.** `HeshControls` (iOS 18) has one control, "Bookmark in Hesh".
  Its action, `BookmarkIntent` (`Shared/`), is a `LiveActivityIntent`, so it runs in the app's own
  process without opening the app. It bookmarks only while recording at a resort (Android's
  notification button rule), gives a light buzz, and the label reads "Bookmarked" for 3 s, or
  "Not recording". The label goes through the App Group `group.cc.aaro.corduroy`.
- **Shortcuts and the Action button** get the same action for free.

Checked in the simulator: everything builds, the extension registers and iOS reads the control
(kind `cc.aaro.corduroy.bookmark`, action `BookmarkIntent`). Not checked: tapping it, because the
simulator's control gallery would not list it.

Check on the phone at the next install:

1. Xcode signs both targets with the free team, App Group included. If it refuses the App Group,
   remove `CODE_SIGN_ENTITLEMENTS` from both targets: the control then always says Bookmark, and
   bookmarking still works.
2. Long-press the Lock Screen, Customize, Lock Screen, tap a control slot, search "Hesh", add
   **Bookmark in Hesh**.
3. While recording, tap it from the locked phone: a buzz, "Bookmarked", and a pin on the map at
   that time. While not recording: "Not recording", nothing sent.
4. Swipe Hesh away in the app switcher, then tap it: the tap should still bookmark (iOS starts the
   app in the background for it).
