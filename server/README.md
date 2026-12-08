# Hesh server

One Node process with one SQLite file. It takes the riders' pings, tracks,
events, photos, videos and chat, works tracks into runs and lifts, sends chat
alerts, and serves the web map, the resort map packages and the Android app. The API is
`../schema/openapi.yaml`; requests are checked against that file itself.

## Run it locally

```bash
npm ci
npm run build
DATA_DIR=./data PORT=8080 node dist/server.js
```

Tests: `npm test` (vitest, no network, no Docker).

After the contract changes: `npm run gen` (copies `schema/openapi.yaml` into
`src/generated/openapi.json` and regenerates `src/generated/api.ts`), then
build and test. `node scripts/gen-contract.mjs <file>` reads another copy of
the contract instead.

### Settings

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `8080` | Listen port. |
| `DATA_DIR` | `./data` (`/data` in the image) | Database, `secret.key`, `packages/`, `apk/`. |
| `WEB_DIR` | `./web` (`/app/web` in the image) | Built web map. Unknown paths fall back to its `index.html`. Without it a placeholder page shows. |
| `TRUST_PROXY` | loopback and private networks | Which peers may set `X-Forwarded-For`. A list of addresses or CIDRs, or `true`/`false`. |
| `DEFAULT_GROUP_ID` | first group created | Group served when a read has no `?group=`. |
| `LOG_LEVEL` | `info` | `silent` to turn logs off. |
| `PROCESS_DEBOUNCE_MS` | `20000` | Track processing runs this long after a rider's last write to a day (at most `PROCESS_MAX_WAIT_MS`, 120 s, after the first). |
| `SSE_KEEPALIVE_MS` | `20000` | Comment line on open streams so proxies keep them. |
| `CODE_ATTEMPTS` / `CODE_WINDOW_MS` | `10` / 10 min | Wrong group codes allowed per address (IPv6: per /64) before `429`. |
| `CODE_GLOBAL_ATTEMPTS` | `100` | Wrong group codes allowed from everywhere together per window. |
| `BACKUP_KEEP` / `BACKUP_HOUR` | `14` / `3` | Daily backups kept, and the server-local hour they run (also once on start). `BACKUP_KEEP=0` turns them off. |
| `MIN_FREE_BYTES` | 5 GB | Below this much free space in the data folder, new photos and videos are refused for now (`507`); phones keep them and try later. |
| `MOTION_DAY_MAX_BYTES` | 256 MiB | Raw motion files (contract 0.9.16): most one device sends for one date; past it the phone drops the rest of that day's files (`413`). |
| `MOTION_MAX_BYTES` | 20 GiB | Raw motion files: no more are taken once `<data>/motion` holds this much (`507`; phones keep them and try later). |
| `MOTION_MIN_FREE_BYTES` | twice `MIN_FREE_BYTES` | Raw motion files are refused below this much free space, so photos and videos keep their room. |
| `VAPID_SUBJECT` | `https://ski.aaro.cc` | Sent with web pushes so push services know who runs the server (`https:` URL or `mailto:`). |
| `FCM_SERVICE_ACCOUNT` | first `.json` in `<data>/secrets/` | Firebase service account for Android pushes. Without one, Android pushes are skipped and everything else works. |

### What is in the data folder

| Path | What |
| --- | --- |
| `corduroy.db` (+ `-wal`, `-shm`) | Everything except files. |
| `secret.key` | Signs device tokens and private media links. Made once; the server will not start if it is damaged. Back it up with the database. |
| `vapid.json` | Web push keys, made once. Changing them means every browser subscribes again. |
| `secrets/` | Put the Firebase service account JSON here to turn on Android pushes, then restart. |
| `media/<id>/preview`, `media/<id>/original` | Uploaded photos and videos. |
| `motion/<rider>/<device>/<date>/*.hmot.gz` | Raw accelerometer, gyroscope and barometer while Riding (contract 0.9.16), 5-minute gzip files. `motion/README.md` describes the format and has a Python reader. `motion/.incoming/` holds uploads on their way. |
| `logs/` | Each phone's latest tracker log, and the map's frame times. |
| `avatars/<rider>.jpg` | Profile pictures, 256 px squares. |
| `packages/<resort>/` | Resort map packages. |
| `apk/corduroy.apk` | The Android app download. |
| `backups/<date>/` | Daily snapshot: `corduroy.db`, `secret.key`, `vapid.json`. The newest 14 are kept. |

## Deploy on xumbrel (Dockge)

The stack builds from a checkout of this repo and keeps everything in one
data folder.

1. In the Dockge console, clone the repo next to the stack, for example into
   the stack folder `corduroy/` as `corduroy/src`.
2. New stack `corduroy`, paste `server/compose.yaml`, and set in its `.env`:
   ```
   CORDUROY_SRC=./src
   CORDUROY_DATA=./data
   ```
3. Deploy. The map answers on port 7490: `http://xumbrel:7490`.

From a plain shell with Docker instead: `cd server && docker compose up -d --build`.

To update: `git pull` in the checkout, then rebuild and redeploy the stack.
The database moves forward by itself on start.

## Set up (admin CLI)

Inside the container (`docker exec corduroy node dist/cli.js help` lists
everything). Group and resort accept an id or the exact name.

```bash
# The family group. Codes ignore case and surrounding spaces.
docker exec corduroy node dist/cli.js group create --name "Family" --code "<the code>"

# A resort from just a boundary (GeoJSON Polygon, MultiPolygon, Feature or
# FeatureCollection). Copy the file into the data folder first so the
# container can read it.
docker exec corduroy node dist/cli.js resort create --name "<Resort>" \
  --boundary /data/<boundary>.geojson --timezone America/Denver --lifts-close 16:00 --buffer-m 200

# Or a full package from the pipeline (folder with manifest.json, boundary,
# runs, lifts, optional terrain/imagery PMTiles). The manifest's resort id is
# kept, so importing a rebuild updates the same resort and its trips; --id
# picks a different one. Tile size and zoom range are passed on to the map.
docker exec corduroy node dist/cli.js resort import --dir /data/import/<folder> [--id <resort id>]

# That is all: trips build themselves. Riding inside any resort files the
# day under the group's trip there (days up to trip_gap_days apart join one
# trip). `trip create` is kept only to repair by hand:
# docker exec corduroy node dist/cli.js trip create --group "Family" --resort "<Resort>" --start 2026-12-07 --end 2026-12-12

# Retune the trackers for one group without a reinstall (contract defaults otherwise).
docker exec corduroy node dist/cli.js group tunables --group "Family" --set live_interval_s=30
```

Lists: `group list`, `resort list`, `trip list`, `rider list`. A wrong code
can be changed with `group set-code`; phones that already joined keep working.

Organizers can do most of this from the app: the group's first rider is its
organizer and can rename the group, change its code, make others organizers,
remove a rider or a trip, and hide a resort (a test area only organizers
see). Repairs from the CLI: `trip remove --id`, `resort remove --id`.

### Run and lift status

Riders share which runs and lifts are open: when someone opens the resort's
own status page in the app, the app reads its lists and sends them to
`POST /api/resorts/{id}/status`. The server keeps the newest, matches names
to the map's runs and lifts, and tells open maps. Organizers set the page
from the app, or: `resort set-status-url --id <resort> --url https://...`.
Vail's is set already.

### Backups

A snapshot of the database plus `secret.key` and `vapid.json` is written to
`<data>/backups/<date>/` on start and every day at 03:00 (server time); the
newest 14 are kept. `docker exec corduroy node dist/cli.js backup now` writes
one on demand. Photos and videos are plain files in `<data>/media`, so a full
copy off the box is those two folders, for example:

```bash
rsync -a <host>:<data>/backups <host>:<data>/media /path/to/safe/place/
```

To restore: stop the stack, copy a backup's three files and the `media`
folder into an empty data folder, start it.

The Android app goes in `<data>/apk/corduroy.apk` and downloads from `/corduroy.apk`.

## Fake riders for the map

```bash
npx tsx scripts/simulate-rider.ts --server http://localhost:8080 --code "<the code>" --name "Sim 1" --backfill-min 60
```

Joins (the same name is the same rider on every run), uploads an hour of laps
inside the first resort (or `--resort NAME`), which starts today's trip
there, then keeps riding live: pings every
`live_interval_s`, a batch every minute, jumps and pauses as events. `--once`
stops after the backfill. Ctrl-C sends the last batch and a stopped ping.

## Photos, videos, chat and alerts

- Uploads go in chunks (`PATCH /api/media/{id}/{variant}` with
  `Upload-Offset`), resume from the offset `POST /api/media` or `HEAD` reports,
  and complete when the sha256 matches. A photo without its own position is
  placed on the rider's track, and placed again when a late batch arrives.
- Media of a rider with `media_public` off gets links that carry their own
  signature (good for 7 days or more), so `<img>` and `<video>` work with no
  header. Viewers without the code never see those items. Videos support
  Range requests.
- `GET .../media.zip` streams a day's originals with no buffering.
- Chat alerts go out by web push and, once a Firebase service account is in
  `secrets/`, by FCM. A rider who is riding gets theirs when they pause, stop
  or go quiet, as one alert ("3 new messages").
- Garmin FIT files (`POST /api/import/fit`) add the watch's track; the same
  file twice is stored once.

## How it fits together

- `src/app.ts`: routes for joining, tracking and reading.
  `src/routes-media-chat.ts`: media, avatars, chat, push targets, FIT.
  `src/media.ts`, `src/messages.ts`, `src/push.ts`, `src/fit.ts`,
  `src/avatar.ts` do that work. `src/ingest.ts`: points, events, live pings,
  OwnTracks, staleness. `src/day.ts`: the day read. `src/hub.ts`: the live
  stream. `src/store.ts`: groups, riders, devices, resorts, trips.
- Trips build themselves (`src/filing.ts`): each point goes to the resort
  whose boundary plus buffer contains it, on that resort's local date, and
  that ride day joins the group's trip there within `trip_gap_days`, or
  starts a new one. Points in no resort are counted as `dropped`. Events
  file by the session `resort_id` the phone sends, media by the trip the
  rider is on that day, and messages by the sender's trip that day, else
  the group's trip that day (chat from the lodge shows on the map).
- Drive-bys: a phone that started away from every resort waits, and goes
  back to waiting if it leaves a resort before its first lift ride. When a
  rider goes from riding or paused back to waiting, `src/ingest.ts` keeps
  the points and events since they arrived under no trip (`trip_id` empty,
  remembered in `drive_bys` for late uploads) and drops a day left with
  nothing else, so driving past a resort makes no trip.
- Live view (`src/live.ts`): each riding ping gets the rider's speed and
  what they are on ("Riding Riva Ridge", "On Chair 11") from the fix, the
  fix before it and the resort's runs and lifts; plus when the recording
  began and when the phone will stop on its own.
- `src/access.ts` works out which lifts lead to each run from the drawn
  map; the manifest serves it as `access.json`, written into the package
  folder on first request and again for each new build.
  `npx tsx scripts/access-check.ts <package folder> [run name...]` prints it.
- Points are keyed by rider, source and time, so a live fix and the same fix
  in a later batch are stored once. Batch ids, event ids and device ids make
  retries safe.
- `src/processor.ts` calls `processRiderDay` from `src/processing/` for a
  rider's day after writes settle, stores segments and stats, and tells open
  maps with `day_updated`. If processing fails, ingest and the raw track
  keep working.
- Every stored row carries a change number; a day's `cursor` is the latest
  one, so `?since=` returns only what changed after it. The counter is saved
  as it moves, so it never goes back after a restart.
