# Hesh web map

The web map of Hesh Ski Tracker ("Hesh" on the home screen). The one map: live riders, replay of any trip day, the resort's runs and lifts,
photos and videos where they were taken, chat, and each rider's day. Runs in a
browser, inside the Android app's WebView, and as an iPhone home-screen app.

Vite + TypeScript + Preact for the floating UI, MapLibre GL JS for the map,
`pmtiles` for terrain and imagery. Everything is bundled: no CDNs, no
third-party tile or font servers at run time.

Everything a person sees says Hesh (title, manifest, welcome page, copy,
push alerts). Code names stay `corduroy`: `localStorage` keys
(`corduroy.*`), cache names, `window.Corduroy`, `window.CorduroyApp` and the
`/corduroy.apk` path that phones download from.

## Build

```bash
cd web
npm install
npm run build        # type-checks, then writes dist/
```

The server serves `web/dist/` at `/` with SPA fallback. The map reads the
contract's endpoints on the same origin (`/api/...`) and the resort package
files from the URLs in `/api/resorts/{id}/package`.

Pages:

- `/` the live map.
- `/welcome` the landing page: open the live map, get the Android app
  (`/corduroy.apk`, saved as `Hesh.apk`; the install steps show after the
  tap), "On iPhone? Talk to Aaron.". Linked from the watcher's menu ("Get the
  app"). Served by the same SPA fallback; it does not load the map code.
- `/join` joining as a page of its own (group code, then name, color and
  picture), without the map. After joining it opens the map; inside the
  Android app it calls `CorduroyApp.joined(token, riderId)` instead.

## What the map does

- **Trips build themselves** (contract 0.5): nobody enters dates. The header
  shows the group's current trip if anyone rode today, else the most recent
  trip. The picker under the resort name lists every trip, newest first
  ("Juniper Ridge, Dec 1 to 2"), with its ride days (rest days left out).
  Picking a day of an older trip shows that trip; LIVE goes back to the trip
  people are on today. Every `day_updated` also fetches the trip list again,
  so a new ride day or a whole new trip shows up on its own.
- **Before any trip**: "Nothing yet. Tap START on your phone at the resort
  and it shows up here." over the resort's map: the only resort, or a small
  picker (from `/api/resorts`) to look around when there are several. Each
  resort has "Save map for offline", since there is no trip yet to save it
  automatically.

- **Snow, Trail map or Satellite**: the mountain button opens a small
  chooser: Snow (no photos; white snow, hillshade lit from the northwest,
  contour lines made in a web worker from the package's own Terrain-RGB
  tiles with maplibre-contour, 20 m / 100 m or 50 ft / 250 ft up close,
  labels on the bigger ones), Trail map (white snow, the woods, runs and
  lifts, no shading or contours, and small arrows in each run's color
  pointing downhill and up each lift, from zoom 13 for runs and 12.5 for
  lifts), Satellite (the package's photos), 3D on or off (with any look),
  and "Show the whole mountain". Remembered on this device; Satellite stays
  the default. Packages with no photos open in Snow.
  `node dev/look-trail.mjs <server> [out-dir] "Vail" [lon,lat ...]` takes
  read-only screenshots of a real resort in Trail map, and checks the arrows
  against MapLibre's own terrain heights.
- **Lifts in the air in 3D** (`src/map/cables.ts`): a line layer is painted
  onto the terrain, so chairlifts and gondolas are drawn by a small WebGL
  layer instead, as cables strung straight from station to station (8 m up
  at the stations, at least 12 m up between them, going over a tower only
  where the ground would rise above the line). Towers stand under it where
  it bends over the ground and at least every 250 m between, fading in from
  zoom 13.5 so a whole-resort view stays clean. The flat line stays under the
  cable as a faint shadow carrying the name and arrows. T-bars, platters,
  rope tows and carpets stay on the ground. A tap on a cable picks its lift.
  `MOCK_LOCAL_RESORT=~/corduroy-data/packages/vail node dev/look-cables.mjs`
  takes side-on screenshots with cables and with the old painted lines.
- **Rendering cost**: the map draws at no more than 2x the CSS size, so a
  2.6x phone screen draws about 40% fewer pixels in 3D for a barely visible
  difference.
- **Which way is downhill** (`src/map/facing.ts`): OSM lines are drawn either
  way, so once the package's elevation tiles are in, the contour worker reads
  the height at both ends of every run and lift (zoom 12, about 15 m per
  pixel) and the page turns runs to run downhill and lifts to run up (ends
  within 4 m of each other: no arrows). Packages with no terrain get no
  arrows.
- **The default view looks up the mountain**, like a printed trail map: base
  at the bottom of the screen, peaks at the top. The base is the middle of
  the lowest lift bottoms (within 90 m of the lowest one; lifts climbing at
  least 40 m); the high ground is the middle of the highest quarter of run
  and lift tops; the bearing runs from one to the other. It needs two such
  lifts and at least 150 m of climb over 400 m, else the view stays north
  up (test areas, small hills). The runs and lifts are framed at that
  bearing (not a north-up box), in 3D with the usual tilt. Kept per resort
  and package version on the device, so the next open faces the right way at
  once; the first open turns once the heights are in. The compass shows
  under the map button only while the map is turned, and turns it to north; "Show the whole mountain" goes back to the view
  from the base. Rotating stays free.
- **From where you are**: when you're out riding at the resort (your own
  dot, live), the map opens on you and Follow me centers on you, both turned
  up the slope you're on (the fall line from the heights 40 m around you;
  gentler than 4 degrees and it keeps the resort's facing), keeping the 3D
  tilt. In a browser that already lets this site read its location, the
  map opens there the same way; it never asks. Contours come from the saved terrain, so they draw with no
  signal. `node dev/look-snow.mjs <server> "Vail"` takes read-only
  screenshots of a real resort in Snow (only GETs pass through).
  When the package has a `trees` file, Snow draws the woods like a printed
  trail map: a faint grey-green tint, a fine stipple and a light edge, above
  the shading and under the contours and runs. Satellite leaves them out.
  "Save map for no signal" keeps the file and counts it in the size.
- **Runs and lifts**: when someone has shared the resort's run and lift
  status (`GET /api/resorts/{id}/status`, reloaded on the `resort_status`
  stream event), closed runs and lifts draw faded and thinner (closed lifts
  dashed; a closed run's name says "· Closed"), groomed runs get a fine white dash, and lifts on hold or opening
  later get "on hold" / "opens later" at their label, in Snow and Satellite.
  Where an open run ends on a closed one, the short closed stretch that
  leads on to the next open run or lift (the status's `links`, 0.9.21) is
  drawn open in its run's colour, so the open runs read as one way down;
  tapping it opens the open run it leads into.
  A chip under the header ("Run status from 8:12 AM") opens the list: lifts
  with their state, runs by area with open or closed and groomed, names the
  map does not know included. "Runs and lifts" in the mountain button's menu
  (shown when the resort has a `status_url`) calls
  `window.CorduroyApp.openStatus(resortId)` inside the Android app, else
  opens the resort's page in a new tab.
- **Quiet map** (2026-12-07): people's tracks sit under the printed runs, so a
  run's own color always shows. Each person's current run (their latest run and
  anything since) is a thick band in their color with the run down its middle;
  the rest of the day is a thin faded line, your own a little stronger. Tapping
  someone bands their whole day; replay bands the run being played; Show all of
  the day's tracks bands everything (`paintStrength` in `src/map/tracks.ts`). Name
  tags never overlap each other or another face: in order of importance (the
  open card's rider, then whoever is moving) a tag sits under its dot, else
  over it, else waits (`placeTags` in `src/map/riders.ts`). A merged bubble
  with one person moving names them and the others ("Theo 20 mph · Jun"); a
  stopped rider reads "Jun on Sunday Stroll", one not seen lately "Ava 26 min ago".
- **The map at rest** (2026-12-07): one row of top bar (resort and day, what's
  open, Update lifts, then You or More), round map buttons down the right
  edge under it (map, find me, keep skiers in view, chat; nothing with words), and the bottom card.
  A new feature doesn't add a permanent button over the map without folding
  or removing one. Text sizes come only from the seven in `tokens.css`.
- **The bottom card** (the Dec 6 layout, kept on purpose; see "The map's
  bottom card" in the top-level CLAUDE.md): Play, the time and LIVE (Back to
  live when looking back, Highlights once the day is over) on one line; the
  whole day as one slider with a dot for each photo and message; its start
  time and "Now" under it; then the rider strip, every time, live or looking
  back, signed in or watching. Nothing else goes in it: Chat (with how many
  are new) and Keep skiers in view are map buttons on the right, Your day is
  your picture in the top bar, Show all of the day's
  tracks is in the map menu. Live, only the slider's knob can be grabbed.
  Sliding it only moves the time (the card keeps its size); a tap opens the
  history over it: a fine slider covering one
  piece of the day (a run, a lift ride, a stop) so a finger's width is
  seconds, its arrows stepping one piece at a time, and everyone's rows with
  the day's photos, messages, bookmarks and moments; the day slider lines up
  under the rows. Using the map folds the history away; the time stays. The
  top bar's day name opens the trip's days; a past day opens at its end.
- **Replay** moves every dot along its track to the slider's time, shows the
  track so far solid and the rest faint, shows only photos taken by then, and
  shows the chat as it was. Chat lines from the last three minutes float over
  the sender's dot, live and in replay.
- **Riding now**: while looking back, a banner says how many riders are moving
  right now (riding and not stale; paused does not count), with Go live.
- **Rider card**: live status ("On a break for 12 min" from
  `LastSeen.state_since`), speed, altitude, battery, the day's vertical, runs,
  top speed, distance, biggest air, named runs, and every run and lift. Tapping
  a run replays the map to it.
- **Chat**: floating panel. Reading needs nothing; writing needs a token.
  Messages are posted with a client id and shown at once, confirmed when the
  server answers, with a retry if it fails.
- **Photos and videos**: the Photos button over Chat (always there, on the
  map of all the mountains too) opens everyone's photos from every trip, newest
  first and by day (`src/ui/Photos.tsx`): Add at the top, Save all for each
  trip. It took the place of Add and Save on Your day and Save in the day
  picker. On the map: pins with thumbnails. The viewer plays video with
  `playsinline` and `preload="metadata"` straight from `original_url` (the
  server answers Range requests, which iPhone needs). Save uses the server's
  URL plus `download=1`; a trip's Save all uses the trip's `zip_url`. Media URLs are
  never built here.
- **Watching** needs nothing: a shared link opens the live map with no join
  prompt. The top bar ends, for a watcher, with a More menu: Sign in with
  your phone, Get the app, Share the map, and "Skiing with them? Join your group".
- **Share the mountain** (Share in You, or Share the map in a watcher's More menu): one watch link for
  everyone, as text with Copy, a QR code and the phone's share sheet. Riders
  also see the group code line.
- **You** (joined riders): a page from your avatar in the top bar or your
  chip in the rider list. Recording status (with Stop inside the Android app;
  in a browser the status the server last heard, no Stop), picture (shown at
  once, can be removed), name (tap to change), color (other riders' colors
  greyed out), "Show your photos and videos to people who are just watching",
  the group code with Copy (`Me.group_code`), "Add a Garmin watch day",
  chat alerts (browsers), the server, "Join as someone else" and "Leave the
  group" (asks first). Inside the app also the photo and cell data switches,
  the app's version and update line, and Share log.
- **Add a Garmin watch day** (from You): pick one or more .fit files; each
  goes up with a progress line and is listed with the day it went to ("Monday,
  Dec 7 · 16 runs · 21,900 ft"), then the day reloads. Each added day opens
  Phone vs watch.
- **Phone vs watch** (contract 0.8.4 `Day.compare`): when both your phone and
  a watch recorded the day, Your day gets a small table (runs, vertical, top
  speed, distance, time on snow, and the difference), and a page lists the
  day's runs and lifts with the phone's and the watch's time side by side,
  matched by overlap, marking what only one of them found. The map itself
  keeps the merged day.
- **Day summary** (from the day picker, "See your day"): runs, vertical, top
  speed, biggest air, named runs, time on snow, your track, and the group
  ranked by vertical, with Share and the day's photos and videos.
- **Group settings** (organizers only, from You): rename the group, change
  the code ("People who already joined keep working"), make riders
  organizers, remove riders or trips (each asks first), and hide or show
  areas ("Hidden areas are only visible to organizers").
- **Join**: from the watcher's menu or Chat's "Join to chat", and on its own
  inside the Android app whenever it has no token. Group code, then a name,
  color (taken ones crossed out) and an optional picture, or "Joined before on
  another phone? Pick your name". `device_id` is made once and kept (the
  app's own inside the app), so retries never make a second rider.
- **Offline**: see below.
- **Home screen**: `manifest.webmanifest` ("Hesh Ski Tracker", short name
  "Hesh"), icons, and Apple touch icon, so iPhones can add it to the Home
  Screen as Hesh.
- **Chat alerts**: after joining, one tap turns on web push
  (`/api/push/vapid-key`, then `PUT /api/device/push` with `kind: webpush`).
  On iPhone this exists only in the home-screen app (iOS 16.4+); in a Safari
  tab the card says how to add it to the Home Screen instead.

## Offline

`public/sw.js` (registered only in production builds, and only on https or
localhost):

- **App shell** (page, scripts, styles, label font, icons): cached on install,
  plus whatever the first visit loaded before the worker took over.
- **Resort package**: after the map loads the shown trip's package (or on
  "Save map for offline" before any trip), the page fetches every
  file whole (boundary, runs, lifts, terrain and imagery PMTiles) into
  `corduroy-pkg-<resort>-<version>` and asks for persistent storage. The
  worker answers the PMTiles reader's Range requests by slicing the cached
  file. A new `package_version` means a new cache; the old one is dropped.
- **"Map saved"**: shown only once a reload with no signal would work: the
  package is saved, the worker controls the page, and the trip list, chat,
  group and shown day have been fetched again through it. The last trip list
  is also kept in localStorage, used when the trip list can't load.
- **Trips, days, chat, group, package manifest, page loads**: network first,
  but after 3 s, or on a 5xx (the tunnel's 502/530), the saved copy is served
  and the network finishes behind. Only the app's own pages fall back to the
  saved page. Photo previews and avatars: last copy at once, refreshed behind.
- **Mobile data**: when the phone says it is on mobile data (Android
  Chrome and the app's WebView tell; iPhones don't) and the resort isn't
  saved yet, the map doesn't download the whole package on its own. A pill
  offers "Save map for no signal (57 MB)" with the size from the manifest,
  and it saves by itself once the phone is on wifi. The map still loads tiles
  as needed.
- **Live stream**: never cached. With no signal the top bar says Offline.

## Staying live

- First-load requests (trip list, package and its files, the day) are retried
  with backoff and when the device comes back online; a top-up with no cursor
  loads the day whole.
- The live stream is always read with `fetch` (the header only with a token),
  so a connection silent for 50 s (keepalives come every 20 s) is reopened for
  every viewer. Coming back after 20 s in the background reconnects at once.
- A new token (web join, `Corduroy.setToken`) reloads the shown day whole,
  keeping the replay time, so photos shared with the group appear at once.
- Drawing: the settled day is one source rebuilt per day load or top-up;
  live points go to a small tail source folded in every few minutes; replay
  changes filters at most four times a second. A top-up track with
  `full: true` replaces the rider's track.

## Chat alert payload

The worker reads the contract's `PushNote` (`title`, `body`, `tag`, `url`,
`message_id`) from the push body, falls back to plain text as the body, and
on tap focuses an open map (opening chat) or opens `url`.

## Develop without the server

```bash
npm run mock         # mock server on :8787, also serves dist/
npm run dev          # Vite on :5173, proxies /api, /packages to the mock
```

`dev/mock-server.mjs` answers with contract-shaped data (0.2.3) for a made-up
resort ("Juniper Ridge"): five simulated riders (three riding, one on a break,
one whose phone went quiet), today and yesterday with runs, lifts, jumps and
stats, chat, photos and a short video (`dev/fixtures/clip.webm`), the join
flow (group code `POWDER`), and push endpoints. `dev-token` is a valid token
for Maya. Options:

| Env | Effect |
| --- | --- |
| `PORT=9000` | Different port. |
| `MOCK_SCENARIO=boundary-only` | Package with an empty runs and lifts list, like a quick test area. |
| `MOCK_SCENARIO=3d` | Adds made-up terrain and imagery PMTiles, built in memory at start (a few seconds). |
| `MOCK_PROXY=http://xumbrel:7490` | Serve `dist/` but pass `/api` and `/packages` to a real server. |
| `MOCK_PING_MS=45000` | Real ping rate (default 2 s so things move). |
| `MOCK_TRIPS=none` | No trips yet (the "Nothing yet" screen). |
| `MOCK_RESORTS=1` | Only Juniper Ridge (default: three resorts, two with only a boundary). |
| `MOCK_LOCAL_RESORT=~/corduroy-data/packages/vail` | Serve one real package from disk instead (read-only, no trips). `MOCK_LOCAL_TREES=<file>` adds a trees file to it. |
| `MOCK_TREES=none` | Juniper Ridge's package without its trees file. |
| `MOCK_STATUS=none` | Nobody has shared run status yet (default: a made-up status from two hours ago, with names the map does not know). |
| `MOCK_STEP_MS=200` | Denser tracks (default one fix every 3 s), for performance checks. |

`POST /dev/control` with JSON `{ "freeze": true }` (open streams go silent
without closing), `{ "navigate_status": 502 }` (page loads fail) or
`{ "slow_ms": 12000 }` (API calls hang) drives the headless checks.

Point the dev server at a real server instead: `CORDUROY_API=https://host npm run dev`.

## Screenshots and checks

```bash
npm run build && npm run shots              # everything
npm run shots -- replay chat                # only some groups
```

Groups: `live`, `replay`, `days`, `chat`, `media`, `join`, `entry`, `welcome`,
`retry`, `stream`, `sw`, `offline`, `you`, `trips`, `look`, `organizer`,
`snow`, `3d`, `trees`, `status`, `boundary`. Starts the mock, drives headless Chromium
(Playwright, no visible window) at phone (390x844) and desktop (1440x900)
width, and writes `docs/screenshots/*.png`. PASS/FAIL lines check, among
others: the token handover, the day top-up after `day_updated`, LIVE and the
riding-now banner, that the slider stays put until dragged, the day picker,
sending chat, chat hidden after the replay time, photo pins and save links,
video playback, the join flow (and a token handed over after load bringing
in private photos), first-load failures retrying, a silent stream reopening,
the saved copy winning over a 502 or a hanging network, a reload with no
signal after "Map saved", and reconnecting. It
closes the browser and the mock on exit, also on failure.

`node dev/map-shots.mjs [out-dir] [watch start cards live together trail replay]`
checks the map side of the Hesh redesign the same way, at phone size, with a
fake `window.CorduroyApp`: Start skiing, Waiting and Cancel, the battery,
location and stopped cards, Done for the day, a rider's card, floating chat,
the map menu, runs and lifts, merged riders and following them, tapping a run
or lift, and replay play/pause. Pictures go to `docs/screenshots/redesign/`.

`node dev/probe.mjs <scenario> <width> <height> [rider | js:<code>]` opens one
headless page, runs one step and prints the camera state; handy for map bugs.
Icons come from `brand/` at the repo root, copied into `public/`. `node dev/make-clip.mjs`
re-records the mock video.

## How the page gets the token

Watching needs no token. A token lets you chat and adds photos and videos
from riders who keep theirs to the group. The page looks for it in this order:

1. **URL fragment (Android WebView, links).** Load the map as
   `https://<host>/#token=<rider token>`. The page reads it once, stores it in
   `localStorage` (`corduroy.token`), and removes it from the address bar.
   Other fragment parameters are kept.
2. **JavaScript call.** `window.Corduroy.setToken('<token>')` stores it and
   reconnects the live stream with it. `window.Corduroy.clearToken()` forgets
   it; `window.Corduroy.hasToken()` says whether one is stored. Handy from
   `WebView.evaluateJavascript` when the app gets a new token later.
3. **Web join.** Joining with the group code stores the token the same way.

With a token the live stream is opened with `fetch` and an
`Authorization: Bearer` header; without one, plain `EventSource`. Reads send
the header too. If the server answers `401`, the page carries on without the
token.

The Android WebView needs `settings.domStorageEnabled = true` so the token
survives restarts; without it the page keeps it for that visit only.

## Inside the Android app's WebView

What the page relies on from the app:

- `domStorageEnabled = true` (token, settings) and service workers (on by
  default in WebView) for the saved map.
- A file chooser (`WebChromeClient.onShowFileChooser`) for the picture and
  watch-file pickers. The picture input is `accept="image/*"`, so the chooser
  can offer the camera.
- A `DownloadListener` for Save, Save all and `/corduroy.apk` links
  (they are plain links; `download=1` makes the server send them as files).
- Fragment `#token=` or `window.Corduroy.setToken(...)` for the token (above).
- Optional `window.CorduroyApp.openStatus(resortId)`: "Runs and lifts" calls
  it to open the resort's status page in the app (which can read and share
  it). Without it the page opens `status_url` in a new tab.
- `window.CorduroyApp` recording calls and `window.Corduroy.onTrackerState(json)`:
  every name, argument and the state's fields are listed at the top of
  `src/nativeApp.ts`. Start skiing always calls `start()`; the app opens Setup
  itself when it needs to. Without `CorduroyApp` (a plain browser) there is no
  Start card and the map is for watching.

## Resort packages

Read from `/api/resorts/{id}/package` (contract 0.2.2+). Runs may be lines or
areas; color comes from `piste:difficulty` (falling back to `difficulty`), and
pistes whose `piste:type` is not `downhill` get a quiet dashed line. Terrain
and imagery use the manifest's `tile_size` (512 when absent), `minzoom`,
`maxzoom` and `encoding`. 3D switches on only after the first heights have
loaded, then the map tilts in. The overview frames the runs and lifts; with
none (a test area) it frames today's riding, else the boundary.

## Optional URL parameters

- `?group=<uuid>` passes a group id to group-scoped reads (`/api/trips`,
  `/api/stream`, `/api/messages`). Omit it for the server's default group.
- `?chat=1` opens with the chat panel open (used by alert taps).

## Layout

| Path | What |
| --- | --- |
| `src/main.tsx` | Boot: token, service worker, landing page or map. |
| `src/mapApp.tsx` | The map and its UI, loaded as one chunk. |
| `src/live.ts` | Picks the trip, loads the resort and a day, follows the stream, tops up on `day_updated`, chat. |
| `src/replay.ts` | Where each rider is at the map's time; the day's slider range. |
| `src/stream.ts` | Live stream with reconnect and backoff. |
| `src/store.ts` | App state and track merging. |
| `src/offline.ts`, `public/sw.js` | Service worker hookup and the worker. |
| `src/push.ts` | Chat alerts. |
| `src/map/` | Map style, resort layers, tracks, rider dots, photo pins. |
| `src/ui/` | Floating UI (Preact): top bar, timeline, rider card, chat, viewer, join, landing page. |
| `src/generated/api.ts` | Types from `schema/openapi.yaml` (`npm run gen`). |
| `public/glyphs/` | Map label font (Inter, OFL), prebuilt by `npm run glyphs`. |
| `dev/` | Mock server, screenshot script, probe, clip and glyph builders. |
