# Hesh for Android

Hesh Ski Tracker ("Hesh" on the home screen): open it and you are on the
group map. Tap Start once in the morning and it records the day on its own,
sends live updates to the map, uploads the detailed track and the photos and
videos taken while skiing, and stops by itself when the lifts close.

The app was called Corduroy until 0.3.7. Only what people see changed: the
package stays `cc.aaro.corduroy` (so installed phones keep updating in
place), as do the code, the signing key and file names below, and the web
map's bridge `window.CorduroyApp`.

## How the app is put together (0.4.0)

- **The map is the app.** It opens straight to the web map in a WebView, at
  the server's root `/` (`#token=` added once joined). Everything people see
  is drawn by the web: joining (its join overlay shows when there is no
  token), Start and Stop, every recording state, You, chat. A notification
  can open another path of the map.
- **One native screen, Setup** (`ui/SetupScreen.kt`): "You're in, <name>",
  one Allow per row (location all the time, notifications, keep running in
  the background, photos you take while skiing), "Open the map". It shows
  after the first join when something is still to allow, when the map calls
  `openSetup()`, and when Start is tapped without location access (recording
  then begins the moment location is allowed).
- **Runs and lifts** (`ui/StatusScreen.kt`) opens over the map from
  `openStatus(resortId)`.

## The bridge

`window.CorduroyApp` (`ui/MapScreen.kt`, `AppBridge`). Strings in and out;
every argument is checked (`core/Bridge.kt`) and anything else is ignored.
Only pages from the app's own server get answers: elsewhere the getters
return `""` and the actions do nothing.

| Call | What it does |
|---|---|
| `trackerState()` | The tracker state as a JSON string (below). |
| `start()` | Start skiing. Without location access it opens Setup and starts once allowed. |
| `startAnyway()` | Start below `battery_stop_pct`: no battery stop for the rest of that day. |
| `stop()` | Stops recording or waiting (the web asks first). Not running: clears a refused Start. |
| `openLocationSettings()` | The phone's location switch; Setup instead when it is on but Hesh may not use it. |
| `openSetup()` | Setup. |
| `openStatus(resortId)` | Runs and lifts for that resort. |
| `joined(token, riderId)` | After the web's join: the app keeps the token, fetches the rider, shows Setup if needed. |
| `signOut()` | Asks first when recording or something hasn't uploaded, then stops, forgets the group and reloads `/`. |
| `appInfo()` | `{v:1, version_name, version_code, update_line, update_needs_tap, photos_allowed, cell_upload, pick_many, server, unsent_points, set_aside_points}`. |
| `setCellUpload(on)` | Photo and video originals over cell too. Takes `true`/`false`. |
| `allowPhotos()` | The photos question (or the app's settings when blocked). |
| `shareLog()` | The debug log in the share sheet. |
| `installUpdate()` | The "An update is ready. Tap to install." tap. |
| `deviceId()`, `deviceName()` | What the web sends to `/api/join`: the same values the tracker uses. A new id after `signOut()`. |
| `share(text)` | The share sheet with that text. |
| `keepScreenOn(on)` | `"true"` while a replay, the highlights or the TV view plays: the screen stays on. `"false"` after, and every new page starts off. |
| `askPlace()` | Where the phone is, roughly, for your dot on the map of all the mountains. The answer comes as `Corduroy.onPlace(json)`: `{"lat","lon"}`, or `""` when it isn't known or is over an hour old. |
| `bookmark()` | Bookmarks this moment (contract 0.9.13), recording or not: a `bookmark` event into the same queue as jumps and state events. Returns `{"id":"<uuid>","t":<ms>}`, or `""` when not signed in to a rider. |

While recording (Riding or Paused) the ongoing notification also has a
**Bookmark** button (`tracker/Bookmarks.kt`, a broadcast, so it works from
the lock screen without opening the app). A tap queues the same event,
buzzes briefly and shows "Bookmarked" as the title for 3 seconds.

The app calls `window.Corduroy.setToken(token)` (or `clearToken()` when not
joined) and then `window.Corduroy.onTrackerState(json)` after every page
load, and `onTrackerState` again on every change (checked 4 times a second,
and sent every 2 s regardless):

```
{v:1, state: idle|waiting|recording|paused|stopped, resort_id, since_ms,
 stop_reason: boundary|day_over|user|low_battery|location_off|null,
 stopped_at_ms, battery_pct, charging, low_power, day_ends_at_ms, setup_needed}
```

`setup_needed` covers the three rows recording depends on (location all the
time, notifications, keep running); photos are extra. `update_line` is the
part after "Hesh 0.4.0 · ", for example "Up to date".

## Build

Gradle needs JDK 17 (the Mac's default JDK 25 makes Gradle fail with a bare "25"):

```bash
cd android
export JAVA_HOME=/Library/Java/JavaVirtualMachines/temurin-17.jdk/Contents/Home
./gradlew :app:testDebugUnitTest      # tracker rules, bridge, preflight (JVM, fake clock)
./gradlew :app:assembleDebug          # app/build/outputs/apk/debug/app-debug.apk
./gradlew :app:assembleRelease        # app/build/outputs/apk/release/app-release.apk
```

Debug builds default to `http://xumbrel:7490` and may use plain HTTP; release
builds default to `https://ski.aaro.cc` and use HTTPS only. A debug build
takes another address when started with
`adb shell am start -S -n cc.aaro.corduroy/.ui.MainActivity --es server http://10.0.2.2:7490`.

## Release signing

Release builds are signed with a dedicated key that lives outside the repo:

- `~/.android/corduroy/release.jks` (PKCS12, alias `corduroy`)
- `~/.android/corduroy/signing.properties` (`storeFile`, `storePassword`,
  `keyAlias`, `keyPassword`)

Or set `CORDUROY_KEYSTORE_FILE`, `CORDUROY_KEYSTORE_PASSWORD`,
`CORDUROY_KEY_ALIAS` and `CORDUROY_KEY_PASSWORD`. Without either, the release
build is unsigned and everything else still builds.

The key is permanent: an installed release only accepts updates signed by it.
Back up both files; never commit them. A debug build (signed with the Mac's
debug key) and a release build cannot update each other; switching means
uninstalling first, which deletes anything not yet uploaded.

## Updates

The app updates itself from the server (contract 0.6.2). On launch, after a
join and about every 6 hours (any network) it asks `GET /api/app/android`;
a higher `version_code` is downloaded into app storage, its sha256 and size
are checked, and it goes to the system installer in a PackageInstaller
session. The first time, the rider gets one "An update is ready. Tap to
install." line on the map (`appInfo().update_needs_tap`, then
`installUpdate()`) and a notification, which open the "Install unknown apps"
switch and carry on. After that, on Android 12+, updates install silently
(`UPDATE_PACKAGES_WITHOUT_USER_ACTION`, the app updating itself). It never
installs while recording or waiting (unless paused on a charger):
it waits for the stop, plus two minutes for the last uploads. With the app
on screen it waits until the rider leaves it. `appInfo().update_line` says
which ("Updates to 0.4.1 when you stop recording").

Opening the app also asks: `MainActivity.onCreate` runs `Updater.start`, and
`onResume` asks again when the last ask is at least 15 minutes old
(`UpdateRules.checkOnOpen`), so opening it from recent apps finds a new
release too. Nothing runs between opens. (Before 0.4.1 only `onCreate` asked,
so a phone that kept the app in recents could miss a release for 6 hours.)

To publish, copy the signed release APK as `corduroy.apk` into the server's
apk folder next to `android.json` (`{"version_code": 12, "version_name":
"0.4.0"}`); see `server/src/android-release.ts`. Only a
release-signed APK can update a release install. For a "newer" test build:
`./gradlew assembleDebug -PcorduroyVersionCode=13 -PcorduroyVersionName=0.4.1`.

## Runs and lifts

The web map opens the resort's own status page in the app with
`window.CorduroyApp.openStatus(resortId)`. After the page has loaded and
shown for a moment, the app reads `FR.TerrainStatusFeed` (Vail Resorts
pages set it twice: numbers, then words) and posts it to
`/api/resorts/{id}/status` once per visit and again on refresh. Only the
status page itself is read; a page without the feed is just a page.

## Chat push (Firebase)

Push is compiled in but only turns on when `app/google-services.json` exists
at build time (git-ignored). Drop the file from the Firebase console there,
rebuild, and the app registers its token with `PUT /api/device/push`. Without
the file the build stays green and the app simply gets no chat alerts.

## How the tracker works

The state machine is pure Kotlin in `app/src/main/java/cc/aaro/corduroy/core`
and follows the rules in the contract's `Tunables` description
(`schema/openapi.yaml`, 0.8.5), so Android and iPhone behave the same. Every
timing and threshold comes from `/api/tracker/config`; the few Android-only
constants are in `core/Model.kt` (`Rules`) and listed in `CONTRACT-REQUESTS.md`.

- Start never depends on a trip. Inside a resort whose lifts are open it
  records; anywhere else it waits (Waiting): GPS off but for a check every
  `waiting_check_s`, watching every resort the server knows, and recording
  begins on arrival (a fix no worse than `outside_min_accuracy_m` inside a
  resort, in a check or between checks). Waiting ends when the last resort's
  day is over.
- Leaving a resort before the day counts as real (a first lift ride, a climb
  of `drive_by_climb_m`, or `drive_by_dwell_s` spent inside it) goes back to
  Waiting instead of stopping (a drive-by). A Start that is inside a resort
  only within its fix's accuracy counts as a start from Waiting.
- A foreground service (type location) runs from the Start tap through the
  whole day, Paused and Waiting included.
- While Paused, the significant-motion sensor triggers GPS checks (at most
  `gps_window_s`), spaced from `paused_check_min_s` doubling to
  `paused_check_max_s`.
- Below `battery_low_pct` it saves power (fewer fixes); below
  `battery_stop_pct` it stops and says so. "Start anyway" keeps going below
  the stop level for the rest of that day (the resort's date while
  recording, the phone's otherwise).
- It stops by itself at day over (`day_over_after_min` after the lifts close)
  and after leaving the resort for `outside_stop_s`.
- A wake-up alarm at the next deadline (never later than `watchdog_s`) plus a
  15-minute WorkManager watchdog restart a killed tracker, or tell the rider
  and the map (`fault`) when Android won't allow it. Location turned off
  shows on the map as a stop the rider can undo.
- Points wait in Room and go up as gzip NDJSON batches over any network,
  every `batch_max_points` or 5 minutes and at Stop; a batch is deleted only
  after a 200.
- Photos and videos taken while skiing: previews on any network, full-size
  originals on wifi (or cell with `setCellUpload(true)`), in resumable chunks.

## Testing on the emulator

Use the shared `keykintest` AVD only, headless, and close it when done. The
fake server's `/` is a test page that drives the bridge the way the web map
does ("Join as a tester", "Start skiing", "Stop", "Sign out", ...) and shows
what the app pushes back ("Tracker: recording").

```bash
/opt/homebrew/share/android-commandlinetools/emulator/emulator -avd keykintest -no-window -port 5582 -no-audio &
python3 android/tools/fake_server.py                          # fake API and test page on :7490
python3 android/tools/emulator_route_test.py --fresh          # join, ride, pause, leave, stop; wait, arrive, drive-by
python3 android/tools/emulator_bridge_test.py                 # Setup, Start without location, photos, share, sign out
python3 android/tools/emulator_faults_test.py                 # battery, kill, location, network, permission, Stop without precise location, Start without a position, reboot
python3 android/tools/emulator_update_test.py NEWER.apk       # the first self-update, from the fake server
python3 android/tools/emulator_status_test.py                 # Runs and lifts from the map, refresh, back
adb -s emulator-5582 emu kill
```

`tools/make_dayover_config.py` writes a fake-server config whose day ends in a
few minutes, for the `dayover` drill. The rolling debug log the app shares
(`shareLog()`, "Share log" in the web's You) is the first thing to look at
after a ski day.
