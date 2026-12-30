# Hesh: notes for agents

The app was first called Corduroy (renamed Hesh 2026-12-02). Everything people see says Hesh. On purpose unchanged: the Android/iPhone app id `cc.aaro.corduroy` (changing it would force reinstalls), code identifiers, the `window.Corduroy`/`window.CorduroyApp` JS APIs, `corduroy.*` storage keys, `/corduroy.apk`, data file names, and the `~/corduroy-data` folder. The code moved from `~/corduroy-ski-tracker` to `~/hesh` on 2026-12-30; the old path is a link to it, kept so older sessions still open.

Spec: https://claude.ai/artifact/Aj7jiHqYgzbStArxygj3xy ("Family ski tracker: build spec"). Read it before building a piece.

## The contract comes first

- `schema/openapi.yaml` is the API. Server, Android, iPhone and web all build against it.
- Need a field or endpoint that is not there? Change `schema/openapi.yaml` in its own commit first, lint it, then the code. Never let one codebase drift from it.
- Keep the conventions in its `info.description`: UTC ms times, local dates in the resort's zone, SI units, client-generated UUIDs for batches, events, messages and media, trips assigned by the server.
- Timings and thresholds come from `GET /api/tracker/config` (`Tunables`). Never compile them into the apps: the iPhone build expires after 7 days and can only be reinstalled over a cable.

## Hosting

- **Use `./hesh` to back up, deploy, undo and release Android; `OPERATING.md` explains it.** Don't do those by hand over ssh. If a step is missing, add it to `hesh`, and keep `OPERATING.md` true and to one page.
- The server runs on one of Aaron's Umbrel boxes as a Docker stack, behind a reverse proxy, most likely a Cloudflare tunnel.
- Fallback for setup, not runtime failover: if Cloudflare gives trouble during the build, or the chosen machine has no tunnel set up, put the reverse proxy on racknerd or racknerd2 instead. The apps talk to one address; no automatic switching. Keep the server free of anything that only works behind one proxy.
- Design for that proxy: every request under 100 MB (media goes up in 8 MiB chunks), and the live stream sends a keepalive every 20 s so it outlives the proxy's idle timeout.
- Adding the tunnel route or DNS name is his call: ask him for that specific yes before touching Cloudflare.

## Rules from the spec

- Nothing is hardcoded to Vail. A resort is a name and a boundary.
- A tracker fault must never drain a phone without the rider knowing.
- No Overpass API calls, at build time or run time.

## Rules from Aaron

- Build the most convenient app first. Copy and docs describe what it does and how easy it is; never pitch privacy or security as a feature.
- No new Cloudflare resources (Workers, Pages, R2, DNS records, tunnel routes) without his explicit yes for that one thing. Host on his own machines.
- No em dashes in user-facing copy.
- Clean up what you start: one emulator (the shared `keykintest` AVD), one dev server, one test browser at a time; close each in the same turn; never kill what another session started. Gradle daemons may stay with a 20-minute idle timeout in `gradle.properties`.

## The map's bottom card

Aaron, 2026-12-08, after features kept pushing the riders out of it: the bottom card is the Dec 6 layout, and it stays that way.

- Play, the time and LIVE (or Back to live) on one line; one slider for the whole day with a dot for each photo and message; its start time and "Now" under it; the rider strip (everyone, swipe sideways) under that.
- The rider strip shows every time: live or looking back, signed in or watching, with the history open or closed.
- A new feature never takes the strip's place and never makes the card change shape by mode. Give it a spot of its own: a map button on the right (Chat, Keep skiers in view), the top bar, the map menu, or Your day. If you think it has to go in the bottom card, ask Aaron first.
- `npm run shots -- days replay` (web/) fails if the strip is missing.
