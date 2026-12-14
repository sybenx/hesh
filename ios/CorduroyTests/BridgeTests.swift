import Foundation
import XCTest
#if SWIFT_PACKAGE
@testable import CorduroyCore
#else
@testable import Corduroy
#endif

/// The map bridge: what the page is told (trackerState, appInfo), what it may send, bookmarks and
/// the sign-out question. The same answers as Android's BridgeTest, TrackerUiTest, BookmarkRulesTest.
final class BridgeTests: XCTestCase {
    private var utc: Calendar {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = TimeZone(identifier: "UTC")!
        return c
    }

    /// 2026-01-10 12:00 UTC.
    private let noon: Int64 = 1_768_046_400_000

    private func ui(_ s: MachineState, _ edit: (inout TrackerUi.Input) -> Void = { _ in }) -> [String: Any] {
        var i = TrackerUi.Input(state: s, now: noon, calendar: utc)
        edit(&i)
        return TrackerUi.json(i)
    }

    func testIdleHasEveryKey() {
        let o = ui(MachineState())
        XCTAssertEqual(o["state"] as? String, "idle")
        for k in ["v", "state", "resort_id", "since_ms", "stop_reason", "stopped_at_ms", "battery_pct", "charging", "low_power",
                  "day_ends_at_ms", "setup_needed", "ski_area", "auto_track", "alerts_off", "limited", "only_open"] {
            XCTAssertNotNil(o[k], k)
        }
        XCTAssertEqual(o["alerts_off"] as? Bool, false)
        XCTAssertEqual(ui(MachineState()) { $0.alertsOff = true; $0.limited = true }["limited"] as? Bool, true)
        XCTAssertTrue(o["resort_id"] is NSNull)
        // And it reads back as JSON.
        let text = TrackerUi.string(TrackerUi.Input(state: MachineState(), now: noon, calendar: utc))
        XCTAssertNotNil(try? JSONSerialization.jsonObject(with: Data(text.utf8)))
    }

    func testRecordingPausedWaiting() {
        var s = MachineState()
        s.state = .riding
        s.sessionStart = noon - 3_600_000
        s.sessionResort = TestResort.trackerResort()
        s.dayOverAt = noon + 4 * 3_600_000
        s.lowPower = true
        var o = ui(s) { $0.battery = BatteryReading(level: 18, charging: false) }
        XCTAssertEqual(o["state"] as? String, "recording")
        XCTAssertEqual(o["resort_id"] as? String, TestResort.resortID)
        XCTAssertEqual(o["since_ms"] as? Int64, noon - 3_600_000)
        XCTAssertEqual(o["day_ends_at_ms"] as? Int64, noon + 4 * 3_600_000)
        XCTAssertEqual(o["battery_pct"] as? Int, 18)
        XCTAssertEqual(o["low_power"] as? Bool, true)

        s.state = .paused
        o = ui(s)
        XCTAssertEqual(o["state"] as? String, "paused")
        XCTAssertEqual(o["since_ms"] as? Int64, noon - 3_600_000)

        s = MachineState()
        s.state = .waiting
        s.waitingSince = noon - 60_000
        s.sessionResort = nil
        o = ui(s)
        XCTAssertEqual(o["state"] as? String, "waiting")
        XCTAssertTrue(o["resort_id"] is NSNull)
        XCTAssertEqual(o["since_ms"] as? Int64, noon - 60_000)
    }

    func testLocationGoneShowsAsLocationOff() {
        var s = MachineState()
        s.state = .riding
        s.sessionStart = noon - 3_600_000
        s.lastFixT = noon - 600_000
        for edit: (inout TrackerUi.Input) -> Void in [{ $0.locationOn = false }, { $0.locationAllowed = false }] {
            let o = ui(s, edit)
            XCTAssertEqual(o["state"] as? String, "stopped")
            XCTAssertEqual(o["stop_reason"] as? String, "location_off")
            XCTAssertEqual(o["stopped_at_ms"] as? Int64, noon - 600_000)
        }
        s.fault = .approximateLocation
        XCTAssertEqual(ui(s)["stop_reason"] as? String, "location_off")
    }

    func testStartingRefusalAndStops() {
        XCTAssertEqual(ui(MachineState()) { $0.starting = true; $0.startingSince = noon - 5000 }["state"] as? String, "waiting")

        let refused = ui(MachineState()) { $0.refusal = .init(reason: .lowBattery, at: noon - 1000) }
        XCTAssertEqual(refused["state"] as? String, "stopped")
        XCTAssertEqual(refused["stop_reason"] as? String, "low_battery")
        XCTAssertTrue(refused["since_ms"] is NSNull)
        // Yesterday's refusal is gone.
        XCTAssertEqual(ui(MachineState()) { $0.refusal = .init(reason: .dayOver, at: noon - 86_400_000) }["state"] as? String, "idle")

        var s = MachineState()
        s.state = .stopped
        s.stopReason = .boundary
        s.sessionStart = noon - 7_200_000
        s.sessionResort = TestResort.trackerResort()
        s.note = TransitionNote(kind: .boundary, t: noon - 1000)
        let o = ui(s)
        XCTAssertEqual(o["state"] as? String, "stopped")
        XCTAssertEqual(o["stop_reason"] as? String, "boundary")
        XCTAssertEqual(o["stopped_at_ms"] as? Int64, noon - 1000)
        XCTAssertEqual(o["resort_id"] as? String, TestResort.resortID)
        // A stop from yesterday shows as idle.
        s.note = TransitionNote(kind: .boundary, t: noon - 86_400_000)
        XCTAssertEqual(ui(s)["state"] as? String, "idle")
    }

    func testSkiAreaAndAutoTrack() {
        let o = ui(MachineState()) { $0.skiArea = ("abc", "Loveland"); $0.autoTrack = true; $0.setupNeeded = true }
        XCTAssertEqual((o["ski_area"] as? [String: Any])?["name"] as? String, "Loveland")
        XCTAssertEqual(o["auto_track"] as? Bool, true)
        XCTAssertEqual(o["setup_needed"] as? Bool, true)
    }

    func testArguments() {
        XCTAssertEqual(Bridge.id(" abc-1_2 "), "abc-1_2")
        XCTAssertNil(Bridge.id("a b"))
        XCTAssertNil(Bridge.id(""))
        XCTAssertNil(Bridge.id(String(repeating: "a", count: 65)))
        XCTAssertNil(Bridge.id("é"))
        XCTAssertEqual(Bridge.token("dev-token-1"), "dev-token-1")
        XCTAssertNil(Bridge.token("short"))
        XCTAssertNil(Bridge.token("has space in it"))
        XCTAssertNil(Bridge.token("quote\"quote\"quote"))
        XCTAssertEqual(Bridge.flag("true"), true)
        XCTAssertEqual(Bridge.flag("false"), false)
        XCTAssertNil(Bridge.flag("yes"))
        XCTAssertNil(Bridge.text("   "))
        XCTAssertNil(Bridge.text(String(repeating: "x", count: 2001)))
        XCTAssertEqual(Bridge.uuid("6F1C1B1E-1A2B-4C3D-8E9F-000000000001"), "6f1c1b1e-1a2b-4c3d-8e9f-000000000001")
        XCTAssertNil(Bridge.uuid("not-a-uuid"))
        XCTAssertEqual(Bridge.path("/chat?x=1"), "/chat?x=1")
        XCTAssertNil(Bridge.path("//evil.example"))
        XCTAssertNil(Bridge.path("https://evil.example"))
        XCTAssertNil(Bridge.path("/a b"))
        XCTAssertEqual(Bridge.linkPath(URL(string: "hesh://link/abcdefghijklmnop1234")), "/link/abcdefghijklmnop1234")
        XCTAssertNil(Bridge.linkPath(URL(string: "hesh://link/short")))
        XCTAssertNil(Bridge.linkPath(URL(string: "https://link/abcdefghijklmnop1234")))
        XCTAssertNil(Bridge.linkPath(URL(string: "hesh://other/abcdefghijklmnop1234")))
    }

    func testQuoteIsAScriptString() {
        XCTAssertEqual(JSONText.quote("a\"b\n\u{2028}"), "\"a\\\"b\\n\\u2028\"")
    }

    func testAppInfo() {
        let o = Bridge.appInfo(versionName: "0.1.0", versionCode: 7, updateLine: "Works until Sat, Jan 10", photosAllowed: true,
                               cellUpload: false, autoTrack: true, server: "https://ski.example", unsentPoints: -3)
        XCTAssertEqual(o["platform"] as? String, "ios")
        XCTAssertEqual(o["update_needs_tap"] as? Bool, false)
        XCTAssertEqual(o["unsent_points"] as? Int, 0)
        XCTAssertEqual(o["auto_track"] as? Bool, true)
    }

    func testInstallLine() {
        let now = Date(timeIntervalSince1970: Double(noon) / 1000)
        let en = Locale(identifier: "en_US_POSIX")
        XCTAssertNil(Bridge.installLine(expires: nil, now: now))
        XCTAssertEqual(Bridge.installLine(expires: now.addingTimeInterval(5 * 86_400), now: now, calendar: utc, locale: en),
                       "Works until Thu, Jan 15")
        // Times may use a narrow space before PM.
        XCTAssertEqual(Bridge.installLine(expires: now.addingTimeInterval(86_400), now: now, calendar: utc, locale: en)?
                        .replacingOccurrences(of: "\u{202F}", with: " "), "Reinstall by tomorrow at 12:00 PM")
        XCTAssertEqual(Bridge.installLine(expires: now.addingTimeInterval(-1), now: now), "Reinstall from the Mac")
    }

    func testBookmarks() {
        let e = BookmarkRules.event(id: "x", t: 5, resortId: nil)
        XCTAssertEqual(e.type, "bookmark")
        XCTAssertNil(e.resortId)
        XCTAssertEqual(BookmarkRules.reply(id: "x", t: 5), "{\"id\":\"x\",\"t\":5}")

        var s = MachineState()
        s.sessionResort = TestResort.trackerResort()
        s.sessionStart = noon - 3_600_000
        s.state = .riding
        XCTAssertEqual(BookmarkRules.resortFor(s, now: noon, calendar: utc), TestResort.resortID)
        XCTAssertTrue(BookmarkRules.inControl(s))
        s.state = .stopped
        XCTAssertEqual(BookmarkRules.resortFor(s, now: noon, calendar: utc), TestResort.resortID)
        XCTAssertFalse(BookmarkRules.inControl(s))
        XCTAssertNil(BookmarkRules.resortFor(s, now: noon + 86_400_000, calendar: utc))
        s.state = .waiting
        XCTAssertNil(BookmarkRules.resortFor(s, now: noon, calendar: utc))
        XCTAssertFalse(BookmarkRules.inControl(s))

        XCTAssertEqual(BookmarkRules.time(noon - 1000, now: noon), noon - 1000)
        XCTAssertEqual(BookmarkRules.time(noon - 600_000, now: noon), noon)
        XCTAssertEqual(BookmarkRules.time(nil, now: noon), noon)
    }

    func testSignOutWarning() {
        XCTAssertNil(LeaveRules.signOutWarning(running: false, points: 0, photos: 0))
        let r = LeaveRules.signOutWarning(running: true, points: 10, photos: 0)
        XCTAssertEqual(r?.title, "Stop recording?")
        XCTAssertEqual(r?.text, "Hesh is recording right now. Going on stops it. Some of your track hasn't uploaded yet. Going on deletes it from this phone.")
        XCTAssertEqual(LeaveRules.signOutWarning(running: true, points: 0, photos: 0, waiting: true)?.text,
                       "Hesh starts recording when you reach a mountain. Going on stops it.")
        let u = LeaveRules.signOutWarning(running: false, points: 0, photos: 2)
        XCTAssertEqual(u?.confirm, "Delete and go on")
        XCTAssertEqual(u?.text, "Some photos haven't uploaded yet. Going on stops sending them. Connect to the internet first to keep it.")
    }
}
