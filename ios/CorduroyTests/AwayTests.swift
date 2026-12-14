import XCTest
#if SWIFT_PACKAGE
@testable import CorduroyCore
#else
@testable import Corduroy
#endif

/// Away pings (contract 0.9.4).
final class AwayTests: XCTestCase {
    let t = TestResort.tunables()
    let t0 = ms(2026, 12, 8, 14, 0)
    /// Lifts close 16:00: away ends an hour later.
    let closedAt = ms(2026, 12, 8, 17, 0)

    func stoppedCtx(_ lvl: Int = 80, charging: Bool = false) -> AwayContext {
        AwayContext(state: .stopped, reason: .boundary, battery: BatteryReading(level: lvl, charging: charging))
    }

    /// East 10 km: 8.5 km past Test Peak's boundary plus buffer.
    func fixAt(north: Double, east: Double = 10_000, t: Int64, acc: Double = 500, spd: Double? = nil) -> AwayFix {
        let c = TestResort.coord(north: north, east: east)
        return AwayFix(t: t, lat: c.lat, lon: c.lon, acc: acc, spd: spd)
    }

    func begun() -> AwayState? { AwayRules.begin(resort: TestResort.trackerResort(), tunables: t, now: t0) }

    func testDefaultsFromContract() {
        XCTAssertEqual(t.awayPingInterval, 10_000)
        XCTAssertEqual(t.awayMaxAccuracy, 2000)
        XCTAssertEqual(t.awayStill, 400)
        XCTAssertEqual(t.awayStillMinutes, 15)
        XCTAssertEqual(t.awayNearZoneKm, 12)
        XCTAssertEqual(t.awayFarCheckS, 420)
        XCTAssertEqual(t.lodgingRadius, 250)
        XCTAssertEqual(t.awayEndAfterCloseMin, 60)
        XCTAssertEqual(t.awayRoadInterval, 60_000)
        XCTAssertEqual(t.awayRoadSpeed, 20)
        XCTAssertEqual(t.awayNearKm, 3)
    }

    func testNoAwayAfterItsEnd() {
        XCTAssertNil(AwayRules.begin(resort: TestResort.trackerResort(), tunables: t, now: closedAt))
        XCTAssertNil(AwayRules.begin(resort: nil, tunables: t, now: t0))
        XCTAssertEqual(begun()?.endAt, closedAt)
    }

    func testFarZoneSendsDistancesOnly() throws {
        var a = begun()
        // East 20 km: 18.5 km past boundary plus buffer, beyond the 12 km near zone. Rough fix is fine.
        let s1 = AwayRules.step(&a, fix: fixAt(north: 0, east: 20_000, t: t0, acc: 3000), context: stoppedCtx(), tunables: t, now: t0)
        let p = try XCTUnwrap(s1.ping)
        XCTAssertNil(p.away)
        XCTAssertNil(p.fix)
        XCTAssertEqual(p.far?.resortId, TestResort.resortID)
        XCTAssertEqual(p.far?.resortM ?? 0, 18_500, accuracy: 50)
        XCTAssertNil(p.far?.lodgingM)
        XCTAssertEqual(a?.far, true)
        XCTAssertNil(AwayRules.decorate(LivePing(t: t0, batt: 80, state: .waiting), a).away)
        // Next far check only after away_far_check_s.
        var now = t0 + 60_000
        XCTAssertNil(AwayRules.step(&a, fix: fixAt(north: 2000, east: 20_000, t: now), context: stoppedCtx(), tunables: t, now: now).ping)
        now = t0 + 420_000
        XCTAssertNotNil(AwayRules.step(&a, fix: fixAt(north: 4000, east: 20_000, t: now), context: stoppedCtx(), tunables: t, now: now).ping?.far)
        // Back inside the near zone: the dot at once.
        now += 5_000
        let back = AwayRules.step(&a, fix: fixAt(north: 4000, east: 10_000, t: now), context: stoppedCtx(), tunables: t, now: now)
        XCTAssertNotNil(back.ping?.away)
        XCTAssertNil(back.ping?.far)
        XCTAssertEqual(a?.far, false)
    }

    func lodgingAt(east: Double) -> LodgingBook {
        let c = TestResort.coord(north: 0, east: east)
        return LodgingBook(lodging: Lodging(lat: c.lat, lon: c.lon, t: t0 - 8 * 3_600_000), judgedDate: "2026-12-08")
    }

    func testBackAtLodgingEndsWithBackHome() {
        let book = lodgingAt(east: 20_000)
        var a = begun()
        var now = t0
        let s1 = AwayRules.step(&a, fix: fixAt(north: 0, east: 19_000, t: now, acc: 100), context: stoppedCtx(), tunables: t, lodging: book, now: now)
        XCTAssertEqual(s1.ping?.far?.lodgingM ?? 0, 1000, accuracy: 20)
        now += 600_000
        let s2 = AwayRules.step(&a, fix: fixAt(north: 50, east: 20_000, t: now, acc: 100), context: stoppedCtx(), tunables: t, lodging: book, now: now)
        XCTAssertEqual(s2.ended, .backHome)
        XCTAssertEqual(s2.ping?.backHome, true)
        XCTAssertNil(s2.ping?.away)
        XCTAssertNil(s2.ping?.far)
        XCTAssertNil(a)
    }

    func testLodgingIsTheFirstGoodLocationOfTheDayOutsideEveryResort() {
        var b = LodgingBook()
        XCTAssertFalse(b.consider(lat: 1, lon: 1, acc: 2000, t: 1, date: "2026-12-08", outsideEveryResort: true, radius: 250), "too rough")
        XCTAssertTrue(b.consider(lat: 1, lon: 1, acc: 20, t: 2, date: "2026-12-08", outsideEveryResort: true, radius: 250))
        XCTAssertFalse(b.consider(lat: 2, lon: 2, acc: 20, t: 3, date: "2026-12-08", outsideEveryResort: true, radius: 250), "only the first")
        XCTAssertEqual(b.lodging?.lat, 1)
        // Next day starting at a resort: the old lodging stays.
        XCTAssertFalse(b.consider(lat: 3, lon: 3, acc: 20, t: 4, date: "2026-12-09", outsideEveryResort: false, radius: 250))
        XCTAssertEqual(b.lodging?.lat, 1)
        XCTAssertTrue(b.consider(lat: 4, lon: 4, acc: 20, t: 5, date: "2026-12-10", outsideEveryResort: true, radius: 250))
        XCTAssertEqual(b.lodging?.lat, 4)
    }

    func testStartAwayFromResortsLearnsLodging() {
        let h = Harness()
        h.startWaiting()
        XCTAssertNotNil(h.m.lodgingBook.lodging)
    }

    func testWaitingCheckPingsCarryFar() throws {
        let h = Harness()
        h.startWaiting()
        h.clear()
        h.checkAt(east: 20_000)
        h.advance(30)
        h.tick()
        let far = try XCTUnwrap(h.pings.last?.far)
        XCTAssertEqual(far.resortId, TestResort.resortID)
        XCTAssertEqual(far.resortM, 18_500, accuracy: 50)
        XCTAssertEqual(far.lodgingM ?? 0, 14_000, accuracy: 50)
        XCTAssertNil(h.pings.last?.away)
    }

    func testWaitingBackAtLodgingStopsWithBackHome() {
        let h = Harness()
        h.startWaiting()  // lodging: 6 km east
        h.checkAt(east: 9_000)  // away from it
        h.advance(30); h.tick()
        XCTAssertEqual(h.m.state, .waiting)
        h.clear()
        h.checkAt(east: 6_100)
        h.advance(30); h.tick()
        XCTAssertEqual(h.m.state, .stopped)
        XCTAssertEqual(h.m.s.stopReason, .dayOver)
        XCTAssertEqual(h.pings.last?.backHome, true)
        XCTAssertTrue(h.notifies.isEmpty, "the rider sees nothing new")
        XCTAssertEqual(h.out.filter { if case .backAtLodging = $0 { return true } else { return false } }.count, 1, "watched for heading out again")
    }

    func testWaitingAtLodgingRightAfterStartKeepsWaiting() {
        let h = Harness()
        h.startWaiting()
        h.checkAt(east: 6_000)
        h.advance(30); h.tick()
        XCTAssertEqual(h.m.state, .waiting)
    }

    func testRoadPaceNeedsTwoFastFarFixes() {
        var a = begun()
        var now = t0
        XCTAssertNotNil(AwayRules.step(&a, fix: fixAt(north: 0, t: now, spd: 25), context: stoppedCtx(), tunables: t, now: now).ping)
        // Second fast far fix: road pace now, so 10 s later is not due.
        now += 10_000
        XCTAssertNil(AwayRules.step(&a, fix: fixAt(north: 250, t: now, spd: 25), context: stoppedCtx(), tunables: t, now: now).ping)
        XCTAssertEqual(AwayRules.interval(a, tunables: t), 60_000)
        now += 50_000
        XCTAssertNotNil(AwayRules.step(&a, fix: fixAt(north: 1500, t: now, spd: 25), context: stoppedCtx(), tunables: t, now: now).ping)
        // Slow again (a town): the fast pace at once.
        now += 10_000
        XCTAssertNotNil(AwayRules.step(&a, fix: fixAt(north: 1550, t: now, spd: 5), context: stoppedCtx(), tunables: t, now: now).ping)
    }

    func testFastPaceNearTheArea() {
        var a = begun()
        // East 3 km: 1.5 km past boundary plus buffer, inside away_near_km.
        var now = t0
        _ = AwayRules.step(&a, fix: fixAt(north: 0, east: 3_000, t: now, spd: 25), context: stoppedCtx(), tunables: t, now: now)
        now += 10_000
        XCTAssertNotNil(AwayRules.step(&a, fix: fixAt(north: 250, east: 3_000, t: now, spd: 25), context: stoppedCtx(), tunables: t, now: now).ping)
    }

    func testSpeedFromTwoFixesWhenThePhoneGivesNone() {
        var a = begun()
        var now = t0
        _ = AwayRules.step(&a, fix: fixAt(north: 0, t: now), context: stoppedCtx(), tunables: t, now: now)
        now += 10_000
        _ = AwayRules.step(&a, fix: fixAt(north: 300, t: now), context: stoppedCtx(), tunables: t, now: now)  // 30 m/s
        now += 10_000
        XCTAssertNil(AwayRules.step(&a, fix: fixAt(north: 600, t: now), context: stoppedCtx(), tunables: t, now: now).ping)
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
        let s2 = AwayRules.step(&a, fix: fixAt(north: 50, t: t0 + 5_000), context: stoppedCtx(), tunables: t, now: t0 + 5_000)
        XCTAssertNil(s2.ping)
        // Due again, now waiting (auto start): no resort id.
        let w = AwayContext(state: .waiting, reason: nil, battery: nil)
        let s3 = AwayRules.step(&a, fix: fixAt(north: 100, t: t0 + 10_000), context: w, tunables: t, now: t0 + 10_000)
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

    func testEndsAnHourAfterLiftsCloseWithLastPingWithoutAway() {
        var a = begun()
        _ = AwayRules.step(&a, fix: fixAt(north: 0, t: t0), context: stoppedCtx(), tunables: t, now: t0)
        XCTAssertNil(AwayRules.step(&a, fix: nil, context: stoppedCtx(), tunables: t, now: closedAt - 1).ended)
        let s = AwayRules.step(&a, fix: nil, context: stoppedCtx(), tunables: t, now: closedAt)
        XCTAssertEqual(s.ended, .closed)
        XCTAssertNotNil(s.ping)
        XCTAssertNil(s.ping?.away)
        XCTAssertNil(a)
    }

    func testEndsWhenStill() {
        var a = begun()
        var now = t0
        var ended: AwayRules.Step?
        // Within 400 m of one spot for 15 min.
        for i in 0...8 {
            now = t0 + Int64(i) * 240_000
            let s = AwayRules.step(&a, fix: fixAt(north: Double(i % 2) * 100, t: now), context: stoppedCtx(), tunables: t, now: now)
            if s.ended != nil { ended = s; break }
        }
        XCTAssertEqual(ended?.ended, .still)
        XCTAssertNil(ended?.ping?.away)
        XCTAssertGreaterThanOrEqual(now - t0, 15 * 60_000)
        XCTAssertLessThan(now - t0, 20 * 60_000)
        XCTAssertNil(a)
    }

    func testMovingKeepsGoing() {
        var a = begun()
        for i in 0...12 {
            let now = t0 + Int64(i) * 240_000
            let s = AwayRules.step(&a, fix: fixAt(north: Double(i) * 500, t: now), context: stoppedCtx(), tunables: t, now: now)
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
        let left = h.out.compactMap { o -> String? in
            if case .leftResort(let r) = o { return r?.resort.id }
            return nil
        }
        XCTAssertEqual(left, [TestResort.resortID])
    }

    func testAwayEncodes() throws {
        let p = LivePing(t: 1, batt: 50, state: .waiting, away: Point(t: 1, lat: 1, lon: 2, alt: nil, p: nil, spd: nil, acc: 900))
        let s = String(data: try JSONEncoder().encode(p), encoding: .utf8)!
        XCTAssertTrue(s.contains("\"away\""))
    }

    // MARK: - Around town (0.9.24)

    func aroundBegun() -> AwayState? {
        AwayRules.beginAround(resorts: [TestResort.trackerResort(), TestResort.farResort], at: nil, from: nil)
    }

    /// The room: 3 km east of the center (1.5 km past the boundary plus buffer).
    func room(_ t: Int64, jitter: Double = 0, acc: Double = 40) -> AwayFix { fixAt(north: jitter, east: 3000, t: t, acc: acc) }

    func testAroundDefaultsFromContract() {
        XCTAssertEqual(t.aroundInterval, 45_000)
        XCTAssertEqual(t.aroundStill, 100)
        XCTAssertEqual(t.aroundSettleMinutes, 5)
        XCTAssertEqual(t.aroundHeartbeat, 900)
    }

    func testAroundNeverEndsByItself() {
        var a = aroundBegun()
        XCTAssertEqual(a?.isAround, true)
        // A rider's own Stop, a day-over stop, low battery, the lodging: still going.
        XCTAssertNil(AwayRules.stop(&a, context: stoppedCtx(), tunables: t, now: t0).ended)
        let dayOver = AwayContext(state: .stopped, reason: .dayOver, battery: BatteryReading(level: 10, charging: false))
        let step = AwayRules.step(&a, fix: room(t0 + 48 * 3_600_000), context: dayOver, tunables: t, now: t0 + 48 * 3_600_000)
        XCTAssertNil(step.ended)
        XCTAssertNotNil(step.ping?.away)
        XCTAssertNotNil(a)
        // Riding again ends it.
        let riding = AwayContext(state: .riding, reason: nil, battery: nil)
        XCTAssertEqual(AwayRules.step(&a, fix: nil, context: riding, tunables: t, now: t0).ended, .riding)
        XCTAssertNil(a)
    }

    func testAroundSettlesInTheRoomAndMovesToTheClubhouse() {
        var a = aroundBegun()
        var pings: [Point] = []
        var now = t0
        for i in 0..<16 {
            now = t0 + Int64(i) * 45_000
            let step = AwayRules.step(&a, fix: room(now, jitter: i % 2 == 0 ? 30 : -30), context: stoppedCtx(), tunables: t,
                                      resorts: [TestResort.trackerResort()], now: now)
            if let p = step.ping?.away { pings.append(p) }
        }
        XCTAssertEqual(a?.isSettled, true)
        // Moving pace for the first 5 minutes, then nothing until the heartbeat.
        XCTAssertEqual(pings.count, 7)
        // The heartbeat: the spot again, with a fresh time.
        now += Int64(t.aroundHeartbeat) * 1000
        let beat = AwayRules.heartbeat(&a, context: stoppedCtx(), tunables: t, now: now)
        XCTAssertEqual(beat.ping?.away?.lat, a?.stillLat)
        XCTAssertEqual(beat.ping?.away?.t, now)
        // The clubhouse, 250 m north: a ping right away, at the moving pace.
        now += 10_000
        let walk = AwayRules.step(&a, fix: room(now, jitter: 250), context: stoppedCtx(), tunables: t, now: now)
        XCTAssertNotNil(walk.ping?.away)
        XCTAssertEqual(a?.isSettled, false)
    }

    func testAroundFarOutSendsOnlyDistancesFromTheNearestResort() {
        var a = aroundBegun()
        // 15 km south of Test Peak; Far Peak is 35 km away.
        let f = fixAt(north: -15_000, east: 0, t: t0, acc: 800)
        let step = AwayRules.step(&a, fix: f, context: stoppedCtx(), tunables: t,
                                  resorts: [TestResort.farResort, TestResort.trackerResort()], now: t0)
        XCTAssertNil(step.ping?.away)
        XCTAssertEqual(step.ping?.far?.resortId, TestResort.resortID)
        XCTAssertEqual(step.ping?.reason, .boundary)
    }

    func testAroundDecoratesAnyStop() {
        var a = aroundBegun()
        _ = AwayRules.step(&a, fix: room(t0), context: stoppedCtx(), tunables: t, now: t0)
        XCTAssertNotNil(AwayRules.decorate(LivePing(t: t0, batt: 80, state: .stopped, reason: .user), a).away)
    }

    func testOldSavedAwayStillReads() throws {
        var a = begun()!
        a.lastAway = nil
        var json = String(data: try JSONEncoder().encode(a), encoding: .utf8)!
        json = json.replacingOccurrences(of: ",\"around\":true", with: "")
        let back = try JSONDecoder().decode(AwayState.self, from: json.data(using: .utf8)!)
        XCTAssertFalse(back.isAround)
    }
}
