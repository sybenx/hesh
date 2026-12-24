# Running Hesh

Run these from this folder, on the Mac with Tailscale on.

| Command | What it does |
| --- | --- |
| `./hesh status` | Is it up, which version is live, when it was last backed up |
| `./hesh backup` | Backs up the database now and checks the copy |
| `./hesh deploy` | Puts this folder's committed version live: server and map |
| `./hesh undo` | Goes back to the version before, or calls off a deploy you haven't clicked yet |
| `./hesh android 0.6.3` | Builds the Android app with that new number and offers it to phones |
| `./hesh android undo` | Goes back to the app before, for new downloads. Phones that updated keep the new one |

**Deploy and undo need one click from you.** They back up first, then open Dockge: click **Edit**, check the image line, click **Deploy**. The command waits and tells you when it's live.

They stop by themselves if something isn't committed, or if this folder is missing anything that's live. Then run `git pull`.

## What runs where

| | |
| --- | --- |
| Website | https://ski.aaro.cc, through xumbrel's Cloudflare tunnel |
| Server | xumbrel, port 7490. In Dockge it's still called `corduroy`, Hesh's old name |
| Logs, stop, restart | http://xumbrel:5005/compose/corduroy |
| Android app | https://ski.aaro.cc/welcome. Phones offer updates by themselves |
| iPhone app | Only by cable from Xcode, and it stops opening after 7 days: `ios/README.md` |

## Settings

- **Group name, code, organizers, removing people or trips:** in Hesh itself, as an organizer.
- **Everything else:** open http://xumbrel:5005/terminal/corduroy/corduroy/bash and run `node dist/cli.js help`.

## Where things are kept

On xumbrel, in `~/umbrel/app-data/dockge/data/docker/corduroy/`:

- `corduroy.db`: people, tracks and chat
- `media/`: photos and videos. **`./hesh backup` doesn't copy these**
- `backups/`: one a night (14 kept), plus the last 10 from `./hesh`. There's no restore command yet
- `apk/`: the Android app people download. Older ones are beside it as `apk-0.6.1` and so on

Only on this Mac, never in git. An Android release needs both:

- `~/.android/corduroy/`: the signing key. Without it, phones can't be updated
- `~/corduroy-data/private/google-services.json`: chat alerts
