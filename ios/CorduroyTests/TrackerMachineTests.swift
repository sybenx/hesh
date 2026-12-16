import XCTest
#if SWIFT_PACKAGE
@testable import CorduroyCore
#else
@testable import Corduroy
#endif

/// Every transition of the tracker, with a fake clock, fake fixes and a fake battery.
final class TrackerMachineTests: XCTestCase {

    // MARK: - Off -> Riding (START)

    func testStartInsideGoesRiding() {
        let h = Harness()
        XCTAssertNil(h.start())
        XCTAssertEqual(h.m.state, .riding)
        XCTAssertEqual(h.m.gpsMode, .high)
        XCTAssertEqual(h.transitions.count, 1)
        XCTAssertEqual(h.transitions.first?.0, .off)
        XCTAssertEqual(h.transitions.first?.1, .riding)
        XCTAssertEqual(h.transitions.first?.2.kind, .started)
        XCTAssertEqual(h.events.map(\.state), [.riding])
        XCTAssertNil(h.events.first?.reason)
        XCTAssertEqual(h.events.first?.type, "state")
        XCTAssertEqual(h.records.count, 1)
        XCTAssertEqual(h.pings.count, 1)
        XCTAssertEqual(h.pings.first?.state, .riding)
        XCTAssertNotNil(h.pings.first?.fix, "a riding ping always carries a fix")
        XCTAssertEqual(h.pings.first?.lowPower, false)
        XCTAssertNil(h.pings.first?.reason)
        XCTAssertEqual(h.m.s.dayOverAt, ms(2026, 12, 8, 17, 30))
    }

    func testStartOutsideGoesWaiting() {
        // 0.8.0: START works anywhere; away from every resort it waits for one.
        let h = Harness()
        XCTAssertNil(h.start(east: 2500))
        XCTAssertEqual(h.m.state, .waiting)
        XCTAssertTrue(h.m.isActive)
        XCTAssertFalse(h.m.isTracking)
        XCTAssertEqual(h.m.gpsMode, .keepAlive, "GPS off between checks")
        XCTAssertEqual(h.transitions.map(\.1), [.waiting])
        XCTAssertEqual(h.transitions.first?.2.kind, .waiting)
        XCTAssertTrue(h.events.isEmpty, "Waiting goes by live ping only")
        XCTAssertTrue(h.records.isEmpty)
        XCTAssertEqual(h.pings.count, 1, "a ping on entering Waiting")
        XCTAssertEqual(h.pings.first?.state, .waiting)
        XCTAssertNil(h.pings.first?.fix, "never a fix while waiting")
        XCTAssertNil(h.pings.first?.resortId, "no resort while waiting")
        XCTAssertNil(h.m.s.sessionResort)
        XCTAssertEqual(h.m.s.dayOverAt, ms(2026, 12, 8, 17, 30), "waits until the last resort's day is over")
        XCTAssertEqual(h.m.s.nextWindowAt, h.now + 300_000, "first check after waiting_check_s")
    }

    func testStartWithPoorFixJustOutsideStillStarts() {
        let h = Harness()
        // 200 m past the buffer, but the fix is only good to 300 m: could be inside, so START works.
        XCTAssertNil(h.start(east: 1700, acc: 300))
        XCTAssertEqual(h.m.state, .riding)
        XCTAssertTrue(h.m.s.fromWaiting, "0.8.5: as if arriving from waiting, since it may be a drive-by")
        XCTAssertTrue(h.records.isEmpty, "that fix is outside, so it is not recorded")
        XCTAssertTrue(h.pings.isEmpty, "no inside fix yet, so the riding ping waits")
        XCTAssertTrue(h.m.s.pingPending)
        h.clear()
        h.advance(1)
        h.feedHere()
        XCTAssertEqual(h.records.count, 1)
        XCTAssertEqual(h.pings.count, 1, "the owed ping goes out with the first inside fix")
        XCTAssertNotNil(h.pings.first?.fix)
    }

    func testStartWithPoorFixFarOutsideWaits() {
        let h = Harness()
        XCTAssertNil(h.start(east: 3000, acc: 300), "outside even counting its error")
        XCTAssertEqual(h.m.state, .waiting)
    }

    func testStartRefusedWithoutConfig() {
        let h = Harness(config: nil)
        XCTAssertEqual(h.start(), .noConfig)
    }

    func testStartRefusedWhenTheServerHasNoResorts() {
        let h = Harness(config: TestResort.config(resorts: []))
        XCTAssertEqual(h.start(), .noResorts, "nothing to wait for")
        XCTAssertTrue(h.out.isEmpty)
    }

    func testNoTripToSetUpFirst() {
        // 0.5.0: trips build themselves; any day at any resort with a map works.
        let someday = Harness(now: ms(2027, 2, 3, 9, 0))
        XCTAssertNil(someday.start())
        XCTAssertEqual(someday.m.s.sessionResort?.resort.id, TestResort.resortID)
    }

    func testStartPicksTheResortTheRiderIsIn() {
        let h = Harness(config: TestResort.config(resorts: [TestResort.trackerResort(), TestResort.farResort]))
        XCTAssertNil(h.start(north: 20_000))
        XCTAssertEqual(h.m.s.sessionResort?.resort.name, "Far Peak")
        XCTAssertEqual(h.m.s.dayOverAt, ms(2026, 12, 8, 16, 30), "Far Peak's lifts close at 15:00")
        // Its boundary rules the session: Test Peak's ground is outside now.
        XCTAssertNotNil(h.m.boundary)
        XCTAssertFalse(h.m.boundary!.contains(h.fix(north: 0)))
    }

    func testStartBetweenResortsWaitsForEither() {
        let h = Harness(config: TestResort.config(resorts: [TestResort.trackerResort(), TestResort.farResort]))
        XCTAssertNil(h.start(north: 15_000))
        XCTAssertEqual(h.m.state, .waiting)
        XCTAssertNil(h.m.s.sessionResort)
        XCTAssertEqual(h.m.s.dayOverAt, ms(2026, 12, 8, 17, 30), "Test Peak closes last (Far Peak's day ends 16:30)")
    }

    func testOverlappingResortsPickTheNearestBoundary() {
        // Next door: a resort whose square starts 1.2 km east of Test Peak's edge, so the gap is
        // inside both buffers. Inside the neighbour's own boundary wins.
        let next = TestResort.trackerResort(TestResort.resort(id: TestResort.farID, name: "Next Door"),
                                            boundary: TestResort.square(north: 0, east: 3_200, half: 1000))
        let h = Harness(config: TestResort.config(resorts: [TestResort.trackerResort(), next]))
        XCTAssertNil(h.start(east: 2_300))
        XCTAssertEqual(h.m.s.sessionResort?.resort.name, "Next Door")
        let g = Harness(config: TestResort.config(resorts: [TestResort.trackerResort(), next]))
        XCTAssertNil(g.start(east: 1_150))
        XCTAssertEqual(g.m.s.sessionResort?.resort.name, "Test Peak", "150 m past Test Peak, 1 km from Next Door")
    }

    func testResortIdOnEveryPingAndEvent() {
        let h = Harness()
        h.start()
        h.run(seconds: 50) { i in (Double(i) * 5, 0) }
        h.stop()
        XCTAssertFalse(h.pings.isEmpty)
        XCTAssertTrue(h.pings.allSatisfy { $0.resortId == TestResort.resortID })
        XCTAssertFalse(h.events.isEmpty)
        XCTAssertTrue(h.events.allSatisfy { $0.resortId == TestResort.resortID })
        let jump = h.m.jumpEvent(takeoff: h.now, airtimeMs: 600)
        XCTAssertEqual(jump.resortId, TestResort.resortID)
        XCTAssertEqual(jump.type, "jump")
        XCTAssertEqual(jump.airtimeMs, 600)
    }

    func testSessionResortSurvivesARelaunchAndAConfigWithoutIt() throws {
        let h = Harness(config: TestResort.config(resorts: [TestResort.trackerResort(), TestResort.farResort]))
        h.start(north: 20_000)
        let saved = try JSONDecoder().decode(MachineState.self, from: JSONEncoder().encode(h.m.s))
        // Relaunch with a config that lists only Test Peak: the session keeps Far Peak.
        var m = TrackerMachine(state: saved, config: TestResort.config())
        m.restore(now: h.now)
        XCTAssertEqual(m.s.sessionResort?.resort.name, "Far Peak")
        XCTAssertTrue(m.boundary?.contains(h.fix(north: 20_000)) ?? false)
        XCTAssertEqual(m.s.dayOverAt, ms(2026, 12, 8, 16, 30))
    }

    func testFresherCopyOfTheSessionResortApplies() {
        let h = Harness()
        h.start()
        XCTAssertEqual(h.m.s.dayOverAt, ms(2026, 12, 8, 17, 30))
        h.m.setConfig(TestResort.config(resorts: [TestResort.trackerResort(TestResort.resort(liftsClose: "16:30"))]), now: h.now)
        XCTAssertEqual(h.m.s.dayOverAt, ms(2026, 12, 8, 18, 0), "lifts-close retuned on the server")
    }

    func testSessionFromAnOlderBuildFindsItsResort() throws {
        // A session saved before 0.5.0 has no resort: the one around its last fix is used.
        let h = Harness()
        h.start()
        h.run(seconds: 3) { _ in (0, 0) }
        var old = h.m.s
        old.sessionResort = nil
        let m = TrackerMachine(state: old, config: TestResort.config(resorts: [TestResort.farResort, TestResort.trackerResort()]))
        XCTAssertEqual(m.s.sessionResort?.resort.id, TestResort.resortID)
        XCTAssertNotNil(m.boundary)
    }

    func testOldConfigShapeStillReads() throws {
        // A config cached by an older build: trip plus boundary, no resorts.
        let tun = try JSONSerialization.jsonObject(with: JSONEncoder().encode(TestResort.tunables()))
        let trip = try JSONSerialization.jsonObject(with: JSONEncoder().encode(TestResort.trip()))
        let boundary = try JSONSerialization.jsonObject(with: JSONEncoder().encode(TestResort.boundary))
        let old: [String: Any] = ["rider_id": "r", "server_time": 1, "trip": trip, "boundary": boundary, "tunables": tun]
        let c = try JSONDecoder().decode(TrackerConfig.self, from: JSONSerialization.data(withJSONObject: old))
        XCTAssertEqual(c.resorts.map(\.resort.id), [TestResort.resortID])
        let back = try JSONDecoder().decode(TrackerConfig.self, from: JSONEncoder().encode(c))
        XCTAssertEqual(back, c)
    }

    func testStartRefusedAfterDayOver() {
        let h = Harness(now: ms(2026, 12, 8, 17, 31))
        XCTAssertEqual(h.start(), .dayOver(at: ms(2026, 12, 8, 17, 30)))
        let early = Harness(now: ms(2026, 12, 8, 17, 29))
        XCTAssertNil(early.start(), "START still works before lifts-close plus the delay")
    }

    func testStartRefusedOnLowBatteryUnlessCharging() {
        let h = Harness()
        h.battery(9)
        h.out = []
        XCTAssertEqual(h.start(), .batteryLow(pct: 9))
        XCTAssertTrue(h.out.isEmpty, "a refused START sends nothing (0.8.1: the stopped card shows, no ping)")
        XCTAssertEqual(h.m.state, .off)
        h.battery(10)
        XCTAssertEqual(h.start(), .batteryLow(pct: 10), "at or below the percent (0.3.2: phones report 5% steps)")
        h.battery(9, charging: true)
        XCTAssertNil(h.start())
    }

    func testStartRefusedWhenTheResortCannotBeRead() {
        let badZone = Harness(config: TestResort.config(resorts: [TestResort.trackerResort(TestResort.resort(timezone: "Mars/Olympus"))]))
        XCTAssertEqual(badZone.start(), .badConfig)
        let badClose = Harness(config: TestResort.config(resorts: [TestResort.trackerResort(TestResort.resort(liftsClose: "4pm"))]))
        XCTAssertEqual(badClose.start(), .badConfig)
        XCTAssertTrue(badClose.out.isEmpty)
    }

    func testStartWithoutFixWaits() {
        // 0.8.0: no fix after start_fix_timeout_s goes to Waiting; the checks find the rider, the
        // first one right away.
        let h = Harness()
        XCTAssertNil(h.startWithoutFix())
        XCTAssertEqual(h.m.state, .waiting)
        XCTAssertEqual(h.pings.map(\.state), [.waiting])
        XCTAssertEqual(h.m.s.window?.purpose, .check)
    }

    func testStartWhileTrackingRefused() {
        let h = Harness()
        XCTAssertNil(h.start())
        XCTAssertEqual(h.start(), .alreadyTracking)
    }

    // MARK: - Riding: recording and pings

    func testRidingRecordsEveryFixAtOneHz() {
        let h = Harness()
        h.start()
        h.clear()
        h.run(seconds: 30) { i in (Double(i) * 5, 0) }
        XCTAssertEqual(h.records.count, 30)
        XCTAssertEqual(h.m.state, .riding)
    }

    func testFixIntervalIsHonored() {
        let h = Harness(config: TestResort.config(tunables: TestResort.tunables(fixIntervalMs: 5000)))
        h.start()
        h.run(seconds: 20) { i in (Double(i) * 5, 0) }
        XCTAssertEqual(h.records.count, 5, "start fix plus one every 5 s")
        XCTAssertEqual(h.m.gpsMode, .high, "5 s is still continuous GPS")
    }

    func testLivePingEveryIntervalWhileRiding() {
        let h = Harness()
        h.start()
        h.run(seconds: 200) { i in (Double(i) * 3, 0) }
        XCTAssertEqual(h.pings.count, 5, "at 0, 45, 90, 135, 180 s")
        XCTAssertTrue(h.pings.allSatisfy { $0.state == .riding && $0.fix != nil })
        let times = h.pings.map(\.t)
        for (a, b) in zip(times, times.dropFirst()) { XCTAssertEqual(b - a, 45_000) }
    }

    func testRecordMaxAccuracyFilter() {
        let h = Harness()
        h.start()
        h.clear()
        h.advance(1); h.feedHere(north: 10, acc: 150)
        XCTAssertTrue(h.records.isEmpty, "a 150 m fix is not worth keeping")
        h.advance(1); h.feedHere(north: 20, acc: 90)
        XCTAssertEqual(h.records.count, 1)
    }

    func testStaleAndOutOfOrderFixesIgnored() {
        let h = Harness()
        h.start()
        h.clear()
        h.feed(h.fix(north: 50, ageS: 11 * 60))
        XCTAssertTrue(h.records.isEmpty, "an 11 minute old cached fix is ignored")
        h.advance(2); h.feedHere(north: 10)
        let first = h.records.count
        h.feed(h.fix(north: 12, ageS: 1))
        XCTAssertEqual(h.records.count, first, "a fix older than the last one is ignored")
    }

    // MARK: - Riding -> Paused

    func testStillForPauseAfterGoesPaused() {
        let h = Harness()
        h.start()
        let t0 = h.now
        // GPS jitter of a few meters while standing still.
        h.run(seconds: 119) { i in (Double(i % 3) * 2, Double(i % 2) * 2) }
        XCTAssertEqual(h.m.state, .riding)
        h.clear()
        h.advance(1); h.feedHere(north: 1)
        XCTAssertEqual(h.m.state, .paused)
        XCTAssertEqual(h.now - t0, 120_000)
        XCTAssertEqual(h.transitions.first?.2.kind, .still)
        XCTAssertEqual(h.transitions.first?.2.seconds, 120)
        XCTAssertEqual(h.events.map(\.state), [.paused])
        XCTAssertEqual(h.pings.first?.state, .paused)
        XCTAssertNotNil(h.pings.first?.fix, "a recent inside fix rides along on the paused ping")
        XCTAssertEqual(h.m.gpsMode, .keepAlive, "full-rate GPS is off while paused")
        XCTAssertEqual(h.m.s.nextWindowAt, h.now + 30_000)
    }

    func testPoorAccuracyJitterIsNotMovement() {
        let h = Harness()
        h.start()
        // Indoors: 40 m accuracy and 40 m wander. Threshold is anchor acc + fix acc = 45 m.
        h.run(seconds: 125, acc: 40) { i in (i % 2 == 0 ? 40 : -5, 0) }
        XCTAssertEqual(h.m.state, .paused)
    }

    func testWalkingKeepsRiding() {
        let h = Harness()
        h.start()
        h.run(seconds: 400) { i in (Double(i) * 1.2, 0) }  // slow walk, 1.2 m/s
        XCTAssertEqual(h.m.state, .riding)
    }

    func testMotionCueKeepsRiding() {
        let h = Harness()
        h.start()
        h.run(seconds: 100) { _ in (0, 0) }
        h.cue(.motion)
        h.run(seconds: 119) { _ in (0, 0) }
        XCTAssertEqual(h.m.state, .riding, "walking reported by the motion chip counts as movement")
        h.run(seconds: 1) { _ in (0, 0) }
        XCTAssertEqual(h.m.state, .paused)
    }

    func testNoFixesAtAllStillPauses() {
        let h = Harness()
        h.start()
        h.advance(119); h.tick()
        XCTAssertEqual(h.m.state, .riding)
        h.advance(1); h.tick()
        XCTAssertEqual(h.m.state, .paused)
    }

    func testSpeedEvidenceCountsAsMovementWhileRiding() {
        let h = Harness()
        h.start()
        h.advance(110); h.feedHere(north: 5, acc: 5, spd: 2.5, spdAcc: 0.4)
        h.advance(100); h.tick()
        XCTAssertEqual(h.m.state, .riding, "a reliable 2.5 m/s reading reset the stillness timer")
    }

    func testUnreliableSpeedIsIgnored() {
        let h = Harness()
        h.start()
        h.advance(110); h.feedHere(north: 5, acc: 5, spd: 2.5, spdAcc: 3)
        h.advance(10); h.tick()
        XCTAssertEqual(h.m.state, .paused)
    }

    // MARK: - Paused -> Riding

    func testPausedGPSCheckSeesMovementAndResumes() {
        let h = Harness()
        h.startAndPause()
        h.clear()
        h.advance(29); h.tick()
        XCTAssertEqual(h.m.gpsMode, .keepAlive)
        h.advance(1); h.tick()
        XCTAssertEqual(h.m.gpsMode, .high, "a short best-accuracy check")
        h.advance(2); h.feedHere(north: 100)
        XCTAssertEqual(h.m.state, .riding)
        XCTAssertEqual(h.transitions.last?.0, .paused)
        XCTAssertEqual(h.transitions.last?.2.kind, .moved)
        XCTAssertEqual(h.transitions.last?.2.meters ?? 0, 100, accuracy: 1)
        XCTAssertEqual(h.events.map(\.state), [.riding])
        XCTAssertEqual(h.records.count, 1)
        XCTAssertEqual(h.pings.last?.state, .riding)
        XCTAssertNotNil(h.pings.last?.fix)
        XCTAssertEqual(h.m.gpsMode, .high)
    }

    func testPausedChecksBackOffWhileStill() {
        let h = Harness()
        h.startAndPause()
        var intervals: [Int] = []
        var lastOpen: Int64?
        let start = h.now
        while h.now - start < 3600_000 {
            h.advance(1)
            h.tick()
            if h.m.gpsMode == .high {
                if let w = h.m.s.window, w.openedAt == h.now {
                    if let lo = lastOpen { intervals.append(Int((h.now - lo) / 1000)) }
                    lastOpen = h.now
                }
                h.feedHere(north: 3)  // still there
            }
        }
        XCTAssertEqual(h.m.state, .paused)
        XCTAssertEqual(Array(intervals.prefix(4)), [60, 120, 240, 300], "doubling from 30 s, capped at 300 s")
        XCTAssertTrue(intervals.dropFirst(4).allSatisfy { $0 == 300 })
    }

    func testPausedCheckTimeoutUsesBestFix() {
        let h = Harness()
        h.startAndPause()
        h.advance(30); h.tick()
        XCTAssertEqual(h.m.gpsMode, .high)
        h.advance(5); h.feedHere(north: 200, acc: 40)  // not good enough to end the check early
        XCTAssertEqual(h.m.state, .paused)
        h.advance(Double(TunableDefaults.gpsWindowS - 5)); h.tick()  // deadline: gps_window_s after it opened
        XCTAssertEqual(h.m.state, .riding, "the best fix of the check showed 200 m of movement")
    }

    func testPausedCheckWithNoFixBacksOff() {
        let h = Harness()
        h.startAndPause()
        h.advance(30); h.tick()
        h.advance(Double(TunableDefaults.gpsWindowS)); h.tick()
        XCTAssertEqual(h.m.state, .paused)
        XCTAssertNil(h.m.s.window)
        XCTAssertEqual(h.m.s.probeIntervalS, 60)
        XCTAssertEqual(h.m.gpsMode, .keepAlive)
    }

    func testPausedMotionCueStartsCheckSoon() {
        let h = Harness()
        h.startAndPause()
        h.advance(5); h.cue(.motion)
        XCTAssertNil(h.m.s.window, "motion checks are spaced at least 15 s apart")
        XCTAssertEqual(h.m.s.nextWindowAt, h.now + 10_000)
        h.advance(10); h.tick()
        XCTAssertEqual(h.m.gpsMode, .high)
        h.advance(1); h.feedHere(north: 60)
        XCTAssertEqual(h.m.state, .riding)
    }

    func testPausedChecksFollowServerTunables() {
        var t = TestResort.tunables()
        t.pausedCheckMinS = 10
        t.pausedCheckMaxS = 40
        let h = Harness(config: TestResort.config(tunables: t))
        h.startAndPause()
        XCTAssertEqual(h.m.s.nextWindowAt, h.now + 10_000)
        h.advance(2); h.cue(.motion)
        XCTAssertEqual(h.m.s.nextWindowAt, h.now + 3_000, "motion checks at most every half of paused_check_min_s")
        var gaps: [Int] = []
        var lastOpen = h.now
        for _ in 0..<300 {
            h.advance(1)
            h.tick()
            if let w = h.m.s.window, w.openedAt == h.now {
                gaps.append(Int((h.now - lastOpen) / 1000))
                lastOpen = h.now
                h.feedHere()
            }
        }
        XCTAssertEqual(Array(gaps.prefix(5)), [3, 20, 40, 40, 40])
    }

    func testPausedMotionCueKeepsBackoffWhenOnlyFidgeting() {
        let h = Harness()
        h.startAndPause()
        for _ in 0..<4 {  // let the checks back off
            while h.m.gpsMode != .high { h.advance(1); h.tick() }
            h.advance(1); h.feedHere()
        }
        XCTAssertGreaterThan(h.m.s.probeIntervalS ?? 0, 100)
        h.advance(20); h.cue(.motion)
        XCTAssertEqual(h.m.gpsMode, .high)
        h.advance(1); h.feedHere()
        XCTAssertEqual(h.m.s.probeIntervalS, 300, "0.9.19: the same spot, so the gap keeps doubling")
        // A move farther than the fix's own accuracy, though still inside the spot: looks again soon.
        h.advance(60); h.cue(.motion)
        XCTAssertEqual(h.m.gpsMode, .high)
        h.advance(1); h.feedHere(north: 20)
        XCTAssertEqual(h.m.state, .paused)
        XCTAssertEqual(h.m.s.probeIntervalS, 30)
    }

    // MARK: - 0.9.19 reliability

    private func roughNoise(_ k: Int) -> Double { [0, 60, -55, 30, -75, 40][k % 6] }

    func testRoughFixesThatDriftCountAsMoving() {
        let h = Harness()
        h.start()
        for i in 1...300 {
            h.advance(1); h.tick()
            if i % 6 == 0 { h.feedHere(north: -500 + Double(i) * 3 + roughNoise(i / 6), acc: 80) }
        }
        XCTAssertEqual(h.m.state, .riding)
    }

    func testRoughFixesAroundOneSpotStillPause() {
        let h = Harness()
        h.start()
        for i in 1...200 {
            h.advance(1); h.tick()
            if i % 6 == 0 { h.feedHere(north: roughNoise(i / 6), east: roughNoise(i / 6 + 2), acc: 80) }
        }
        XCTAssertEqual(h.m.state, .paused)
    }

    func testBarometerClimbCountsAsMovingWhileRiding() {
        let h = Harness()
        h.start()
        var p = 760.0
        for _ in 0..<400 {
            h.advance(1); p -= 0.1
            h.m.pressure(p, at: h.now, now: h.now); h.tick()
        }
        XCTAssertEqual(h.m.state, .riding, "a gondola: no fixes, but the barometer climbs")
        for _ in 0..<200 {
            h.advance(1)
            h.m.pressure(p, at: h.now, now: h.now); h.tick()
        }
        XCTAssertEqual(h.m.state, .paused, "steady at the top: paused")
    }

    func testBarometerChangeWhilePausedStartsACheck() {
        var tun = TestResort.tunables()
        tun.quickResumeS = 0
        let h = Harness(config: TestResort.config(tunables: tun))
        h.m.pressure(750, at: h.now, now: h.now)
        h.startAndPause()
        h.advance(10); h.m.pressure(750.1, at: h.now, now: h.now); h.collect()
        XCTAssertNil(h.m.s.window, "small changes are weather")
        h.advance(6)
        XCTAssertTrue(h.m.pressure(749.5, at: h.now, now: h.now))
        h.collect()
        XCTAssertEqual(h.m.s.window?.purpose, .probe)
        XCTAssertEqual(h.m.gpsMode, .high)
        XCTAssertEqual(h.m.state, .paused)
    }

    func testYoungPauseResumesOnTheBarometerOnce() {
        let h = Harness()
        h.m.pressure(750, at: h.now, now: h.now)
        h.startAndPause()
        h.advance(10)
        XCTAssertTrue(h.m.pressure(749.5, at: h.now, now: h.now))
        h.collect()
        XCTAssertEqual(h.m.state, .riding)
        XCTAssertTrue(h.m.s.quickResumed)
        // Only the lodge's stairs: paused again, and the next change only starts a check.
        for _ in 0..<200 {
            h.advance(1); h.tick()
            if h.m.state == .paused { break }
            h.m.pressure(749.5, at: h.now, now: h.now); h.feedHere()
        }
        XCTAssertEqual(h.m.state, .paused)
        h.advance(10)
        h.m.pressure(749.0, at: h.now, now: h.now); h.collect()
        XCTAssertEqual(h.m.state, .paused)
        XCTAssertEqual(h.m.s.window?.purpose, .probe)
    }

    func testSteadyMotionResumesAYoungPause() {
        let h = Harness()
        h.startAndPause()
        h.cue(.motion)
        XCTAssertEqual(h.m.state, .paused)
        h.advance(20); h.cue(.motion)
        XCTAssertEqual(h.m.state, .paused)
        h.advance(20); h.cue(.motion)
        XCTAssertEqual(h.m.state, .riding)
        XCTAssertTrue(h.m.s.quickResumed)
        for i in 1...20 {
            h.advance(1); h.tick(); h.feedHere(north: Double(i) * 10, spd: 10, spdAcc: 1)
        }
        XCTAssertFalse(h.m.s.quickResumed, "a fix that moves confirms it")
    }

    func testSteadyMotionInAnOldPauseOnlyChecks() {
        let h = Harness()
        h.startAndPause()
        h.advance(601)
        for _ in 0..<3 { h.advance(20); h.cue(.motion) }
        XCTAssertEqual(h.m.state, .paused)
    }

    func testWaitingAfterLeavingEndsWhenTheLiftsClose() {
        let h = Harness(now: ms(2026, 12, 8, 15, 40))
        h.start()
        for i in 1...400 {
            h.advance(1); h.tick()
            h.feedHere(east: 1600 + Double(i) * 10)
            if h.m.state == .stopped { break }
        }
        XCTAssertEqual(h.m.s.stopReason, .boundary)
        XCTAssertTrue(h.m.waitAfterLeaving(now: h.now))
        XCTAssertEqual(h.m.s.dayOverAt, ms(2026, 12, 8, 16, 0), "until Test Peak's lifts close, not every resort's day over")
        h.now = ms(2026, 12, 8, 16, 0)
        h.tick()
        XCTAssertEqual(h.m.state, .stopped)
        XCTAssertEqual(h.m.s.stopReason, .dayOver)
    }

    func testLeavingAfterTheLiftsClosedDoesNotWait() {
        let h = Harness(now: ms(2026, 12, 8, 16, 10))
        h.start()
        for i in 1...400 {
            h.advance(1); h.tick()
            h.feedHere(east: 1600 + Double(i) * 10)
            if h.m.state == .stopped { break }
        }
        XCTAssertEqual(h.m.s.stopReason, .boundary)
        XCTAssertFalse(h.m.waitAfterLeaving(now: h.now))
    }

    func testPausedRegionExitChecksImmediately() {
        let h = Harness()
        h.startAndPause()
        h.advance(2); h.cue(.regionExit)
        XCTAssertEqual(h.m.gpsMode, .high)
    }

    func testPausedSpeedEvidenceResumes() {
        let h = Harness()
        h.startAndPause()
        h.advance(30); h.tick()
        h.advance(1); h.feedHere(north: 4, acc: 5, spd: 3, spdAcc: 0.5)
        XCTAssertEqual(h.m.state, .riding, "a chairlift moving off: little distance yet, but clear speed")
    }

    func testTwoHourLunchStaysPausedAndCheap() {
        let h = Harness()
        h.startAndPause()
        h.clear()
        var highSeconds = 0
        for _ in 0..<(2 * 3600) {
            h.advance(1)
            h.tick()
            if h.m.gpsMode == .high {
                highSeconds += 1
                if highSeconds % 3 == 0 { h.feedHere(north: 2, acc: 8) }  // fix comes after ~3 s
            }
        }
        XCTAssertEqual(h.m.state, .paused, "stillness never stops tracking")
        let checks = h.out.filter { if case .log(let m) = $0 { return m.hasPrefix("GPS check") } else { return false } }.count
        XCTAssertEqual(h.pings.count, checks, "one paused ping after each check (0.3.0)")
        XCTAssertTrue(h.pings.allSatisfy { $0.state == .paused })
        let gaps = zip(h.pings.dropFirst(), h.pings).map { ($0.t - $1.t) / 1000 }
        XCTAssertLessThanOrEqual(gaps.max() ?? 0, Int64(TunableDefaults.pausedCheckMaxS + TunableDefaults.gpsWindowS),
                                 "the map never goes longer than a check gap without hearing from the phone")
        XCTAssertTrue(h.records.isEmpty)
        XCTAssertLessThan(Double(highSeconds) / 7200, 0.02, "GPS on less than 2% of a long lunch")
        // Then the rider walks out the door.
        h.cue(.motion)
        while h.m.gpsMode != .high { h.advance(1); h.tick() }
        h.advance(3); h.feedHere(north: 80)
        XCTAssertEqual(h.m.state, .riding)
    }

    // MARK: - Riding/Paused -> Stopped (boundary)

    /// Contract 0.9.3: in the buffer but off the ski area itself (the village), GPS runs slow.
    func testOffTheSkiAreaGpsRunsSlowAndComesBackOnIt() {
        let h = Harness()
        h.start()
        XCTAssertEqual(h.m.effectiveIntervalMs, 1000)
        for _ in 0..<3 { h.advance(1); h.feedHere(east: 1200) }
        XCTAssertTrue(h.m.s.offArea)
        XCTAssertEqual(h.m.effectiveIntervalMs, 30000)
        XCTAssertEqual(h.m.state, .riding)
        // A rough fix just past the edge doesn't count as leaving.
        h.advance(1); h.feedHere(east: 0)
        XCTAssertFalse(h.m.s.offArea)
        h.advance(1); h.feedHere(east: 1030, acc: 45)
        XCTAssertFalse(h.m.s.offArea)
        XCTAssertEqual(h.m.effectiveIntervalMs, 1000)
    }

    func testOutsideForOutsideStopGoesStopped() {
        let h = Harness()
        h.start()
        h.advance(1); h.feedHere(north: 0, east: 900)
        h.clear()
        // Drive away east at 10 m/s, outside from 1600 m on.
        var stoppedAfter: Int?
        for i in 1...400 {
            h.advance(1)
            h.tick()
            h.feedHere(east: 1600 + Double(i) * 10)
            if h.m.state == .stopped { stoppedAfter = i; break }
        }
        XCTAssertEqual(stoppedAfter, 301, "first good outside fix at 1 s, stop when 300 s have passed")
        XCTAssertEqual(h.m.s.stopReason, .boundary)
        XCTAssertTrue(h.records.isEmpty, "nothing from outside is recorded")
        XCTAssertEqual(h.notifies, [.boundary])
        XCTAssertEqual(h.events.last?.state, .stopped)
        XCTAssertEqual(h.events.last?.reason, .boundary)
        let last = h.pings.last
        XCTAssertEqual(last?.state, .stopped)
        XCTAssertEqual(last?.reason, .boundary)
        XCTAssertNil(last?.fix, "never a fix from outside, and the last inside one is too old")
        XCTAssertTrue(h.pings.allSatisfy { p in p.fix.map { TestResort.inside($0) } ?? true })
        XCTAssertEqual(h.m.gpsMode, .off)
    }

    func testWaitAfterLeavingWaitsForTheWayBackUp() {
        let h = Harness()
        h.start()
        h.advance(1); h.feedHere(north: 0, east: 900)
        XCTAssertFalse(h.m.waitAfterLeaving(now: h.now), "only right after a boundary stop")
        for i in 1...400 {
            h.advance(1)
            h.tick()
            h.feedHere(east: 1600 + Double(i) * 10)
            if h.m.state == .stopped { break }
        }
        XCTAssertEqual(h.m.s.stopReason, .boundary)
        h.clear()
        XCTAssertTrue(h.m.waitAfterLeaving(now: h.now))
        h.collect()
        XCTAssertEqual(h.m.state, .waiting)
        XCTAssertEqual(h.pings.last?.state, .waiting)
        XCTAssertTrue(h.events.isEmpty, "the stop already went out; waiting goes by ping only")
        XCTAssertFalse(h.m.waitAfterLeaving(now: h.now))
    }

    /// 2026-12-11 (Android, same rule here): the region exit leaving the resort was missed, so auto
    /// start's wait went on far away until the lifts closed. Each waiting check now looks: clear of
    /// every resort's region, the wait ends as that exit would.
    func testAutoStartsWaitEndsAtACheckClearOfEveryResortsRegion() {
        let h = Harness()
        h.start()
        for i in 1...400 {
            h.advance(1); h.tick()
            h.feedHere(east: 1600 + Double(i) * 10)
            if h.m.state == .stopped { break }
        }
        XCTAssertEqual(h.m.s.stopReason, .boundary)
        XCTAssertTrue(h.m.waitAfterLeaving(now: h.now))
        // Still inside the area the region draws (about 4.9 km from the middle): heading back up starts again.
        h.checkAt(east: 4000)
        h.advance(30); h.tick()
        XCTAssertEqual(h.m.state, .waiting)
        // Just outside it, but a rough fix that could be inside: still waiting.
        h.checkAt(east: 6000, acc: 1500)
        h.advance(30); h.tick()
        XCTAssertEqual(h.m.state, .waiting)
        // Well clear of it: the wait ends, quietly.
        h.clear()
        h.checkAt(east: 20_000)
        h.advance(30); h.tick()
        XCTAssertEqual(h.m.state, .stopped)
        XCTAssertEqual(h.m.s.stopReason, .user)
        XCTAssertTrue(h.notifies.isEmpty)
    }

    func testAutoStartWaitingNearAResortEndsOnceClearOfIt() {
        let h = Harness()
        XCTAssertNil(h.m.start(fix: h.fix(east: 4000), now: h.now, auto: true))
        h.collect()
        XCTAssertEqual(h.m.state, .waiting)
        let saved = try! JSONDecoder().decode(MachineState.self, from: JSONEncoder().encode(h.m.s))
        XCTAssertTrue(saved.endsOnLeaving, "kept across a restart")
        h.checkAt(east: 20_000)
        h.advance(30); h.tick()
        XCTAssertEqual(h.m.state, .stopped)
        XCTAssertEqual(h.m.s.stopReason, .user)
    }

    func testAWaitThatIsNotAutoStartsKeepsGoingFarAway() {
        let h = Harness()
        h.start()
        for i in 1...400 {
            h.advance(1); h.tick()
            h.feedHere(east: 1600 + Double(i) * 10)
            if h.m.state == .stopped { break }
        }
        XCTAssertNil(h.m.start(fix: h.fix(east: 4000), now: h.now))
        h.collect()
        h.checkAt(east: 20_000)
        h.advance(30); h.tick()
        XCTAssertEqual(h.m.state, .waiting)
    }

    func testOneBadFixDoesNothing() {
        let h = Harness()
        h.start()
        h.advance(1); h.feedHere(east: 5000, acc: 80)
        XCTAssertNil(h.m.s.outsideSince)
        XCTAssertEqual(h.m.state, .riding)
    }

    func testBadFixesNeverStartTheOutsideTimer() {
        let h = Harness()
        h.start()
        h.run(seconds: 400, acc: 80) { i in (0, 2000 + Double(i) * 10) }
        XCTAssertNotEqual(h.m.state, .stopped)
        XCTAssertTrue(h.notifies.isEmpty)
    }

    func testGoodInsideFixResetsTheOutsideTimer() {
        let h = Harness()
        h.start()
        h.run(seconds: 200) { i in (Double(i), 2000) }
        XCTAssertNotNil(h.m.s.outsideSince)
        h.advance(1); h.feedHere(north: 210, east: 0)
        XCTAssertNil(h.m.s.outsideSince)
        h.run(seconds: 299) { i in (Double(i), 2000) }
        XCTAssertEqual(h.m.state, .riding)
        h.run(seconds: 2) { i in (Double(i) + 400, 2000) }
        XCTAssertEqual(h.m.state, .stopped)
        XCTAssertEqual(h.m.s.stopReason, .boundary)
    }

    func testRecordsAreAlwaysInside() {
        let h = Harness()
        h.start()
        h.run(seconds: 600) { i in (0, Double(i) * 5 - 1500) }  // west edge to well past the east edge
        XCTAssertFalse(h.records.isEmpty)
        XCTAssertTrue(h.records.allSatisfy { TestResort.inside($0) })
    }

    func testPausedOutsideStops() {
        let h = Harness()
        h.start()
        h.advance(1); h.feedHere(east: 2000)  // walked out to the parking lot
        h.run(seconds: 400, onlyWhenGPSHigh: true) { _ in (0, 2000) }
        XCTAssertEqual(h.m.state, .stopped)
        XCTAssertEqual(h.m.s.stopReason, .boundary)
        XCTAssertEqual(h.notifies, [.boundary])
    }

    // MARK: - Day over

    func testDayOverStopsRiding() {
        let h = Harness(now: ms(2026, 12, 8, 16, 0))
        h.start()
        h.now = ms(2026, 12, 8, 17, 29, 59)
        h.tick()
        XCTAssertTrue(h.m.isTracking, "still tracking a second before")
        h.clear()
        h.now = ms(2026, 12, 8, 17, 30)
        h.tick()
        XCTAssertEqual(h.m.state, .stopped)
        XCTAssertEqual(h.m.s.stopReason, .dayOver)
        XCTAssertEqual(h.notifies, [.dayOver])
        XCTAssertEqual(h.events.first?.t, ms(2026, 12, 8, 17, 30))
        XCTAssertEqual(h.events.first?.reason, .dayOver)
        XCTAssertEqual(h.pings.first?.reason, .dayOver)
    }

    func testDayOverStopsPaused() {
        let h = Harness(now: ms(2026, 12, 8, 17, 0))
        h.startAndPause()
        h.now = ms(2026, 12, 8, 17, 30)
        h.tick()
        XCTAssertEqual(h.m.state, .stopped)
        XCTAssertEqual(h.m.s.stopReason, .dayOver)
    }

    func testDayOverUsesResortTimezoneNotPhone() {
        // A resort in Tokyo: lifts close 16:00 JST, day over 17:30 JST, whatever zone this machine is in.
        let tokyo = TestResort.trackerResort(TestResort.resort(timezone: "Asia/Tokyo"))
        let h = Harness(config: TestResort.config(resorts: [tokyo]), now: ms(2026, 12, 8, 10, 0, tz: "Asia/Tokyo"))
        XCTAssertNil(h.start())
        XCTAssertEqual(h.m.s.dayOverAt, ms(2026, 12, 8, 17, 30, tz: "Asia/Tokyo"))
    }

    func testDayOverAcrossDaylightSaving() {
        // America/Denver springs forward 2027-03-14. Lifts close 16:00 local on both days.
        let sat = Harness(now: ms(2027, 3, 13, 9, 0))
        sat.start()
        let sun = Harness(now: ms(2027, 3, 14, 9, 0))
        sun.start()
        XCTAssertEqual(sat.m.s.dayOverAt, ms(2027, 3, 14, 0, 30, tz: "UTC"), "17:30 MST")
        XCTAssertEqual(sun.m.s.dayOverAt, ms(2027, 3, 14, 23, 30, tz: "UTC"), "17:30 MDT")
    }

    // MARK: - STOP

    func testUserStopFromRiding() {
        let h = Harness()
        h.start()
        h.run(seconds: 10) { i in (Double(i) * 5, 0) }
        h.clear()
        h.stop()
        XCTAssertEqual(h.m.state, .stopped)
        XCTAssertEqual(h.m.s.stopReason, .user)
        XCTAssertTrue(h.notifies.isEmpty, "no notification when the rider tapped STOP")
        XCTAssertEqual(h.events.first?.reason, .user)
        XCTAssertEqual(h.pings.first?.state, .stopped)
        XCTAssertEqual(h.pings.first?.reason, .user)
        XCTAssertNotNil(h.pings.first?.fix, "recent and inside, so it rides along")
        XCTAssertEqual(h.m.gpsMode, .off)
    }

    func testUserStopFromPaused() {
        let h = Harness()
        h.startAndPause()
        h.clear()
        h.stop()
        XCTAssertEqual(h.m.state, .stopped)
        XCTAssertEqual(h.transitions.first?.0, .paused)
        XCTAssertEqual(h.events.first?.reason, .user)
    }

    func testStopWhenNotTrackingDoesNothing() {
        let h = Harness()
        h.stop()
        XCTAssertEqual(h.m.state, .off)
        XCTAssertTrue(h.out.isEmpty)
    }

    func testStoppedOnlyStartRestarts() {
        let h = Harness()
        h.start()
        h.stop()
        h.clear()
        h.advance(60)
        h.feedHere(north: 300)
        h.cue(.motion)
        h.tick()
        XCTAssertEqual(h.m.state, .stopped, "movement does not restart a stopped tracker")
        XCTAssertTrue(h.out.isEmpty)
        XCTAssertNil(h.start())
        XCTAssertEqual(h.m.state, .riding)
        XCTAssertEqual(h.transitions.last?.0, .stopped)
        XCTAssertNil(h.m.s.stopReason)
    }

    // MARK: - Battery

    func testLowBatteryStopsRiding() {
        let h = Harness()
        h.start()
        h.clear()
        h.battery(11)
        XCTAssertEqual(h.m.state, .riding)
        h.battery(10)
        XCTAssertEqual(h.m.state, .stopped, "at or below battery_stop_pct")
        XCTAssertEqual(h.m.s.stopReason, .lowBattery)
        XCTAssertEqual(h.notifies, [.lowBattery])
        XCTAssertEqual(h.pings.last?.batt, 10)
        XCTAssertEqual(h.m.s.note?.battery, 10, "the card says the level it stopped at")
    }

    func testLowBatteryStopsPaused() {
        let h = Harness()
        h.startAndPause()
        h.battery(9)
        XCTAssertEqual(h.m.state, .stopped)
        XCTAssertEqual(h.m.s.stopReason, .lowBattery)
        XCTAssertEqual(h.m.s.note?.battery, 9)
    }

    func testChargingNeverStopsOrSlows() {
        let h = Harness()
        h.start()
        h.battery(5, charging: true)
        XCTAssertEqual(h.m.state, .riding)
        XCTAssertFalse(h.m.s.lowPower)
    }

    func testUnknownBatteryNeverStops() {
        let h = Harness()
        h.start()
        h.battery(nil)
        XCTAssertEqual(h.m.state, .riding)
        h.advance(1); h.feedHere(north: 10)
        XCTAssertEqual(h.pings.first?.batt, 100)
    }

    func testLowBatterySlowsFixesAndTurnsGPSOffBetween() {
        let h = Harness()
        h.start()
        h.clear()
        h.battery(19)
        XCTAssertTrue(h.m.s.lowPower)
        XCTAssertEqual(h.out.filter { $0 == .lowPowerChanged(true) }.count, 1)
        XCTAssertEqual(h.events.first?.lowPower, true)
        XCTAssertEqual(h.events.first?.state, .riding)
        XCTAssertEqual(h.pings.first?.lowPower, true)
        XCTAssertEqual(h.m.gpsMode, .high, "first slow fix right away")
        h.clear()
        var highSeconds = 0
        for i in 1...600 {
            h.advance(1)
            h.tick()
            guard h.m.gpsMode == .high, let w = h.m.s.window else { continue }
            highSeconds += 1
            // The GPS needs about 3 s to settle after waking. Ride a 400 m circle at about 8 m/s.
            if h.now - w.openedAt >= 3000 {
                let a = Double(i) / 50
                h.feedHere(north: 400 * sin(a), east: 400 * cos(a))
            }
        }
        XCTAssertEqual(h.m.state, .riding)
        XCTAssertEqual(h.records.count, 21, accuracy: 1, "one fix about every 30 s")
        let gaps = zip(h.records.dropFirst(), h.records).map { ($0.t - $1.t) / 1000 }
        XCTAssertTrue(gaps.allSatisfy { (26...31).contains($0) }, "gaps \(gaps)")
        XCTAssertLessThan(highSeconds, 120, "GPS on about 4 s per fix instead of all the time")
        h.clear()
        h.battery(19, charging: true)
        XCTAssertFalse(h.m.s.lowPower)
        XCTAssertEqual(h.events.first?.lowPower, false)
        XCTAssertEqual(h.m.gpsMode, .high, "charging: back to full rate")
    }

    // MARK: - Pings

    func testPausedPingsOnlyAfterEachCheck() {
        let h = Harness()
        h.startAndPause()
        h.clear()
        h.advance(29); h.tick()
        XCTAssertTrue(h.pings.isEmpty, "no periodic riding-style pings while paused")
        h.advance(1); h.tick()  // check opens at 30 s
        XCTAssertTrue(h.pings.isEmpty)
        h.advance(2); h.feedHere(north: 3, acc: 6)  // check ends, no movement
        XCTAssertEqual(h.pings.count, 1)
        XCTAssertEqual(h.pings.first?.state, .paused)
        XCTAssertEqual(h.pings.first?.fix?.t, h.now, "the check's own fix rides along")
        h.run(seconds: 900, onlyWhenGPSHigh: true) { _ in (0, 0) }
        XCTAssertEqual(h.m.state, .paused)
        XCTAssertEqual(h.pings.count, 5, "checks at 30, 60, 120, 240 and 300 s gaps")
    }

    func testPausedPingAfterCheckWithoutFixKeepsOldFixOnlyWhileRecent() {
        let h = Harness()
        h.startAndPause()
        h.clear()
        h.advance(30); h.tick()
        h.advance(Double(TunableDefaults.gpsWindowS)); h.tick()  // no fix at all (indoors)
        XCTAssertEqual(h.pings.count, 1, "a ping even when the check found nothing")
        XCTAssertNotNil(h.pings.first?.fix, "last inside fix is younger than stale_after_s")
        h.clear()
        h.advance(200)
        h.tick()
        h.advance(Double(TunableDefaults.gpsWindowS)); h.tick()
        XCTAssertEqual(h.pings.count, 1)
        XCTAssertNil(h.pings.first?.fix, "too old to send")
    }

    func testStoppedPingOmitsOldFix() {
        let h = Harness()
        h.startAndPause()
        h.advance(200)
        h.clear()
        h.stop()
        XCTAssertEqual(h.pings.first?.state, .stopped)
        XCTAssertNil(h.pings.first?.fix, "last inside fix is older than stale_after_s")
        XCTAssertEqual(h.m.currentPing(now: h.now)?.state, .stopped)
    }

    func testStateEventsCarryReasonOnlyWhenStopped() {
        let h = Harness()
        h.startAndPause()
        h.advance(30); h.tick()
        h.advance(1); h.feedHere(north: 200)
        h.stop()
        let states = h.events.map(\.state)
        XCTAssertEqual(states, [.riding, .paused, .riding, .stopped])
        XCTAssertEqual(h.events.map(\.reason), [nil, nil, nil, .user])
        XCTAssertEqual(Set(h.events.map(\.id)).count, 4, "every event has its own id")
    }

    // MARK: - Relaunch, clock, config

    func testRestoreRidingKeepsRidingWithFreshTimer() {
        let h = Harness()
        h.start()
        h.run(seconds: 30) { i in (Double(i) * 5, 0) }
        let saved = h.m.s
        let later = h.now + 20 * 60_000  // the app was gone for 20 minutes
        let r = Harness(now: later, state: saved)
        r.m.restore(now: r.now)
        r.collect()
        XCTAssertEqual(r.m.state, .riding)
        XCTAssertEqual(r.m.s.lastMovementAt, later)
        XCTAssertEqual(r.m.gpsMode, .high)
        r.advance(1); r.feedHere(north: 400)
        XCTAssertEqual(r.pings.count, 1, "a fresh ping right away")
        XCTAssertEqual(r.records.count, 1)
    }

    func testRestorePausedChecksRightAway() {
        let h = Harness()
        h.startAndPause()
        let r = Harness(now: h.now + 600_000, state: h.m.s)
        r.m.restore(now: r.now)
        XCTAssertEqual(r.m.state, .paused)
        XCTAssertEqual(r.m.gpsMode, .high)
        r.advance(2); r.feedHere(north: 150)
        XCTAssertEqual(r.m.state, .riding)
    }

    func testRestoreAfterDayOverStops() {
        let h = Harness(now: ms(2026, 12, 8, 15, 0))
        h.start()
        let r = Harness(now: ms(2026, 12, 9, 8, 0), state: h.m.s)  // relaunched next morning
        r.m.restore(now: r.now)
        r.collect()
        XCTAssertEqual(r.m.state, .stopped)
        XCTAssertEqual(r.m.s.stopReason, .dayOver)
        XCTAssertEqual(r.events.first?.t, ms(2026, 12, 8, 17, 30), "the event is placed when the day ended")
        XCTAssertEqual(r.m.s.note?.t, ms(2026, 12, 8, 17, 30))
    }

    func testClockGoingBackwardsDoesNotStallOrPause() {
        let h = Harness()
        h.start()
        h.run(seconds: 60) { i in (Double(i) * 5, 0) }
        h.now -= 3600_000  // clock set back an hour
        h.clear()
        h.tick()
        XCTAssertEqual(h.m.state, .riding)
        h.run(seconds: 30) { i in (400 + Double(i) * 5, 0) }
        XCTAssertEqual(h.records.count, 30, "recording continues on the new clock")
        XCTAssertEqual(h.m.state, .riding)
        h.run(seconds: 120) { _ in (550, 0) }
        XCTAssertEqual(h.m.state, .paused, "the stillness rule still works on the new clock")
    }

    func testConfigUpdateMidSessionApplies() {
        let h = Harness()
        h.start()
        h.m.setConfig(TestResort.config(tunables: TestResort.tunables(pauseAfterStillS: 60)), now: h.now)
        h.run(seconds: 60) { _ in (0, 0) }
        XCTAssertEqual(h.m.state, .paused)
    }

    func testConfigWithoutTheSessionResortKeepsItsBoundary() {
        let h = Harness()
        h.start()
        h.m.setConfig(TestResort.config(resorts: []), now: h.now)
        XCTAssertNotNil(h.m.boundary)
        h.run(seconds: 5) { i in (Double(i) * 5, 0) }
        XCTAssertEqual(h.records.count, 6)
    }

    func testConfigRaisingStopThresholdStops() {
        let h = Harness()
        h.battery(15)
        h.start()
        XCTAssertTrue(h.m.s.lowPower)
        h.m.setConfig(TestResort.config(tunables: TestResort.tunables(batteryStopPct: 16)), now: h.now)
        h.collect()
        XCTAssertEqual(h.m.state, .stopped)
        XCTAssertEqual(h.m.s.stopReason, .lowBattery)
    }

    // MARK: - Hardware plan

    func testGPSModeByState() {
        let h = Harness()
        XCTAssertEqual(h.m.gpsMode, .off)
        h.startAndPause()
        XCTAssertEqual(h.m.gpsMode, .keepAlive)
        h.stop()
        XCTAssertEqual(h.m.gpsMode, .off)
    }

    func testNextWakeCoversEveryTimer() {
        let h = Harness()
        XCTAssertNil(h.m.nextWake(now: h.now))
        h.start()
        XCTAssertEqual(h.m.nextWake(now: h.now), h.now + 45_000, "next live ping")
        h.advance(46); h.tick()  // ping goes out at 46 s
        XCTAssertEqual(h.m.nextWake(now: h.now), h.now + 45_000, "next live ping at 91 s")
        h.advance(44); h.tick()
        XCTAssertEqual(h.m.nextWake(now: h.now), h.now + 1_000, "next live ping at 91 s")
        h.advance(1); h.tick()
        XCTAssertEqual(h.m.nextWake(now: h.now), h.now + 29_000, "pause due at 120 s")
        h.advance(29); h.tick()
        XCTAssertEqual(h.m.state, .paused)
        XCTAssertEqual(h.m.nextWake(now: h.now), h.now + 30_000, "first GPS check")
    }

    func testOwedPingNeverMakesTheTimerSpin() {
        let h = Harness()
        XCTAssertNil(h.start(east: 1700, acc: 300))  // started, but no inside fix to ping with yet
        XCTAssertTrue(h.m.s.pingPending)
        for _ in 0..<100 {
            h.advance(1)
            h.tick()
            XCTAssertGreaterThan(h.m.nextWake(now: h.now) ?? .max, h.now, "a wake-up always lies ahead")
        }
    }

    func testSamplingWindowEndsOnAGoodFixEvenOutside() {
        let h = Harness()
        h.start()
        h.battery(19)
        XCTAssertEqual(h.m.gpsMode, .high)
        h.advance(2); h.feedHere(east: 2000)  // good, but outside: nothing recorded, GPS can rest
        XCTAssertNil(h.m.s.window)
        XCTAssertEqual(h.m.gpsMode, .keepAlive)
        XCTAssertNotNil(h.m.s.outsideSince)
    }

    // MARK: - Review fixes (contract 0.3)

    func testBoundaryStopFiresOnTheTimerWithoutFixes() {
        let h = Harness()
        h.start()
        h.advance(1); h.feedHere(east: 2000)  // one good fix outside, then the GPS goes quiet
        let since = h.m.s.outsideSince!
        XCTAssertEqual(h.m.nextWake(now: h.now).map { $0 <= since + 300_000 }, true, "the deadline is a wake-up")
        h.now = since + 299_000; h.tick()
        XCTAssertTrue(h.m.isTracking)
        h.clear()
        h.now = since + 300_000; h.tick()
        XCTAssertEqual(h.m.state, .stopped)
        XCTAssertEqual(h.m.s.stopReason, .boundary)
        XCTAssertEqual(h.notifies, [.boundary])
        XCTAssertNil(h.pings.last?.fix, "never a fix from outside")
    }

    func testBoundaryTimerAlsoRunsWhilePaused() {
        let h = Harness()
        h.start()
        h.advance(1); h.feedHere(east: 2000)
        let since = h.m.s.outsideSince!
        while h.m.state == .riding { h.advance(1); h.tick() }  // still, no fixes: Paused
        XCTAssertEqual(h.m.state, .paused)
        h.now = since + 300_000; h.tick()
        XCTAssertEqual(h.m.s.stopReason, .boundary)
    }

    func testFaultGoesOutOnceOnAnEventAndOnEveryPingWhileItLasts() {
        let h = Harness()
        h.start()
        h.clear()
        h.m.setFault(.noPermission, now: h.now); h.collect()
        XCTAssertEqual(h.events.count, 1)
        XCTAssertEqual(h.events.first?.fault, .noPermission)
        XCTAssertEqual(h.events.first?.state, .riding, "same state")
        XCTAssertEqual(h.pings.last?.fault, .noPermission)
        h.m.setFault(.noPermission, now: h.now); h.collect()
        XCTAssertEqual(h.events.count, 1, "no repeat while it lasts")
        h.advance(46); h.tick()
        XCTAssertEqual(h.pings.last?.fault, .noPermission, "every ping keeps it, or the server would clear it")
        h.clear()
        h.m.setFault(nil, now: h.now); h.collect()
        XCTAssertTrue(h.events.isEmpty)
        XCTAssertEqual(h.pings.count, 1)
        XCTAssertNil(h.pings.first?.fault, "a ping without it clears it")
    }

    func testStopClearsTheFaultAndOffSendsNothing() {
        let h = Harness()
        h.m.setFault(.locationOff, now: h.now); h.collect()
        XCTAssertTrue(h.out.isEmpty, "a phone that is not tracking sends nothing")
        h.start()
        h.m.setFault(.approximateLocation, now: h.now); h.collect()
        h.clear()
        h.stop()
        XCTAssertNil(h.m.s.fault)
        XCTAssertNil(h.events.first?.fault)
        XCTAssertNil(h.pings.first?.fault)
    }

    func testSuspensionGapIsNoticed() {
        XCTAssertNil(WakePlanner.sleptFor(lastTick: nil, now: 1_000_000))
        XCTAssertNil(WakePlanner.sleptFor(lastTick: 0, now: 60_000), "a normal heartbeat")
        XCTAssertNil(WakePlanner.sleptFor(lastTick: 0, now: 120_000))
        XCTAssertEqual(WakePlanner.sleptFor(lastTick: 0, now: 600_000), 600_000)
    }

    // MARK: - Wake-up timer

    func testWakeIsNotStarvedByOneHertzCallbacks() {
        // Run 2 in the simulator: Paused, a GPS check due at 45.08 s, and a location callback every
        // second re-planning the timer. The check must still happen on time.
        var armed: Int64?
        var lastTick: Int64?
        var nextWake: Int64 = 45_080
        var fired: [Int64] = []
        // Callbacks land just before the due time each second, as they did in the simulator.
        for now in stride(from: Int64(35_000), through: 70_000, by: 1_000) {
            if let a = armed, a + 50 <= now {  // the run loop fires the timer (50 ms after its time)
                fired.append(a)
                lastTick = now
                armed = nil
                nextWake = now + 20_000  // the check ran; the next one is later
            }
            if let t = WakePlanner.plan(nextWake: nextWake, now: now, lastTick: lastTick, armed: armed) { armed = t }
        }
        XCTAssertEqual(fired.first, 45_080, "fires when due, not pushed back a second at a time")
        XCTAssertEqual(fired.count, 2)
    }

    func testWakePlannerRules() {
        XCTAssertEqual(WakePlanner.plan(nextWake: nil, now: 0, lastTick: nil, armed: nil), 60_000, "heartbeat")
        XCTAssertEqual(WakePlanner.plan(nextWake: 500_000, now: 0, lastTick: nil, armed: nil), 60_000)
        XCTAssertEqual(WakePlanner.plan(nextWake: 10_200, now: 10_100, lastTick: 10_000, armed: nil), 11_000,
                       "at most one tick a second")
        XCTAssertEqual(WakePlanner.plan(nextWake: 5_000, now: 0, lastTick: nil, armed: 30_000), 5_000,
                       "an earlier need moves the timer earlier")
        XCTAssertNil(WakePlanner.plan(nextWake: 30_000, now: 0, lastTick: nil, armed: 5_000),
                     "a later need never pushes an armed timer back")
        XCTAssertEqual(WakePlanner.plan(nextWake: 1_000, now: 5_000, lastTick: 2_000, armed: nil), 3_000,
                       "an overdue wake fires right away once a second has passed since the last tick")
    }

    func testMachineStateSurvivesDisk() throws {
        let h = Harness()
        h.startAndPause()
        let data = try JSONEncoder().encode(h.m.s)
        let back = try JSONDecoder().decode(MachineState.self, from: data)
        XCTAssertEqual(back, h.m.s)
    }

    func testStateFileFromAnotherBuildStillLoads() throws {
        // Missing fields (older build) and unknown ones (newer build) keep the session running.
        let json = #"{"state":"paused","sessionStart":1,"dayOverAt":99999999999999,"futureField":42}"#
        let s = try JSONDecoder().decode(MachineState.self, from: Data(json.utf8))
        XCTAssertEqual(s.state, .paused)
        XCTAssertFalse(s.pingPending)
        XCTAssertNil(s.anchor)
        let h = Harness(state: s)
        h.m.restore(now: h.now)
        XCTAssertEqual(h.m.state, .paused)
        XCTAssertEqual(h.m.gpsMode, .high, "checks right away")
    }
}

extension TestResort {
    static func inside(_ p: Point) -> Bool {
        Boundary(geoJSON: boundary, bufferM: bufferM)!.contains(lat: p.lat, lon: p.lon)
    }

    static func inside(_ f: Fix) -> Bool { inside(f.point) }
}

/// Auto start all day (contract 0.9.1): the hours rule and which resort a spot is near.
final class AutoStartRulesTests: XCTestCase {
    func testStartsFromSevenUntilTheLiftsClose() {
        let r = TestResort.resort()
        let t = TestResort.tunables()
        XCTAssertEqual(t.autoStartFrom, 420)
        XCTAssertFalse(AutoStartRules.inHours(r, now: ms(2026, 12, 7, 2, 0), tunables: t), "a night arrival waits for the morning")
        XCTAssertFalse(AutoStartRules.inHours(r, now: ms(2026, 12, 7, 6, 59), tunables: t))
        XCTAssertTrue(AutoStartRules.inHours(r, now: ms(2026, 12, 7, 7, 0), tunables: t))
        XCTAssertTrue(AutoStartRules.inHours(r, now: ms(2026, 12, 7, 15, 59), tunables: t))
        XCTAssertFalse(AutoStartRules.inHours(r, now: ms(2026, 12, 7, 16, 0), tunables: t), "lifts closed")
        var early = t
        early.autoStartFromMin = 360
        XCTAssertTrue(AutoStartRules.inHours(r, now: ms(2026, 12, 7, 6, 0), tunables: early))
        XCTAssertTrue(AutoStartRules.inHours(TestResort.resort(timezone: "Mars/Olympus"), now: ms(2026, 12, 7, 2, 0), tunables: t),
                      "an unreadable zone holds nothing back")
    }

    func testNearMeansInsideTheAutoStartRegion() {
        let cfg = TestResort.config()
        // 3 km north of the middle: inside (about 1.4 km + 500 m buffer + 3 km margin).
        let village = TestResort.coord(north: 3000, east: 0)
        XCTAssertEqual(AutoStartRules.near(cfg, lat: village.lat, lon: village.lon)?.resort.id, TestResort.resortID)
        let home = TestResort.coord(north: 10_000, east: 0)
        XCTAssertNil(AutoStartRules.near(cfg, lat: home.lat, lon: home.lon))
    }
}
