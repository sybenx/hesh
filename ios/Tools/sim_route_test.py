#!/usr/bin/env python3
"""Plays a GPX ski day through the iOS Simulator against the mock server, then checks what arrived.

    python3 Tools/sim_route_test.py --app path/to/Debug-iphonesimulator/Corduroy.app --out /tmp/route

What it does:
  1. Reuses a booted simulator, or boots one headless (no Simulator.app window) and shuts it down at
     the end, also on failure. Never shuts down a simulator it did not boot.
  2. Starts Tools/mock_server.py on 127.0.0.1 (stopped at the end, also on failure).
  3. Installs the app, grants Location (Always), puts the phone at the route's first point, launches
     the app with the debug test hooks (server address, auto-join, skip setup, tap START).
  4. Sends the app to the background (opens Settings) and plays the route with `simctl location`.
     Optionally kills the app mid-route and opens it again, to check it picks up where it left off.
  5. Collects the mock server log, the app's own log and a screenshot, checks the contract rules and
     the expected state sequence, prints a summary, and removes the app again.
"""
import argparse
import json
import math
import os
import shutil
import signal
import socket
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from datetime import datetime

BUNDLE = "cc.aaro.corduroy"
HERE = os.path.dirname(os.path.abspath(__file__))


def sh(*args, check=True, timeout=180):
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
        if "iOS" not in runtime:
            continue
        for d in devs:
            if d["name"] == name:
                return d["udid"]
    return None


def parse_gpx(path):
    ns = {"g": "http://www.topografix.com/GPX/1/1"}
    root = ET.parse(path).getroot()
    pts = []
    for w in root.findall("g:wpt", ns) or root.findall(".//g:trkpt", ns):
        t = w.find("g:time", ns).text.replace("Z", "+00:00")
        pts.append((float(w.get("lat")), float(w.get("lon")), datetime.fromisoformat(t).timestamp()))
    return pts


def dist_m(a, b):
    lat1, lon1, lat2, lon2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = math.sin((lat2 - lat1) / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    return 2 * 6371008.8 * math.asin(math.sqrt(h))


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
                line = line.strip()
                if line:
                    try:
                        out.append(json.loads(line))
                    except ValueError:
                        pass
    return out


def wait_for(pred, timeout, step=1.0):
    end = time.time() + timeout
    while time.time() < end:
        if pred():
            return True
        time.sleep(step)
    return False


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--app", required=True, help="Debug-iphonesimulator/Corduroy.app")
    ap.add_argument("--gpx", default=os.path.join(HERE, "routes", "test-peak-day.gpx"))
    ap.add_argument("--device", default="iPhone 17")
    ap.add_argument("--port", type=int, default=8787)
    ap.add_argument("--out", required=True, help="folder for logs and the screenshot")
    ap.add_argument("--restart-at", type=float, default=95.0,
                    help="seconds into the route to kill and reopen the app (0 to skip)")
    ap.add_argument("--keep-app", action="store_true", help="leave the app installed")
    args = ap.parse_args()

    os.makedirs(args.out, exist_ok=True)
    mock_log = os.path.join(args.out, "mock-server.jsonl")
    if os.path.exists(mock_log):
        os.remove(mock_log)
    if not port_free(args.port):
        print(f"port {args.port} is busy; pick another with --port", file=sys.stderr)
        return 2

    udid = None
    booted_here = False
    mock = None
    results = {}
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

        mock_out = open(os.path.join(args.out, "mock-server.out"), "w")
        mock = subprocess.Popen([sys.executable, "-I", os.path.join(HERE, "mock_server.py"),
                                 "--port", str(args.port), "--log", mock_log],
                                stdout=mock_out, stderr=subprocess.STDOUT)
        server = f"http://127.0.0.1:{args.port}"
        if not wait_for(lambda: not port_free(args.port), 10, 0.2):
            raise RuntimeError("mock server did not start")
        print(f"mock server pid {mock.pid} on {server}")

        pts = parse_gpx(args.gpx)
        t0 = pts[0][2]
        simctl("terminate", udid, BUNDLE, check=False)
        simctl("uninstall", udid, BUNDLE, check=False)
        simctl("install", udid, args.app)
        simctl("privacy", udid, "grant", "location-always", BUNDLE)
        simctl("location", udid, "set", f"{pts[0][0]},{pts[0][1]}")

        launch_args = ["-CorduroyTestServer", server, "-CorduroyTestJoin", "TEST|Sim Rider|#1e88e5",
                       "-CorduroyTestStart", "YES"]
        simctl("launch", udid, BUNDLE, *launch_args)
        print("app launched; waiting for the first riding ping")

        def pings():
            return [e["ping"] for e in read_jsonl(mock_log) if e.get("path") == "/api/live"]

        if not wait_for(lambda: any(p["state"] == "riding" for p in pings()), 90):
            raise RuntimeError("no riding ping within 90 s of launch (START did not work)")
        started = time.time()
        print("riding; sending the app to the background")
        simctl("launch", udid, "com.apple.Preferences")

        restart_done = args.restart_at <= 0
        route_start = time.time()

        def pause_until(t_route):
            nonlocal restart_done
            while True:
                now = time.time() - route_start
                if not restart_done and args.restart_at <= t_route and now >= args.restart_at:
                    print(f"[{now:5.0f}s] killing the app and opening it again")
                    simctl("terminate", udid, BUNDLE, check=False)
                    time.sleep(2)
                    simctl("launch", udid, BUNDLE, *launch_args)
                    time.sleep(4)
                    simctl("launch", udid, "com.apple.Preferences")
                    restart_done = True
                    continue
                if now >= t_route:
                    return
                time.sleep(min(0.5, t_route - now))

        # The first leg (holding at the lodge while START ran) already happened.
        held = False
        for a, b in zip(pts, pts[1:]):
            ta, tb = a[2] - t0, b[2] - t0
            if tb <= 20:  # START phase
                continue
            dt = tb - ta
            d = dist_m(a, b)
            now = time.time() - route_start
            if d < 1:
                print(f"[{now:5.0f}s] hold at {a[0]:.6f},{a[1]:.6f} for {dt:.0f} s")
                simctl("location", udid, "set", f"{a[0]},{a[1]}")
                held = True
            else:
                if held and "moved_again_at" not in results:
                    results["moved_again_at"] = time.time()
                speed = d / dt
                print(f"[{now:5.0f}s] move {d:.0f} m at {speed:.1f} m/s to {b[0]:.6f},{b[1]:.6f}")
                simctl("location", udid, "start", f"--speed={speed:.2f}", "--interval=1",
                       f"{a[0]},{a[1]}", f"{b[0]},{b[1]}")
            pause_until(tb - 20)

        print("route done; waiting for the stop and the last uploads")
        wait_for(lambda: any(p["state"] == "stopped" for p in pings()), 60)
        time.sleep(15)
        simctl("launch", udid, BUNDLE)  # no test hooks: just bring it to the screen
        time.sleep(4)
        simctl("io", udid, "screenshot", os.path.join(args.out, "main-screen.png"))
        container = simctl("get_app_container", udid, BUNDLE, "data").strip()
        app_log = os.path.join(container, "Library", "Application Support", "Corduroy", "log.txt")
        if os.path.exists(app_log):
            shutil.copy(app_log, os.path.join(args.out, "app-log.txt"))
        results["elapsed_s"] = round(time.time() - started)
    finally:
        if udid:
            simctl("terminate", udid, BUNDLE, check=False)
            simctl("terminate", udid, "com.apple.Preferences", check=False)
            simctl("location", udid, "clear", check=False)
            if not args.keep_app:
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

    return report(mock_log, os.path.join(args.out, "app-log.txt"), restart=args.restart_at > 0,
                  moved_again_at=results.get("moved_again_at"))


def outside_pings_ok(pings):
    """Riding pings sent while the rider is outside must reuse the last inside fix."""
    sys.path.insert(0, HERE)
    import mock_server  # noqa: E402  (same boundary math as the server stand-in)
    fixes = [p["fix"] for p in pings if "fix" in p]
    return all(mock_server.inside(f["lat"], f["lon"]) for f in fixes) and bool(fixes)


def resume_delay(events, moved_again_at):
    """Seconds from moving again after standing still to the riding event that followed."""
    if moved_again_at is None:
        return None
    paused = [e for e in events if e.get("state") == "paused"]
    if not paused:
        return None
    later = [e for e in events if e.get("state") == "riding" and e["t"] > paused[0]["t"]]
    if not later:
        return None
    return min(e["t"] for e in later) / 1000 - moved_again_at


def paused_ping_gaps(pings):
    """Gaps in seconds between consecutive pings inside each paused stretch, and the paused count."""
    gaps, run, count = [], [], 0
    for p in sorted(pings, key=lambda p: p["t"]):
        if p["state"] == "paused":
            count += 1
            if run:
                gaps.append(round((p["t"] - run[-1]) / 1000))
            run.append(p["t"])
        else:
            run = []
    return gaps, count


def report(mock_log, app_log, restart, moved_again_at=None):
    entries = read_jsonl(mock_log)
    pings = [e["ping"] for e in entries if e.get("path") == "/api/live"]
    events = [ev for e in entries if e.get("path") == "/api/events" for ev in e.get("events", [])]
    batches = [e for e in entries if e.get("path") == "/api/points/batch" and e.get("status") == 200]
    violations = [v for e in entries for v in e.get("violation", [])]
    app_text = open(app_log, encoding="utf-8").read() if os.path.exists(app_log) else ""

    seen, states = set(), []
    for ev in sorted(events, key=lambda e: e["t"]):
        if ev["id"] in seen or ev.get("type") != "state":
            continue
        seen.add(ev["id"])
        states.append(ev["state"] + (f"({ev['reason']})" if "reason" in ev else ""))
    riding_pings = [p for p in pings if p["state"] == "riding"]
    gaps = [round((b["t"] - a["t"]) / 1000) for a, b in zip(riding_pings, riding_pings[1:])]
    accepted = sum(b["result"]["accepted"] for b in batches)

    def has_sequence(seq, want):
        i = 0
        for s in seq:
            if i < len(want) and s == want[i]:
                i += 1
        return i == len(want)

    checks = [
        ("state events riding, paused, riding, stopped(boundary)",
         has_sequence(states, ["riding", "paused", "riding", "stopped(boundary)"])),
        # A stopped ping may carry the last inside fix if it is recent; never one from outside
        # (outside fixes are caught by the violation check below).
        ("a stopped ping says boundary",
         any(p["state"] == "stopped" and p.get("reason") == "boundary" for p in pings)),
        ("pings while outside repeat the last inside fix, never a new one",
         outside_pings_ok(pings)),
        ("a paused ping was sent", any(p["state"] == "paused" for p in pings)),
        ("every riding ping has a fix", all("fix" in p for p in riding_pings) and bool(riding_pings)),
        ("no contract violations (nothing from outside, no bad pings or points)", not violations),
        ("detailed track uploaded in gzip batches", accepted >= 60 and len(batches) >= 2),
        ("tracking picked up by itself after the app was killed",
         (not restart) or "picking up the" in app_text),
    ]
    # The mock server caps paused checks at 20 s apart, so moving again shows within 30 s.
    delay = resume_delay(events, moved_again_at)
    checks.append(("back to riding within 30 s of moving again", delay is not None and delay <= 30))
    # A paused ping after every paused check: while paused, pings are at most one check gap plus
    # one GPS window apart (20 + 10 s on the mock server, plus slack for the simulator).
    paused_gaps = paused_ping_gaps(pings)
    checks.append(("paused pings at most 35 s apart", bool(paused_gaps[1]) and all(g <= 35 for g in paused_gaps[0])))
    # 0.5.0: no trip to set up; START picked Test Peak and its id rides on everything.
    test_peak = "6f1d2b3c-0000-4000-8000-000000000003"
    checks.append(("every ping and event carries the session resort (Test Peak)",
                   bool(pings) and bool(events) and all(p.get("resort_id") == test_peak for p in pings)
                   and all(e.get("resort_id") == test_peak for e in events)))
    checks.append(("no fault while permissions are fine",
                   all(p.get("fault") in (None, "app_closed") for p in pings) and bool(pings)
                   and pings[-1].get("fault") is None))
    print("\n==== route test summary ====")
    print(f"state events: {' -> '.join(states)}")
    if delay is not None:
        print(f"moving again -> riding after {delay:.1f} s")
    print(f"live pings: {len(pings)} ({len(riding_pings)} riding), riding ping gaps s: {gaps[:30]}")
    print(f"paused pings: {paused_gaps[1]}, gaps s: {paused_gaps[0]}")
    print(f"batches: {len(batches)}, points stored: {accepted}")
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
