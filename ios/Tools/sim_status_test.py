#!/usr/bin/env python3
"""Runs and lifts (contract 0.7.0) in the iOS Simulator, against the mock server.

    python3 Tools/sim_status_test.py --out /tmp/status
    python3 Tools/sim_status_test.py --out /tmp/status --real-page https://www.example.com/lift-status

What it does:
  1. Reuses a booted simulator, or boots one headless and shuts it down at the end (also on
     failure). Never shuts down a simulator it did not boot.
  2. Starts Tools/mock_server.py, which serves Test Peak's made-up status page (the feed set twice,
     numbers then names, like a Vail Resorts page) and lists it as Test Peak's `status_url`.
  3. Builds and runs the UI test RunsAndLiftsUITests: open the page from Runs and lifts under
     Open the map, wander to another page on the site, Refresh, close, open again.
  4. Screenshots: the main screen with the button, and the Runs and lifts screen.
  5. Checks what the mock server got: exactly three reports (open, Refresh, open again), each a
     valid ResortStatusIn saying what the page says, as of the page's own time, nothing from the
     other page, and the page fetched with the browser's own user agent. Removes the app and the
     test runner again.

With --real-page, skips the UI test: Test Peak's status page is that address instead, the app opens
it once (one ordinary visit) and the script reports what was read from it.
"""
import argparse
import json
import os
import signal
import socket
import subprocess
import sys
import time

BUNDLE = "cc.aaro.corduroy"
RUNNER = "cc.aaro.corduroy.uitests.xctrunner"
HERE = os.path.dirname(os.path.abspath(__file__))
STATUS_POST = "/status"


def sh(*args, check=True, timeout=300, env=None):
    r = subprocess.run(list(args), capture_output=True, text=True, timeout=timeout, env=env)
    if check and r.returncode != 0:
        raise RuntimeError(f"{' '.join(args)} failed: {r.stderr.strip()[-2000:] or r.stdout.strip()[-2000:]}")
    return r


def simctl(*args, check=True, timeout=180):
    return sh("xcrun", "simctl", *args, check=check, timeout=timeout).stdout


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


def ui_test(name, udid, build, out, server):
    env = dict(os.environ, TEST_RUNNER_CORDUROY_SERVER=server)
    r = sh("nice", "-n", "10", "xcodebuild", "-project", os.path.join(HERE, "..", "Corduroy.xcodeproj"),
           "-scheme", "Corduroy", "-destination", f"platform=iOS Simulator,id={udid}", "-derivedDataPath", build,
           f"-only-testing:CorduroyUITests/RunsAndLiftsUITests/{name}", "test",
           check=False, timeout=1500, env=env)
    with open(os.path.join(out, f"{name}.log"), "w") as f:
        f.write(r.stdout + r.stderr)
    return r.returncode == 0


def build_app(udid, build, out):
    r = sh("nice", "-n", "10", "xcodebuild", "-project", os.path.join(HERE, "..", "Corduroy.xcodeproj"),
           "-scheme", "Corduroy", "-configuration", "Debug", "-destination", f"platform=iOS Simulator,id={udid}",
           "-derivedDataPath", build, "CODE_SIGN_IDENTITY=-", "build", check=False, timeout=1500)
    with open(os.path.join(out, "build.log"), "w") as f:
        f.write(r.stdout + r.stderr)
    if r.returncode != 0:
        raise RuntimeError("build failed; see build.log")
    return os.path.join(build, "Build", "Products", "Debug-iphonesimulator", "Corduroy.app")


def is_report(e):
    return e.get("method") == "POST" and str(e.get("path", "")).endswith(STATUS_POST)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--device", default="iPhone 17")
    ap.add_argument("--port", type=int, default=8797)
    ap.add_argument("--out", required=True)
    ap.add_argument("--derived-data", default=None, help="build folder (default: <out>/build)")
    ap.add_argument("--real-page", default=None, help="open this status page once instead of running the UI test")
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)
    build = args.derived_data or os.path.join(args.out, "build")
    mock_log = os.path.join(args.out, "mock-server.jsonl")
    if os.path.exists(mock_log):
        os.remove(mock_log)
    if not port_free(args.port):
        print(f"port {args.port} is busy; pick another with --port", file=sys.stderr)
        return 2

    udid, booted_here, mock = None, False, None
    results = {"ui_reports": None}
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

        cmd = [sys.executable, "-I", os.path.join(HERE, "mock_server.py"), "--port", str(args.port), "--log", mock_log]
        if args.real_page:
            cmd += ["--status-url", args.real_page]
        mock = subprocess.Popen(cmd, stdout=open(os.path.join(args.out, "mock-server.out"), "w"),
                                stderr=subprocess.STDOUT)
        server = f"http://127.0.0.1:{args.port}"
        deadline = time.time() + 10
        while port_free(args.port) and time.time() < deadline:
            time.sleep(0.2)

        simctl("terminate", udid, BUNDLE, check=False)
        simctl("uninstall", udid, BUNDLE, check=False)
        join = ["-CorduroyTestServer", server, "-CorduroyTestJoin", "TEST|Lift Checker|#1e88e5",
                "-CorduroyTestQuiet", "YES"]

        if args.real_page:
            app = build_app(udid, build, args.out)
            simctl("install", udid, app)
            print(f"one visit to {args.real_page}")
            simctl("launch", udid, BUNDLE, *join, "-CorduroyTestShowStatus", "YES")
            deadline = time.time() + 60
            while time.time() < deadline and not any(is_report(e) for e in read_jsonl(mock_log)):
                time.sleep(1)
            time.sleep(2)
            simctl("io", udid, "screenshot", os.path.join(args.out, "real-page.png"))
        else:
            print("UI test: Runs and lifts")
            results["ui"] = ui_test("testSharedOncePerVisitAndOnRefresh", udid, build, args.out, server)
            results["ui_reports"] = len([e for e in read_jsonl(mock_log) if is_report(e)])

            simctl("launch", udid, BUNDLE)
            time.sleep(6)
            simctl("io", udid, "screenshot", os.path.join(args.out, "1-main.png"))
            simctl("terminate", udid, BUNDLE)
            simctl("launch", udid, BUNDLE, "-CorduroyTestShowStatus", "YES")
            time.sleep(5)
            simctl("io", udid, "screenshot", os.path.join(args.out, "2-runs-and-lifts.png"))
    finally:
        if udid:
            simctl("terminate", udid, BUNDLE, check=False)
            simctl("uninstall", udid, BUNDLE, check=False)
            simctl("uninstall", udid, RUNNER, check=False)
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
    entries = read_jsonl(mock_log)
    if args.real_page:
        return report_real(entries, args.real_page)
    return report(entries, results, f"http://127.0.0.1:{args.port}/test/status-page", args.out)


def report(entries, results, page_url, out):
    reports = [e for e in entries if is_report(e)]
    ui_reports = reports[:results["ui_reports"] or 0]
    pages = [e for e in entries if e.get("path") == "/test/status-page"]
    others = [e for e in entries if e.get("path") == "/test/status-other"]
    as_of = {p.get("as_of") for p in pages}
    violations = [v for e in entries for v in e.get("violation", [])]
    agents = {p.get("user_agent") or "" for p in pages}
    bodies = [r.get("body", {}) for r in reports]
    checks = [
        ("UI test: shared on open, not from another page, again on Refresh and on the next visit",
         results.get("ui", False)),
        ("exactly three reports during the UI test", len(ui_reports) == 3),
        ("every report says what the page says (null groomed false, extreme double black)",
         bool(reports) and all(r.get("matches_page") for r in reports)),
        ("as of the page's own time", bool(bodies) and all(b.get("source_time") in as_of for b in bodies)),
        ("source_url is the status page", bool(bodies) and all(b.get("source_url") == page_url for b in bodies)),
        ("the other page on the site was visited and nothing came from it",
         bool(others) and not any("Not This Run" in json.dumps(b) for b in bodies)),
        ("the page saw the browser's own user agent",
         bool(agents) and all("AppleWebKit" in a and "Mobile/" in a and "Corduroy" not in a for a in agents)),
        ("no contract violations", not violations),
        ("screenshots", all(os.path.exists(os.path.join(out, f)) for f in ("1-main.png", "2-runs-and-lifts.png"))),
    ]
    print("\n==== runs and lifts test summary ====")
    print(f"page loads: {len(pages)}, other page: {len(others)}, reports: {len(reports)} "
          f"(during the UI test: {len(ui_reports)})")
    for a in sorted(agents):
        print(f"  user agent: {a}")
    if bodies:
        b = bodies[0]
        print(f"  first report: {len(b.get('lifts', []))} lifts, {len(b.get('runs', []))} runs, "
              f"source_time {b.get('source_time')}")
    for v in violations[:10]:
        print(f"  violation: {v}")
    ok = True
    for name, passed in checks:
        ok &= bool(passed)
        print(f"[{'PASS' if passed else 'FAIL'}] {name}")
    return 0 if ok else 1


def report_real(entries, url):
    reports = [e for e in entries if is_report(e)]
    violations = [v for e in entries for v in e.get("violation", [])]
    print("\n==== real page visit ====")
    print(url)
    if not reports:
        print("[FAIL] nothing was shared (no feed found, or the page did not load)")
        return 1
    b = reports[0].get("body", {})
    lifts, runs = b.get("lifts", []), b.get("runs", [])
    def count(items, key):
        out = {}
        for i in items:
            out[i.get(key)] = out.get(i.get(key), 0) + 1
        return out
    print(f"source_time {b.get('source_time')} ({time.strftime('%Y-%m-%d %H:%M:%S', time.gmtime(b.get('source_time', 0) / 1000))} UTC)")
    print(f"{len(lifts)} lifts by status: {count(lifts, 'status')}")
    print(f"{len(runs)} runs: {sum(1 for r in runs if r.get('open'))} open, "
          f"{sum(1 for r in runs if r.get('groomed'))} groomed; by difficulty: {count(runs, 'difficulty')}")
    print(f"areas: {sorted({r.get('area') for r in runs if r.get('area')})[:12]}")
    for v in violations[:10]:
        print(f"  violation: {v}")
    ok = reports[0].get("status") == 200 and not violations and (lifts or runs)
    print(f"[{'PASS' if ok else 'FAIL'}] one visit, one valid report")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
