# Hesh for iPhone

The iPhone app of Hesh Ski Tracker. Tap **Start skiing** from anywhere, on the way or at the
mountain, and put the phone away: it waits until you get there, then records every run and every
jump, shows you on the group map, puts the photos and videos you take on the map, pauses while
you're at lunch, picks up again when you move, and stops by itself when you leave the resort or the
lifts close. **Open the map** opens the group map in Safari, already signed in. **Runs and lifts**
opens the resort's own status page, and what it says shows up on the group map too.

Everything it does follows `schema/openapi.yaml`. All timings and thresholds come from the server
(`/api/tracker/config`), so the build never needs changing to retune the day.

The app was first called Corduroy. On the phone everything says Hesh; the Xcode project, target
and scheme, the bundle id `cc.aaro.corduroy`, the code and the app's data folder keep the old name
on purpose, so an update installs over the old app and keeps everything.

## Put it on an iPhone (free signing)

You need a Mac with Xcode, the iPhone, a cable, and your Apple ID. No paid developer account.

1. Plug the iPhone into the Mac, unlock it, and tap **Trust** if it asks.
2. Open `ios/Corduroy.xcodeproj` in Xcode.
3. If Xcode has never seen your Apple ID: **Xcode > Settings > Accounts > +**, choose Apple ID and
   sign in.
4. In the left sidebar click the blue **Corduroy** project, then the **Corduroy** target, then the
   **Signing & Capabilities** tab. Leave **Automatically manage signing** checked and set **Team**
   to your name with "(Personal Team)".
   - If Xcode says the bundle identifier is not available, change `cc.aaro.corduroy` there to
     something of your own, like `cc.aaro.corduroy.family`.
5. At the top of the window, pick your iPhone as the run destination (next to the Corduroy scheme).
   The first time, Xcode may spend a few minutes preparing the phone.
6. Press **Run** (the play button, or Cmd+R).
7. The first time on each phone, two one-off steps on the iPhone:
   - If Xcode says Developer Mode is off: **Settings > Privacy & Security > Developer Mode**, turn
     it on, let the phone restart, tap **Turn On**, then press Run again.
   - If the iPhone says "Untrusted Developer": **Settings > General > VPN & Device Management**,
     tap your Apple ID under Developer App, then **Trust**, and press Run again.
8. Hesh opens on the iPhone. Unplug it whenever you like.

**Every week:** a free build stops opening after 7 days. The main screen says when ("Hesh works
until Sat, Dec 5, 3:12 PM"), turns that into a warning two days before, and a notification
comes a day before. Plug the phone in and press Run again; the app keeps everything (who you are,
any points not uploaded yet), nothing to set up again. Plan the install for the day you leave so it
lasts the whole trip.

Check the date on the main screen after Run. If it did not move, Xcode reused last week's profile:
quit Xcode, delete the files in `~/Library/Developer/Xcode/UserData/Provisioning Profiles` (older
Xcode: `~/Library/MobileDevice/Provisioning Profiles`), open Xcode and press Run again. Xcode makes
a fresh 7-day profile.

Notes:
- Xcode saves your team into `Corduroy.xcodeproj/project.pbxproj`. That change is only for your
  Mac; don't commit it (`git checkout ios/Corduroy.xcodeproj` throws it away).
- Run builds the optimized version and starts it without the debugger, so the app behaves on the
  cable exactly as it will on the mountain.
- A free Apple ID can install on up to 3 devices.

## First launch: what to tap

1. **Group code**: type the code and tap **Continue**. The server is already `https://ski.aaro.cc`;
   tap **Change** under the button only if the server moved.
2. **Who are you on the mountain?**: add a picture if you like, type your **name**, pick a
   **color** (colors someone has are faded), tap **Join the group**. On a second phone for the same
   person, tap **Joined before on another phone? Pick your name** instead.
3. **You're in**: tap **Allow** on each row, then **Continue**:
   - Location, all the time: **Allow While Using App**, then **Change to Always Allow** (this is
     what keeps recording going in a pocket all day)
   - Motion: **Allow**
   - Notifications: **Allow**
   - Photos: **Allow Full Access** (so photos and videos taken while skiing show up on the map)

   Anything skipped can be done later from **You > Permissions**.
4. Done. On the way to the mountain, tap **Start skiing**.

Check once in **Settings > Hesh**: Location is **Always** with **Precise Location** on, and
**Background App Refresh** is on. The app also says so on its main screen if any of these are off.

## What the rider sees

One light screen with the Hesh art at the top. The iPhone records; the map lives in Safari.

- **The top bar**: the group's name, one line on whether your day is getting through ("Live just
  now", "No signal, saved on the phone", "Uploaded 2 min ago"), and your picture, which opens
  **You**.
- **The card at the bottom** follows the day:
  - **Start skiing**, with what happens underneath ("Tap it from anywhere. It begins when you
    reach Test Peak and stops on its own."). Nothing to pick first: no trip, no dates.
  - **Ready when you get there** while waiting for the mountain, with **Cancel**.
  - **Recording since 9:12 AM**, a live dot (pulsing while moving, a pause badge at lunch) and
    "Stops on its own at 4:00 PM or when you leave.", with **Stop**. Stop only asks ("Done for the
    day?": **Keep recording** or **Stop for today**), so a tap in a pocket can't end the day.
  - After Hesh stopped on its own: "Recording stopped at 4:12 PM" and why (you left the resort,
    the lifts closed), with **See your day** (the map) and **Start again**.
- **Open the map**, above that card, opens the group map in Safari signed in as you (the link
  carries this phone's token: `<server>/#token=...`). Add it to the Home Screen from there.
- **Runs and lifts**, under Open the map, opens the resort's own run and lift status page inside the
  app, when an organizer has set one (`status_url`, contract 0.7.0). Which resort: while
  recording, the one you are at; otherwise the one nearest where the phone last was, then the one
  you last rode. Once the page is up and you are looking at it, the app reads the run and lift
  lists on it and sends them to the group map ("Shared with the group", for a few seconds), once
  per visit and again after the refresh button. It is an ordinary visit to the page: the phone's
  own browser, nothing changed. Today this reads Vail Resorts pages (`FR.TerrainStatusFeed`); any
  other page still opens, there is just nothing to share from it.
- **Cards that need you**, under the top bar, each with the button that fixes it:
  - Location off (or Precise Location off) while on: "Your dot stopped at 1:12 PM", **Turn on
    location** and **Done for today**. Hesh picks up by itself once location is back.
  - Battery saver: "Saving battery at 18%. Your dot now moves every 30 seconds instead of every
    second, so the phone lasts the day." **Got it**.
  - Battery stop: "Recording stopped at 9%", so the phone can still call or text, with **Start
    anyway** and **OK**.
  - A Start that could not begin: battery too low (with **Start anyway**), the lifts closed
    everywhere for today, can't reach the server yet, no mountain yet.
  - Smaller rows for the rest (Location set to While Using, notifications or Background App Refresh
    off, the install running out, the phone's clock off).
- **You**: your picture (tap to change or remove it; the photo picker needs no Photos permission),
  name and color (colors someone has are faded; a name someone has gets "Someone in your group
  already has that name."), what Hesh is doing right now with **Stop** or **Cancel**, **Share
  photos you take while skiing**, **Show them to people who are just watching**, **Use cell data
  for photos and videos** (off: previews still go right away, full size waits for wifi), the group
  code with **Copy**, the server, **Permissions**, **Tracking details** (photos and videos,
  **Send the tracking log**, what the tracker is doing right now, the recent log), and **Join as
  someone else**. Each change goes up at once.

## How tracking works

| State | GPS | Moves on when |
| --- | --- | --- |
| Off | off | Start skiing, anywhere: Riding inside a resort Hesh has a map for (boundary plus buffer), else Waiting |
| Waiting | about 100 m, a best-accuracy check every `waiting_check_s` | a good fix (no worse than `outside_min_accuracy_m`) inside a resort whose day isn't over: Riding; every resort's day over: Stopped |
| Riding | best accuracy, about 1 fix a second | no movement for `pause_after_still_s`: Paused |
| Paused | coarse only, short GPS checks | movement: Riding, no tap needed |
| Stopped | off | Start skiing only |

**Which resort.** Nobody enters a trip or dates: the server builds trips from the days people ride
(contract 0.5.0). The config lists every resort with a map; the session resort is the one whose
boundary plus buffer the rider is in at Start, or arrives in while Waiting (the nearest boundary if
two overlap). It is kept with the session (also across a relaunch), rules the outside stop and day
over below, and its id rides on every live ping and every state and jump event, so the server files
the day before any point arrives. A fresher copy of it from the server (a retuned lifts-close)
applies at once; a config without it leaves the session alone.

**Waiting** (contract 0.8.0). Start skiing works anywhere. Away from every resort Hesh waits: a
ping after every check with no position and no resort (`state: waiting`), so the map can show
you're on the way. Arriving inside a resort whose day isn't over starts Riding there,
no tap. Cancel sends just the stopped ping. When every resort's day is over, Waiting stops with
`day_over`.

**Good fix** (0.8.5): accuracy no worse than `outside_min_accuracy_m`, for arriving while Waiting,
the outside stop, movement by distance and the lift ride below. `good_fix_accuracy_m` is only the
sharper bar that ends a GPS check early (and that a speed reading needs), so a 40 m fix in a
gondola cabin or a lodge still arrives.

**Drive-bys** (0.8.1, 0.8.5). A session begun from Waiting counts as a ski day from the first lift
ride (a good fix inside the resort at least `drive_by_climb_m` above the session's lowest one, by
barometer, else by GPS; only fixes inside count, roads climb away from resorts too) or once it has
spent `drive_by_dwell_s` inside, Riding and Paused added up, whenever the outside timer isn't
running (a beginner day on the magic carpet). Leaving before that goes back to Waiting with a state
event naming the resort just left, so the server can set that stretch aside. Leaving after it
stops as below. A Start on a rough fix that is inside only thanks to its error counts as begun from
Waiting too: its waiting ping goes first and alone, and the riding state event and pings go once
that ping is answered (a waiting ping that can't be sent is dropped, never sent after them).

Recording stops for exactly four reasons: clearly outside the resort plus buffer for
`outside_stop_s` (only fixes better than `outside_min_accuracy_m` count; one bad fix does nothing;
the timer runs on its own, so it stops on time even when no more fixes come, also while Paused; a
drive-by waits again instead), the day is over (lifts close plus `day_over_after_min`, in the
resort's timezone), Stop, or battery at or below `battery_stop_pct`. Every stop except Stop shows a
notification. Stillness never stops recording. Nothing from outside the resort plus buffer is
stored or sent.

- **Live ping** every `live_interval_s` while Riding, on every state change, and after every GPS
  check while Paused, so a long lunch shows as a break on the map, not as a lost phone.
  While Riding or Paused each ping carries the barometer's latest reading (`pressure`, 0.9.15)
  when it is younger than `height_recent_s`, fix or no fix, so the map can say someone is
  "23 ft above you" inside a lodge. The barometer stays on while Paused for this.
- **Can't record** (Location off, Precise Location off, iOS holding back background location, the
  app swiped away): the map is told at once with the contract's `fault`, on every ping while it
  lasts, and the next ping without it clears it.
- **Every fix** goes into a local database with barometric pressure, and goes up as it goes in gzip
  NDJSON batches (at most `batch_max_points`) over any network (contract 0.5.2): every 3 minutes
  while tracking, as soon as a batch is full, and at the stop. Points are deleted only after the
  server answers 200. Events and photo previews also go over any network; only full-size photos and
  videos wait for Wi-Fi unless the toggle is on.
- **Battery** at or below `battery_low_pct`: one fix every `battery_low_fix_interval_ms`, with the
  GPS off in between, and `low_power` on pings (the battery saver card says so). At or below
  `battery_stop_pct` recording stops with `low_battery`, so the phone can still call or text.
  **Start anyway** turns that stop off until the rider's local day ends (contract 0.8.1): the
  session resort's date while recording, the phone's own otherwise, so it is never dated by the last
  session's resort. The saver still applies. While charging, neither battery rule applies.
- Start skiing refuses only when it can't work: battery at or below `battery_stop_pct` (with Start
  anyway), every resort's day already over, no config from the server yet, no resort maps at all,
  or the resort's setup (timezone, lifts-close) can't be read. A refusal for battery or day over
  shows the matching stopped card and sends nothing. Any day and any place works.
- A batch the server can't read at all (422) is set aside with its points kept, so the batches
  after it still go up; it gets another try on the next launch.

The rules live in `Corduroy/Core/TrackerMachine.swift`, a plain Swift type with no iOS parts, fed
fixes, motion, battery and ticks with an explicit clock. `CorduroyTests` checks every transition.

### Jumps

While Riding the accelerometer runs at 50 Hz, also in battery saver (the contract keeps jumps on).
In the air the phone feels almost no force, so a jump is the stretch where the size of the
acceleration (averaged over 60 ms) stays under `jump_freefall_g`, from takeoff until it is back over
`jump_contact_g` for 60 ms; a knock against the leg mid-air does not split it. It lasts at least
`jump_min_airtime_ms` and at most `jump_max_airtime_ms` (contract 0.3.3; defaults 0.35 g, 0.6 g,
250 ms and 4 s), and it only counts while moving at least `move_speed_mps` by the latest fix (so a
phone dropped in the lift line is not a jump). Each jump goes up as a `jump` event (`t` is takeoff,
`airtime_ms`) with the state events. Samples never leave the phone.

### Photos and videos

Photos and videos taken with this phone's camera while recording show up on the group map by
themselves (contract 0.3.4), as long as **Share photos you take while skiing** is on in You. Left
out: anything taken before recording began (also while Waiting), after the stop or while the
switch was off,
screenshots and screen recordings, saves from chats or the web (no camera details in the file),
items that reach the phone long after they were taken (synced or shared by someone else, iOS 26 and
later), photos from another iPhone model once this phone's camera is known, and anything whose own
position is outside the resort plus buffer (the parking lot while tracking winds down). An item
without a position goes up without one.

- A small preview (a 1280 px JPEG, a still frame for a video) goes up first, on any network, so it
  is on the map within a minute. The full-size file follows on Wi-Fi, or on cell data when
  **Upload photos and videos over cell** is on, one item at a time from start to finish. Every preview goes
  before any full-size file.
- Uploads go in pieces of at most `max_chunk_bytes` and pick up where they stopped after no signal,
  a closed app or a phone restart (the contract's resumable upload).
- The camera's own position goes along when the photo has one; otherwise the server places it on
  the track by time.
- Full-size files never fill the phone: a photo is copied out of the library only when it may be
  sent, only with at least 1 GB left free, and only one copy at a time (deleted once it is up);
  a video is read where it lies, so it needs no copy. A full size that can't be read for a day
  is given up (logged); its preview stays.
- When tracking is off and the app goes to the background, what is left of the track goes to iOS
  to finish over any network, and the next full-size piece is handed over too, which iOS sends with
  the app closed (on Wi-Fi unless the toggle allows cell) and wakes the app to hand
  over the one after. That is one 8 MiB piece per wake, and iOS spaces the wakes out, so full-size
  files mostly finish while Hesh is open on Wi-Fi; the closed-app path is a slow backstop.
- Needs Photos set to **Full Access**. With "only the photos you pick", new photos stay invisible
  to the app; the main screen says so.

## Staying alive all day in a pocket

iOS suspends apps it thinks are idle. The tracker never gives it the chance:

- **Waiting:** the same 100 m keep-alive location as Paused (below), so iOS keeps the app running
  and its timer opens a best-accuracy check every `waiting_check_s`. The coarse fixes in between
  work as a free geofence: a good one inside a resort is the arrival, and a rough one near a resort
  whose day isn't over brings the next check forward (at most every half interval). With Always,
  a region around each of the nearest resorts (up to 19: the circle around the boundary plus
  buffer, as large as iOS allows) also triggers a check and relaunches the app if iOS ended it;
  significant-change monitoring is the backstop. After a relaunch, or a Start that found no fix in
  time (slow GPS at the lift), a check starts right away. The
  safety net below covers Waiting too, timed from the next check due. Regions or significant
  changes alone were not enough: iOS would suspend the app between events, and the checks and
  pings would stop.
- **Riding:** continuous best-accuracy location with background updates on, automatic pausing off,
  and the blue location indicator, so the rider can always see it is on. On iOS 17 and later a
  background activity session is held, and on iOS 18 and later a location service session.
- **Paused:** this is the hard part, because motion updates do not wake a suspended app. Instead of
  turning location off, the app drops it to about 100 m accuracy (Wi-Fi and cell towers, GPS only
  now and then). That keeps iOS from suspending the app, so its timer, the motion chip and the GPS
  checks keep running. (Not 3 km accuracy, which would cost even less: since iOS 16.4 an app at that
  accuracy with significant-change monitoring on may be suspended.)
  - the motion chip seeing walking, running or a vehicle triggers a short best-accuracy check;
  - checks also run on a timer, starting 30 s after pausing and doubling to every 5 min during a long
    lunch, so a smooth chairlift ride that the motion chip misses is still caught;
  - a check that finds the rider away from the pause spot (or moving at walking speed or more)
    resumes Riding.

  A 2-hour lunch costs about 25 short GPS checks. Region monitoring around the pause spot is
  registered as a backstop.
- **If iOS ends the app anyway** (memory pressure, a crash, an update): significant-change monitoring
  and the pause-spot region relaunch it in the background (needs Always and Background App Refresh).
  It restores its state from disk, re-takes its location sessions at once, and carries on: Riding
  continues, Paused does a GPS check right away. If tracking had been reported as stopped, the
  notification is replaced with "Tracking again".
- **The safety net:** while tracking, a "Tracking stopped. Open it to keep tracking." notification is
  scheduled 10 minutes ahead and pushed back every minute. If the app dies or stalls for any reason,
  it goes off, so tracking never ends without the rider knowing.

What the rider is told in each odd case:

| Case | What happens |
| --- | --- |
| Swiped away in the app switcher | Tracking stops. A notification right away: "Hesh was closed. Tracking stopped. Open Hesh to keep recording your day." The map is told within 2 s (`app_closed`). Opening the app picks up without a tap. iOS documents relaunching a swiped-away app for location events, but iOS 26 is reported not to, so the app doesn't promise it. |
| iOS suspends the app anyway | The log says `asleep for N min (iOS suspended the app)` when it wakes. Past 10 minutes the safety-net notification has gone off, so it is replaced with "Tracking again". |
| Location changed to While Using | Tracking keeps going while the app is alive; notification and on-screen note to set Always. |
| Location turned off | Notification, the `location_off` fault on pings, and the card "Your dot stopped at 1:12 PM" with **Turn on location**. Also while Waiting. Hesh picks up by itself when location is back. |
| Precise Location turned off | Notification and note: runs won't show up. Start skiing asks for precise location for the session. A relaunch by iOS with it off posts the notification too. |
| Low Power Mode | Tracking runs as normal, but iOS can't relaunch the app; the screen says so. |
| Background App Refresh off | Same: the screen asks to turn it on. |
| Airplane mode, no signal | GPS keeps working; fixes are saved and go up later; live pings resume with signal. |
| Phone clock wrong | The screen says how far off it is (measured against the server). |
| Phone in another timezone | Days and lifts-close always use the resort's timezone. |
| Phone relaunched after the day ended | Stops with `day_over`, dated to when the day ended. |

## Battery

Estimates from typical figures for GPS trackers on recent iPhones, not measured on a phone yet:

| State | Per hour | Where it goes |
| --- | --- | --- |
| Riding | about 4 to 7% | GPS at 1 Hz, a live ping every 45 s, the accelerometer for jumps |
| Riding, battery saver (under 20%) | about 1.5 to 3% | GPS on a few seconds per fix, every 30 s |
| Paused | about 1 to 2%, **measure on the test day** | coarse 100 m location, a short GPS check every 30 s to 5 min, a ping after each check |
| Stopped, Off | about 0% | nothing runs |

A typical day (6 hours riding, a long lunch) uses roughly 30 to 45% on top of normal use. The Paused
number is the least certain: how often iOS uses GPS for 100 m accuracy depends on Wi-Fi around the
lodge, so measure it on the test day (sit Paused for an hour and compare the battery levels on the
ping lines in the log). Cold
batteries drain faster: an inside pocket helps. The test day should replace these guesses with real
numbers: every live ping line in the log carries the battery level.

## A 20-minute check on the real iPhone

The simulator does not suspend apps the way a phone does, so before the trip, with the test resort
drawn around home:

1. Tap **Start skiing**, lock the phone, put it in a pocket and walk for 5 minutes.
2. Sit still for 5 minutes, then walk again for 5 minutes.
3. Open **You > Tracking details** and tap **Send the tracking log**. Expect `riding -> paused` about two minutes
   into sitting, a `GPS check` line every so often while sitting, and `paused -> riding` within a
   minute of walking again. The map should show the walk.
4. Swipe Hesh away in the app switcher: the "Hesh was closed" notification should appear
   at once. Open it again: tracking carries on without a tap.
5. Waiting: from home, outside the test resort, tap **Start skiing**. It says "Ready when you get
   there". Lock the phone, drive or walk into the test resort, and recording should start on its
   own (`waiting -> riding` in the log, the dot on the map).

## Troubleshooting

**You > Tracking details > Send the tracking log** shares a text file: a status header (permissions, Low Power
Mode, battery, server, tunables, points waiting) and the rolling log (state changes and why, GPS mode
changes, pings, uploads, permission changes, relaunches). Useful lines:

- `state riding -> paused: still after 120 s`, `state paused -> riding: moved 84 m`
- `waiting check: ±12 m fix, not at an open resort; next in 60 s`, `state waiting -> riding`
- `left Test Peak before a lift ride, 3 min there: waiting again` (a drive-by), `first lift ride:
  140 m up by barometer; leaving the resort now ends the day`, `15 min at Test Peak; leaving it now
  ends the day`
- `Start anyway: no battery stop for the rest of 2026-12-03`
- `gps keepAlive -> high` (a GPS check starts), `GPS check: ±5 m fix, no movement; next in 40 s`
- `restart-on-move on` (relaunch backstop armed), `left the pause spot region`
- `launch by iOS for a location event` and `picking up the paused session after launch`
- `app closed while tracking (swiped away, or ended by iOS)`, then `closing: sent ping and events`
- `asleep for 12 min (iOS suspended the app)`: iOS stopped the app's clock for that long
- `can't record: approximate_location`, then `can record again`
- `batch 1a2b3c4d set aside: the server could not read it (422)`
- `install works until 2026-12-05T22:12:00Z` (also in the header of the shared log)
- `jump detection on`, `jump: 0.62 s in the air`
- `media: 2 new photos and videos to share`, `photo from 14:32 (1a2b3c4d) is on the map`,
  `full size uploaded`, `handed 2 uploads to iOS to finish`, `not shared: taken outside the resort`,
  `not shared: not taken with this phone's camera`, `this phone's camera: iPhone 17`

## Building and testing

```bash
cd ios
swift test                                   # the tracker rules on the Mac, no simulator

xcodebuild -project Corduroy.xcodeproj -scheme Corduroy -configuration Debug \
  -destination 'generic/platform=iOS Simulator' CODE_SIGN_IDENTITY=- build

xcodebuild -project Corduroy.xcodeproj -scheme Corduroy \
  -destination 'platform=iOS Simulator,name=iPhone 17' -only-testing:CorduroyTests test
```

Keep simulator builds signed ("Sign to Run Locally", as above): with `CODE_SIGNING_ALLOWED=NO` the
simulator fails background uploads at once, which the tests below rely on.

`CorduroyUITests` holds the UI tests. `PhotosAccessUITests` opens the app and answers the Photos
question with "Allow Full Access" (recent simulators ignore `simctl privacy grant photos`); the
photo test below runs it. `AccountUITests` edits yourself on the You screen, checks that Stop
asks first, that Start skiing away from every resort waits and Cancel goes straight back, and that
Open the map opens Safari; `Tools/sim_you_test.py` runs them against the mock server (with another
rider already in the group, the phone inside Test Peak or far from it as each test needs),
screenshots the main screen, Safari and You, and checks what the server got (waiting pings with
no position and no resort, a stopped ping after Cancel):

```bash
python3 Tools/sim_you_test.py --out /tmp/corduroy-you
```

**Every screen.** `Tools/sim_screens.py` builds and installs a Debug app and screenshots each
screen: joining (code, then name, color and picture), permissions before and after, Start skiing,
every tracker state set with `-CorduroyTestScene` (waiting, recording, paused, saver,
location-off, auto-stopped, left, battery-stop, battery-refused, day-over-refused,
location-refused), "Done for the day?", You, and then the real thing: Start skiing far from every
resort, then the phone moved into Test Peak. It checks the waiting and riding pings the mock server
got.

```bash
python3 Tools/sim_screens.py --out /tmp/corduroy-screens
```

`RunsAndLiftsUITests` opens Runs and lifts, wanders to another page on the site, refreshes, closes
and opens it again; `Tools/sim_status_test.py` runs it against the mock server (which serves a
made-up Test Peak status page built like a Vail Resorts one), screenshots the main screen and the
page, and checks that exactly three reports came in, each saying what the page says, as of the
page's own time, with nothing from the other page and the browser's own user agent. With
`--real-page <url>` it skips the UI test and makes one ordinary visit to that page instead,
printing what was read from it.

```bash
python3 Tools/sim_status_test.py --out /tmp/corduroy-status
```

Plain `test` without `-only-testing` runs the UI tests too (the account and Runs and lifts ones
need the mock server).

**A ski day in the simulator.** `Tools/sim_route_test.py` boots a simulator headless (or reuses a
booted one), starts `Tools/mock_server.py` (a stand-in server for the tracker endpoints, with fast
tunables and two made-up resorts in the North Pacific), installs a Debug build, grants Location, starts
tracking, sends the app to the background, and plays `Tools/routes/test-peak-day.gpx`: ride, stand
still, ride again, leave the resort. Midway it kills the app and opens it again. It then checks the
state events (riding, paused, riding, stopped for boundary), that riding resumed within 30 s of
moving again, the pings (riding pings with a fix, paused pings at most one check apart, no `fault`,
the session resort's id on every ping and event),
the uploaded batches and that nothing from outside the resort reached the server, and cleans up
after itself.

```bash
python3 Tools/sim_route_test.py \
  --app <DerivedData>/Build/Products/Debug-iphonesimulator/Corduroy.app --out /tmp/corduroy-route
```

**Photos and videos in the simulator.** `Tools/sim_media_test.py` builds a Debug app and answers the
Photos question with the UI test, makes test media with `Tools/make_test_media.swift` (a photo from
two hours ago; then a camera photo inside the resort, a chat-style save, a parking-lot photo 5 km
out, and a short video), starts tracking, adds them to the simulator's photo library, kills the app
halfway through a full-size upload and opens it again. The mock server takes 256 KB pieces with a
short wait on each. It checks that only the camera photo and the video went up, the positions and
lengths, previews before originals, one full-size file at a time, piece sizes, that the cut upload
went on from where it stopped, and that every file arrived whole (checksums).

```bash
python3 Tools/sim_media_test.py --out /tmp/corduroy-media
```

The simulator has no accelerometer, so jumps are covered by `JumpDetectorTests` only.

The same GPX works in Xcode (Debug > Simulate Location) against the mock server:
`python3 Tools/mock_server.py --port 8787`, group code `TEST`, server `http://127.0.0.1:8787`.

Debug builds accept launch arguments for this test (`-CorduroyTestServer`, `-CorduroyTestJoin
"code|name|#color"`, `-CorduroyTestSkipSetup YES`, `-CorduroyTestStart YES`, and
`-CorduroyTestQuiet YES` to skip the questions after Start skiing, for screenshots,
`-CorduroyTestInstallHours 30` to pretend the install ends in 30 hours,
`-CorduroyTestAskPhotos YES` to ask the Photos question at launch, `-CorduroyTestAvatar YES` to
send a made-up picture after joining, `-CorduroyTestShowYou YES` to open the You screen,
`-CorduroyTestShowStopConfirm YES` to open "Done for the day?", `-CorduroyTestCode TEST` to go
straight to the name step of joining, `-CorduroyTestScene <name>` to show one tracker state for a
screenshot (the tracker does not run it; names as above), and `-CorduroyTestShowStatus YES` to
open Runs and lifts as soon as there is a page). Release builds, which is
what Run installs on a phone, leave them out.

Layout: `Corduroy/Core` (rules, boundary math, jump detector, media plan, store, codecs; plain
Foundation, shared with `Package.swift`), `Corduroy/App` (CoreLocation, motion, photos, uploads,
notifications), `Corduroy/Views` (SwiftUI), `CorduroyTests`, `CorduroyUITests`, `Tools`. The Xcode project uses folder-synced groups: new files in
those folders are picked up without editing the project. Deployment target iOS 16; iOS 17 and 18
location sessions are used when present.

Contract changes the tracker needs are in `CONTRACT-REQUESTS.md`.
