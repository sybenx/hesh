# Bookmarks on the iPhone: not built yet

Contract 0.9.13 added bookmark events. The server stores them, the web map shows them (pins, the
rows under the slider, the list in You, Replay from a bookmark) and Android sends them from a
Bookmark button on the Recording notification. The iPhone app sends none yet; a rider can still
bookmark from the map's Bookmark button while the map is open.

What the iPhone needs:

1. **Model.** `EventIn` (Core/Models.swift) already has `id`, `t`, `type` and `resortId`. A bookmark
   is `EventIn(id: UUID().uuidString, t: <now, UTC ms>, type: "bookmark", resortId: <the session's
   resort>)`. No position: the server places it from the track at `t`. Send `resort_id` while
   recording, or after a stop the same day (Android's rule, `BookmarkRules.kt`).
2. **Queue.** Hand it to `Uploader.queue(event:)` like a jump, so it survives no signal and goes up
   with the other events.
3. **Lock Screen and Control Center control.** A `ControlWidget` ("Bookmark in Hesh", iOS 18+)
   backed by an `AppIntent` that runs in the app's process (`openAppWhenRun = false`) and calls
   the queue above. A control can't hide itself when nothing is recording, so the intent just
   says "Not recording" then. Needs a widget
   extension target and an App Group so the intent can reach the tracker's store.
4. **Feedback.** A light haptic, and the control's label reads "Bookmarked" for a few seconds.
5. **Map bridge.** The web map calls `window.CorduroyApp.bookmark()` when it is inside the app
   (returns `{"id","t"}` JSON, or `""` when there's nothing to bookmark). The iPhone opens the map
   in Safari, so the map posts to `/api/events` itself; nothing to do unless the map moves into
   the app.

Build it right before Aaron next installs the iPhone app (the free signing lasts 7 days).
