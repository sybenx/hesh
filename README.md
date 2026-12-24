# Hesh Ski Tracker

A ski tracker for a group at a resort. Everyone taps START in the morning; one
web map shows where everybody is right now and replays any day, with photos,
videos and chat right where they happened.

Running it day to day (status, backups, putting a version live): [OPERATING.md](OPERATING.md).

## Layout

| Folder | What lives there |
| --- | --- |
| `schema/openapi.yaml` | The API contract. Every other folder builds against it. |
| `server/` | The Docker stack: API, track processing, static map packages, landing page, APK download. |
| `android/` | Android app: tracker, media upload, START and MAPS, Firebase push. |
| `ios/` | iPhone tracker: tracking and media upload only, free-signed from Xcode. |
| `web/` | The web map: 3D map, timeline, chat, stats. Runs in a browser, inside the Android app, and as an iPhone home-screen app. |
| `pipeline/` | Builds a resort's map package from bulk downloads (Geofabrik OSM extract, USGS 3DEP, NAIP). |

## The contract

`schema/openapi.yaml` (OpenAPI 3.1) is the source of truth. Change it first,
then the code. Its header lists the conventions every codebase holds: UTC
millisecond times, client-generated ids for anything retried, trips assigned
by the server, tunables served by `/api/tracker/config` instead of compiled in.

Lint it:

```bash
npx @redocly/cli@1 lint schema/openapi.yaml
```

Browse it:

```bash
npx @redocly/cli@1 preview-docs schema/openapi.yaml
```

The full build spec is the "Family ski tracker: build spec" doc.
