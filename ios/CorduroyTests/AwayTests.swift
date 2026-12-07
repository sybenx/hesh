@testable import CorduroyCore
import XCTest

/// Away pings (contract 0.9.4).
final class AwayTests: XCTestCase {
    let t = TestResort.tunables()
    let t0 = ms(2026, 12, 8, 14, 0)
    let dayOver = ms(2026, 12, 8, 17, 30)

    func stoppedCtx(_ lvl: Int = 80, charging: Bool = false) -> AwayContext {
        AwayContext(state: .stopped, reason: .boundary, battery: BatteryReading(level: lvl, charging: charging))
    }

    func fixAt(north: Double, east: Double = 10_000, t: Int64, acc: Double = 500) -> AwayFix {
        let c = TestResort.coord(north: north, east: east)
        return AwayFix(t: t, lat: c.lat, lon: c.lon, acc: acc)
    }

    func begun() -> AwayState? { AwayRules.begin(resortId: TestResort.resortID, dayOverAt: dayOver, now: t0) }

    func testDefaultsFromContract() {
        XCTAssertEqual(t.awayPingInterval, 240_000)
        XCTAssertEqual(t.awayMaxAccuracy, 2000)
        XCTAssertEqual(t.awayStill, 400)
        XCTAssertEqual(t.awayStillMinutes, 30)
    }

    func testNoAwayAfterDayOver() {
        XCTAssertNil(AwayRules.begin(resortId: nil, dayOverAt: dayOver, now: dayOver))
        XCTAssertNil(AwayRules.begin(resortId: nil, dayOverAt: nil, now: t0))
    }

    func testPingsEveryIntervalWithStateAndAway() {
        var a = begun()
        let s1 = AwayRules.step(&a, fix: fixAt(north: 0, t: t0), context: stoppedCtx(), tunables: t, now: t0)
        let p = try! XCTUnwrap(s1.ping)
        XCTAssertEqual(p.state, .stopped)
        XCTAssertEqual(p.reason, .boundary)
        XCTAssertNil(p.fix)
        XCTAssertNotNil(p.away)
        XCTAssertEqual(p.resortId, TestResort.resortID)
        // Too soon: nothing.
        let s2 = AwayRules.step(&a, fix: fixAt(north: 2000, t: t0 + 60_000), context: stoppedCtx(), tunables: t, now: t0 + 60_000)
        XCTAssertNil(s2.ping)
        // Due again, now waiting (auto start): no resort id.
        let w = AwayContext(state: .waiting, reason: nil, battery: nil)
        let s3 = AwayRules.step(&a, fix: fixAt(north: 4000, t: t0 + 240_000), context: w, tunables: t, now: t0 + 240_000)
        XCTAssertEqual(s3.ping?.state, .waiting)
        XCTAssertNil(s3.ping?.reason)
        XCTAssertNil(s3.ping?.resortId)
        XCTAssertNotNil(s3.ping?.away)
    }

    func testOffCountsAsStoppedBoundary() {
        var a = begun()
        let s = AwayRules.step(&a, fix: fixAt(north: 0, t: t0), context: AwayContext(state: .off, reason: nil, battery: nil),
                               tunables: t, now: t0)
        XCTAssertEqual(s.ping?.state, .stopped)
        XCTAssertEqual(s.ping?.reason, .boundary)
    }

    func testCoarseFixSkipped() {
        var a = begun()
        let s = AwayRules.step(&a, fix: fixAt(north: 0, t: t0, acc: 3000), context: stoppedCtx(), tunables: t, now: t0)
        XCTAssertNil(s.ping)
        XCTAssertNotNil(a)
    }

    func testEndsAtDayOverWithLastPingWithoutAway() {
        var a = begun()
        _ = AwayRules.step(&a, fix: fixAt(north: 0, t: t0), context: stoppedCtx(), tunables: t, now: t0)
        let s = AwayRules.step(&a, fix: nil, context: stoppedCtx(), tunables: t, now: dayOver)
        XCTAssertEqual(s.ended, .dayOver)
        XCTAssertNotNil(s.ping)
        XCTAssertNil(s.ping?.away)
        XCTAssertNil(a)
    }

    func testEndsWhenStill() {
        var a = begun()
        var now = t0
        var ended: AwayRules.Step?
        // Within 400 m of one spot for 30 min.
        for i in 0...8 {
            now = t0 + Int64(i) * 240_000
            let s = AwayRules.step(&a, fix: fixAt(north: Double(i % 2) * 100, t: now), context: stoppedCtx(), tunables: t, now: now)
            if s.ended != nil { ended = s; break }
        }
        XCTAssertEqual(ended?.ended, .still)
        XCTAssertNil(ended?.ping?.away)
        XCTAssertGreaterThanOrEqual(now - t0, 30 * 60_000)
        XCTAssertNil(a)
    }

    func testMovingKeepsGoing() {
        var a = begun()
        for i in 0...12 {
            let now = t0 + Int64(i) * 240_000
            let s = AwayRules.step(&a, fix: fixAt(north: Double(i) * 1000, t: now), context: stoppedCtx(), tunables: t, now: now)
            XCTAssertNil(s.ended)
        }
        XCTAssertNotNil(a)
    }

    func testLowBatteryEnds() {
        var a = begun()
        let s = AwayRules.step(&a, fix: fixAt(north: 0, t: t0), context: stoppedCtx(20), tunables: t, now: t0)
        XCTAssertEqual(s.ended, .lowBattery)
        XCTAssertNil(s.ping?.away)
        var b = begun()
        XCTAssertNil(AwayRules.step(&b, fix: fixAt(north: 0, t: t0), context: stoppedCtx(20, charging: true), tunables: t, now: t0).ended)
    }

    func testRidingEndsSilently() {
        var a = begun()
        let s = AwayRules.step(&a, fix: nil, context: AwayContext(state: .riding, reason: nil, battery: nil), tunables: t, now: t0)
        XCTAssertEqual(s.ended, .riding)
        XCTAssertNil(s.ping)
        XCTAssertNil(a)
    }

    func testRiderStopEnds() {
        // Cancel while waiting: the tracker's own stopped ping is the last one.
        var a = begun()
        let s = AwayRules.step(&a, fix: nil, context: AwayContext(state: .stopped, reason: .user, battery: nil), tunables: t, now: t0)
        XCTAssertEqual(s.ended, .stopped)
        XCTAssertNil(s.ping)
        // Stop with no tracker ping of its own: one last ping without away.
        var b = begun()
        let s2 = AwayRules.stop(&b, context: stoppedCtx(), tunables: t, now: t0)
        XCTAssertNotNil(s2.ping)
        XCTAssertNil(s2.ping?.away)
        XCTAssertNil(b)
    }

    func testDecorateOnlyMatchingPings() {
        var a = begun()
        _ = AwayRules.step(&a, fix: fixAt(north: 0, t: t0), context: stoppedCtx(), tunables: t, now: t0)
        let w = LivePing(t: t0, batt: 80, state: .waiting)
        XCTAssertNotNil(AwayRules.decorate(w, a).away)
        let r = LivePing(t: t0, batt: 80, state: .stopped, reason: .user)
        XCTAssertNil(AwayRules.decorate(r, a).away)
        XCTAssertNil(AwayRules.decorate(w, nil).away)
    }

    func testBoundaryStopTellsTheAppItLeft() {
        let h = Harness(now: ms(2026, 12, 8, 14, 0))
        XCTAssertNil(h.start())
        h.run(seconds: 400) { _ in (0, 10_000) }
        XCTAssertEqual(h.m.state, .stopped)
        let left = h.out.compactMap { o -> Int64? in
            if case .leftResort(let id, let d) = o, id == TestResort.resortID { return d }
            return nil
        }
        XCTAssertEqual(left.count, 1)
        XCTAssertGreaterThan(left[0], h.now)
    }

    func testAwayEncodes() throws {
        let p = LivePing(t: 1, batt: 50, state: .waiting, away: Point(t: 1, lat: 1, lon: 2, alt: nil, p: nil, spd: nil, acc: 900))
        let s = String(data: try JSONEncoder().encode(p), encoding: .utf8)!
        XCTAssertTrue(s.contains("\"away\""))
    }
}
