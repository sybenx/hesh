#!/usr/bin/env python3
"""Photos and videos taken while tracking go up to the mock server: checked in the iOS Simulator.

    python3 Tools/sim_media_test.py --out /tmp/media

What it does:
  1. Makes test media with Tools/make_test_media.swift: a photo taken two hours ago; then a photo
     taken now with an iPhone camera inside the made-up resort, one with no camera details (like a
     save from a chat), one taken 5 km outside the resort, and a 2-second video.
  2. Reuses a booted simulator, or boots one headless and shuts it down at the end (also on
     failure). Never shuts down a simulator it did not boot.
  3. Starts Tools/mock_server.py with small upload pieces (256 KB) and a short wait on each, so a
     full-size photo takes several pieces.
  4. Builds and installs a Debug build with the UI test CorduroyUITests/PhotosAccessUITests, which
     answers the Photos question with "Allow Full Access" (recent simulators ignore
     `simctl privacy grant photos`). Allows Location (Always), adds the two-hours-ago photo, starts
     tracking with the debug test hooks, then adds the new photo and the video.
  5. Kills the app while a full-size file is half sent, opens it again, and waits for everything.
  6. Checks: the old photo, the chat save and the parking-lot photo never went up; the new photo
     carries its camera position; the video carries its length; every preview before its original;
     one full-size file at a time; every piece within the limit; the interrupted file went on from
     where it stopped, not from the start; all files complete with matching checksums; no contract
     violations. Removes the app again.
"""
import argparse
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import time

BUNDLE = "cc.aaro.corduroy"
HERE = os.path.dirname(os.path.abspath(__file__))
CHUNK = 262144


def sh(*args, check=True, timeout=300):
    r = subprocess.run(list(args), capture_output=True, text=True, timeout=timeout)
    if check and r.returncode != 0:
        raise RuntimeError(f"{' '.join(args)} failed: {r.stderr.strip() or r.stdout.strip()}")
    return r.stdout


def simctl(*args, check=True, timeout=180):
    return sh("xcrun", "simctl", *args, check=check, timeout=timeout)


def booted_devices():
    data = json.loads(simctl("list", "devices", "booted", "-j"))
    return [d for devs in data["devices"].values() for d in devs if d.get("state") == "Booted"]


def find_device(name):
    data = json.loads(simctl("list", "devices", "available", "-j"))
    for runtime, devs in data["devices"].items():
        if "iOS" in runtime:
            for d in devs:
                if d["name"] == name:
                    return d["udid"]
    return None


def port_free(port):
    with socket.socket() as s:
        try:
            s.bind(("127.0.0.1", port))
            return True
        except OSError:
            return False


def read_jsonl(path):
    out = []
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            for line in f:
                try:
                    out.append(json.loads(line))
                except ValueError:
                    pass
    return out


def wait_for(pred, timeout, step=0.5):
    end = time.time() + timeout
    while time.time() < end:
        if pred():
            return True
        time.sleep(step)
    return False


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--device", default="iPhone 17")
    ap.add_argument("--derived-data", default=None, help="build folder (default: <out>/build)")
    ap.add_argument("--port", type=int, default=8789)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    os.makedirs(args.out, exist_ok=True)
    media_dir = os.path.join(args.out, "media")
    mock_log = os.path.join(args.out, "mock-server.jsonl")
    if os.path.exists(mock_log):
        os.remove(mock_log)
    if not port_free(args.port):
        print(f"port {args.port} is busy; pick another with --port", file=sys.stderr)
        return 2

    print("making the photo taken before START")
    print(sh("xcrun", "swift", os.path.join(HERE, "make_test_media.swift"), media_dir, "early", timeout=600).strip())

    udid, booted_here, mock = None, False, None
    notes = {}
    try:
        already = booted_devices()
        if already:
            udid = already[0]["udid"]
            print(f"reusing booted simulator {already[0]['name']} {udid}")
        else:
            udid = find_device(args.device)
            if not udid:
                raise RuntimeError(f"no simulator named {args.device}")
            print(f"booting {args.device} {udid} headless")
            simctl("boot", udid)
            booted_here = True
            simctl("bootstatus", udid, "-b", timeout=600)

        mock = subprocess.Popen([sys.executable, "-I", os.path.join(HERE, "mock_server.py"), "--port", str(args.port),
                                 "--log", mock_log, "--max-chunk", str(CHUNK), "--chunk-delay", "0.4"],
                                stdout=open(os.path.join(args.out, "mock-server.out"), "w"), stderr=subprocess.STDOUT)
        if not wait_for(lambda: not port_free(args.port), 10, 0.2):
            raise RuntimeError("mock server did not start")
        server = f"http://127.0.0.1:{args.port}"

        simctl("terminate", udid, BUNDLE, check=False)
        simctl("uninstall", udid, BUNDLE, check=False)
        print("building, installing and answering the Photos question (UI test)")
        build = args.derived_data or os.path.join(args.out, "build")
        ui = subprocess.run(["nice", "-n", "10", "xcodebuild", "-project", os.path.join(HERE, "..", "Corduroy.xcodeproj"),
                             "-scheme", "Corduroy", "-destination", f"platform=iOS Simulator,id={udid}",
                             "-derivedDataPath", build, "-only-testing:CorduroyUITests/PhotosAccessUITests", "test"],
                            capture_output=True, text=True, timeout=1200)
        with open(os.path.join(args.out, "ui-test.log"), "w") as f:
            f.write(ui.stdout + ui.stderr)
        if ui.returncode != 0:
            raise RuntimeError("the Photos UI test failed (see ui-test.log)")
        simctl("privacy", udid, "grant", "location-always", BUNDLE)
        simctl("location", udid, "set", "30.0,-140.0")
        simctl("addmedia", udid, os.path.join(media_dir, "photo-early.jpg"))

        hooks = ["-CorduroyTestServer", server, "-CorduroyTestJoin", "TEST|Media Rider|#8e24aa",
                 "-CorduroyTestStart", "YES", "-CorduroyTestQuiet", "YES"]
        simctl("launch", udid, BUNDLE, *hooks)

        def entries():
            return read_jsonl(mock_log)

        if not wait_for(lambda: any(e.get("path") == "/api/live" and e["ping"]["state"] == "riding" for e in entries()), 90):
            raise RuntimeError("no riding ping within 90 s (START did not work)")
        print("riding; taking a photo and a video")
        print(sh("xcrun", "swift", os.path.join(HERE, "make_test_media.swift"), media_dir, "now", timeout=600).strip())
        simctl("addmedia", udid, *[os.path.join(media_dir, n) for n in
                                   ("photo-inside.jpg", "photo-saved.jpg", "photo-parking.jpg", "clip.mov")])

        def original_patches():
            return [e for e in entries() if e.get("method") == "PATCH" and e.get("variant") == "original" and e.get("status") == 200]

        if not wait_for(lambda: any(p["offset"] > 0 and not p["complete"] for p in original_patches()), 120):
            container = simctl("get_app_container", udid, BUNDLE, "data", check=False).strip()
            log = os.path.join(container, "Library", "Application Support", "Corduroy", "log.txt")
            if container and os.path.exists(log):
                shutil.copy(log, os.path.join(args.out, "app-log.txt"))
            raise RuntimeError("no full-size upload started within 120 s (app log copied)")
        cut = original_patches()[-1]
        notes["cut_media"], notes["cut_have"] = cut["media"], cut["have"]
        print(f"killing the app with {cut['media'][:8]} at {cut['have']} bytes")
        simctl("terminate", udid, BUNDLE)
        notes["cut_at"] = len(entries())
        time.sleep(2)
        simctl("launch", udid, BUNDLE)

        def all_done():
            regs = {e["media"] for e in entries() if e.get("path") == "/api/media" and e.get("status") == 200}
            done = {(e["media"], e["variant"]) for e in entries() if e.get("method") == "PATCH" and e.get("complete")}
            return len(regs) >= 2 and all((m, "preview") in done and (m, "original") in done for m in regs)

        if not wait_for(all_done, 240, 1.0):
            print("not everything finished within 240 s")
        time.sleep(3)
        simctl("io", udid, "screenshot", os.path.join(args.out, "main-screen.png"))
        container = simctl("get_app_container", udid, BUNDLE, "data").strip()
        app_log = os.path.join(container, "Library", "Application Support", "Corduroy", "log.txt")
        if os.path.exists(app_log):
            shutil.copy(app_log, os.path.join(args.out, "app-log.txt"))
    finally:
        if udid:
            simctl("terminate", udid, BUNDLE, check=False)
            simctl("location", udid, "clear", check=False)
            simctl("uninstall", udid, BUNDLE, check=False)
        if mock:
            mock.send_signal(signal.SIGINT)
            try:
                mock.wait(5)
            except subprocess.TimeoutExpired:
                mock.kill()
                mock.wait(5)
            print(f"mock server stopped (exit {mock.returncode})")
        if booted_here and udid:
            simctl("shutdown", udid, check=False)
            print(f"simulator {udid} shut down")

    app_text = ""
    if os.path.exists(os.path.join(args.out, "app-log.txt")):
        with open(os.path.join(args.out, "app-log.txt"), encoding="utf-8") as f:
            app_text = f.read()
    return report(read_jsonl(mock_log), notes, app_text)


def one_original_at_a_time(entries):
    """Full-size pieces of one item are never interleaved with another's."""
    order = [e["media"] for e in entries if e.get("method") == "PATCH" and e.get("variant") == "original"
             and e.get("status") == 200]
    finished, current = set(), None
    for m in order:
        if m != current:
            if m in finished:
                return False
            if current is not None:
                finished.add(current)
            current = m
    return True


def report(entries, notes, app_text=""):
    regs = [e for e in entries if e.get("path") == "/api/media" and e.get("status") == 200]
    items = {e["media"]: e for e in regs if e.get("first")}
    patches = [e for e in entries if e.get("method") == "PATCH"]
    ok_patches = [p for p in patches if p.get("status") == 200]
    done = {(p["media"], p["variant"]) for p in ok_patches if p.get("complete")}
    violations = [v for e in entries for v in e.get("violation", [])]
    photos = [m for m in items.values() if m["kind"] == "photo"]
    videos = [m for m in items.values() if m["kind"] == "video"]
    early_cut = 2 * 3600 * 1000 - 10 * 60 * 1000
    newest = max((m["taken_at"] for m in items.values()), default=0)

    resumed = None
    if notes.get("cut_media"):
        after = [e for i, e in enumerate(entries) if i >= notes.get("cut_at", 0) and e.get("method") == "PATCH"
                 and e.get("variant") == "original" and e.get("media") == notes["cut_media"]]
        if after:
            resumed = after[0].get("offset", 0)

    checks = [
        ("two items went up (not the one from before START, the chat save or the parking lot)", len(items) == 2),
        ("the chat save was left out as not taken with this phone's camera",
         "not shared: not taken with this phone's camera" in app_text),
        ("the parking-lot photo was left out as outside the resort", "not shared: taken outside the resort" in app_text),
        ("one full-size file at a time", one_original_at_a_time(entries)),
        ("nothing older than START", all(newest - m["taken_at"] < early_cut for m in items.values())),
        ("the photo carries its camera position",
         len(photos) == 1 and abs((photos[0].get("lat") or 0) - 30.0005) < 1e-4 and abs((photos[0].get("lon") or 0) + 140.0005) < 1e-4),
        ("the photo has its size and file name",
         len(photos) == 1 and photos[0].get("width") == 1600 and photos[0].get("height") == 1200 and bool(photos[0].get("file_name"))),
        ("the video carries its length and no made-up position",
         len(videos) == 1 and 1500 <= (videos[0].get("duration_ms") or 0) <= 2500 and videos[0].get("lat") is None),
        ("previews are JPEGs, originals declared later with their own type",
         all(m["preview_spec"]["mime"] == "image/jpeg" and m.get("original_spec") is None for m in items.values())
         and any(e.get("original_spec") for e in regs)),
        ("every preview and original complete (checksums matched)",
         bool(items) and all((m, v) in done for m in items for v in ("preview", "original"))),
        ("every piece within max_chunk_bytes", all(p.get("len", 0) <= CHUNK for p in patches)),
        ("the interrupted file went on from where it stopped", resumed is not None and resumed > 0),
        ("no contract violations", not violations),
    ]
    print("\n==== media test summary ====")
    for m in items.values():
        print(f"{m['kind']} {m['media'][:8]} taken_at {m['taken_at']} lat {m.get('lat')} lon {m.get('lon')} "
              f"duration {m.get('duration_ms')} size {m.get('width')}x{m.get('height')} name {m.get('file_name')}")
    print(f"pieces: {len(ok_patches)} stored, {sum(1 for p in patches if p.get('status') == 409)} offset fixes; "
          f"cut at {notes.get('cut_have')} bytes, went on from {resumed}")
    if violations:
        print("violations:")
        for v in violations[:20]:
            print(f"  - {v}")
    ok = True
    for name, passed in checks:
        ok &= passed
        print(f"[{'PASS' if passed else 'FAIL'}] {name}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
