import SQLite3
import XCTest
#if SWIFT_PACKAGE
@testable import CorduroyCore
#else
@testable import Corduroy
#endif

final class CodecTests: XCTestCase {
    func testNDJSONLineShapeAndOmissions() {
        let f = Fix(t: 1_765_200_000_123, lat: 30.123456789, lon: -140.987654321, alt: 2475.34, p: 745.126,
                    spd: 5.4321, acc: 4.66, spdAcc: 0.3)
        XCTAssertEqual(NDJSON.line(f),
                       #"{"t":1765200000123,"lat":30.1234568,"lon":-140.9876543,"alt":2475.3,"p":745.13,"spd":5.43,"acc":4.7}"#)
        let bare = Fix(t: 5, lat: 30, lon: -140, alt: nil, p: nil, spd: -1, acc: nil)
        XCTAssertEqual(NDJSON.line(bare), #"{"t":5,"lat":30,"lon":-140}"#, "iOS's -1 speed is left out, not sent")
        let lines = String(decoding: NDJSON.encode([f, bare]), as: UTF8.self).split(separator: "\n")
        XCTAssertEqual(lines.count, 2)
        for l in lines {
            XCTAssertNoThrow(try JSONDecoder().decode(Point.self, from: Data(l.utf8)))
        }
    }

    func testCRC32KnownValue() {
        XCTAssertEqual(CRC32.checksum(Data("123456789".utf8)), 0xCBF4_3926)
    }

    func testGzipRoundTrip() throws {
        let fixes = (0..<3600).map { i in
            Fix(t: 1_765_200_000_000 + Int64(i) * 1000, lat: 30 + Double(i) * 1e-5, lon: -140, alt: 2500, p: 750, spd: 5, acc: 5)
        }
        let raw = NDJSON.encode(fixes)
        let gz = try XCTUnwrap(Gzip.compress(raw))
        XCTAssertEqual(Array(gz.prefix(3)), [0x1f, 0x8b, 0x08])
        XCTAssertLessThan(gz.count, raw.count / 4, "a day of fixes compresses well")
        XCTAssertEqual(Gzip.decompress(gz), raw)
        XCTAssertEqual(Gzip.decompress(try XCTUnwrap(Gzip.compress(Data()))), Data())
        var bad = gz
        bad[bad.count - 5] ^= 0xff
        XCTAssertNil(Gzip.decompress(bad), "CRC mismatch is caught")
    }

    #if os(macOS)
    func testGzipReadableBySystemGunzip() throws {
        let raw = Data("{\"t\":1,\"lat\":30,\"lon\":-140}\n".utf8)
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let file = dir.appendingPathComponent("b.ndjson.gz")
        try XCTUnwrap(Gzip.compress(raw)).write(to: file)
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/gunzip")
        p.arguments = ["-c", file.path]
        let pipe = Pipe()
        p.standardOutput = pipe
        try p.run()
        let out = pipe.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        XCTAssertEqual(p.terminationStatus, 0)
        XCTAssertEqual(out, raw)
    }
    #endif

    func testTrackerConfigDecodesContractExample() throws {
        // Contract 0.5.1: every resort with a map, and the trip the rider is on today (for show).
        let json = """
        {"rider_id":"44444444-4444-4444-8444-444444444444","server_time":1765213200000,
         "resorts":[{"resort":{"id":"33333333-3333-4333-8333-333333333333","name":"Test Peak","timezone":"America/Denver",
             "lifts_close":"16:00","buffer_m":500,"package_version":"v1"},
           "boundary":{"type":"Polygon","coordinates":[[[-140.01,29.99],[-139.99,29.99],[-139.99,30.01],[-140.01,30.01],[-140.01,29.99]]]}}],
         "trip":{"id":"11111111-1111-4111-8111-111111111111","group_id":"22222222-2222-4222-8222-222222222222",
           "resort":{"id":"33333333-3333-4333-8333-333333333333","name":"Test Peak","timezone":"America/Denver",
             "lifts_close":"16:00","buffer_m":500,"package_version":"v1"},
           "start_date":"2026-12-07","end_date":"2026-12-08","days":["2026-12-07","2026-12-08"],"status":"current"},
         "tunables":{"fix_interval_ms":1000,"pause_after_still_s":120,"outside_stop_s":300,"outside_min_accuracy_m":50,
           "day_over_after_min":90,"live_interval_s":45,"stale_after_s":180,"battery_low_pct":20,
           "battery_low_fix_interval_ms":30000,"battery_stop_pct":10,"jump_min_airtime_ms":250,
           "batch_max_points":3600,"max_chunk_bytes":8388608,"some_future_field":true}}
        """
        let c = try JSONDecoder().decode(TrackerConfig.self, from: Data(json.utf8))
        XCTAssertEqual(c.resorts.first?.resort.liftsClose, "16:00")
        XCTAssertEqual(c.resorts.first?.boundary.polygons.first?.first?.count, 5)
        XCTAssertEqual(c.trip?.days, ["2026-12-07", "2026-12-08"])
        XCTAssertEqual(c.tunables.liveIntervalS, 45)
        XCTAssertNil(c.tunables.moveRadiusM)
        XCTAssertEqual(c.tunables.moveRadius, TunableDefaults.moveRadiusM)
        XCTAssertNil(c.tunables.driveByDwellS)
        XCTAssertEqual(c.tunables.driveByDwell, 900, "0.8.5's drive_by_dwell_s defaults when left out")
        let noTrip = #"{"rider_id":"x","server_time":1,"resorts":[],"tunables":\#(String(json.split(separator: "\"tunables\":")[1].dropLast()))}"#
        let c2 = try JSONDecoder().decode(TrackerConfig.self, from: Data(noTrip.utf8))
        XCTAssertNil(c2.trip, "nobody rode today yet: no trip, START still works")
        XCTAssertEqual(c2.resorts, [])
    }

    func testProposedTunablesAreReadWhenPresent() throws {
        var t = TestResort.tunables()
        t.moveRadiusM = 45
        t.pausedCheckMaxS = 120
        t.driveByDwellS = 600
        let back = try JSONDecoder().decode(Tunables.self, from: try JSONEncoder().encode(t))
        XCTAssertEqual(back.moveRadius, 45)
        XCTAssertEqual(back.pausedCheckMax, 120)
        XCTAssertEqual(back.driveByDwell, 600)
        let raw = String(decoding: try JSONEncoder().encode(t), as: UTF8.self)
        XCTAssertTrue(raw.contains("\"move_radius_m\""))
        XCTAssertTrue(raw.contains("\"drive_by_dwell_s\":600"))
    }

    func testLivePingEncoding() throws {
        let riding = LivePing(t: 10, batt: 76, state: .riding, reason: nil, lowPower: false,
                              fix: Point(t: 9, lat: 30, lon: -140, alt: nil, p: nil, spd: 2, acc: 5))
        let s = String(decoding: try APIClient.encoder().encode(riding), as: UTF8.self)
        XCTAssertTrue(s.contains("\"state\":\"riding\""))
        XCTAssertTrue(s.contains("\"low_power\":false"))
        XCTAssertFalse(s.contains("reason"))
        XCTAssertFalse(s.contains("\"alt\""), "missing values are left out, never null")
        let stopped = LivePing(t: 10, batt: 9, state: .stopped, reason: .lowBattery, lowPower: true,
                               resortId: TestResort.resortID, fix: nil)
        let s2 = String(decoding: try APIClient.encoder().encode(stopped), as: UTF8.self)
        XCTAssertTrue(s2.contains("\"reason\":\"low_battery\""))
        XCTAssertTrue(s2.contains("\"resort_id\":\"\(TestResort.resortID)\""))
        XCTAssertFalse(s2.contains("fix"))
    }

    func testPingCarriesARecentBarometerReading() throws {
        let now: Int64 = 1_765_200_000_000
        let paused = LivePing(t: now, batt: 70, state: .paused)
        let reading = PressureReading(t: now - 30_000, p: 712.35)
        let s = String(decoding: try APIClient.encoder().encode(paused.withPressure(reading, recentS: 420, now: now)), as: UTF8.self)
        XCTAssertTrue(s.contains("\"pressure\":{"), "indoors with no fix, the reading still goes")
        XCTAssertTrue(s.contains("\"p\":712.35"))
        XCTAssertNil(paused.withPressure(PressureReading(t: now - 421_000, p: 712), recentS: 420, now: now).pressure, "too old")
        XCTAssertNil(paused.withPressure(PressureReading(t: now, p: 0), recentS: 420, now: now).pressure, "not a reading")
        XCTAssertNil(paused.withPressure(nil, recentS: 420, now: now).pressure, "no barometer")
        let waiting = LivePing(t: now, batt: 70, state: .waiting)
        XCTAssertNil(waiting.withPressure(reading, recentS: 420, now: now).pressure, "only while riding or paused")
        XCTAssertFalse(String(decoding: try APIClient.encoder().encode(waiting), as: UTF8.self).contains("pressure"))
        var t = TestResort.tunables()
        XCTAssertEqual(t.heightRecent, 420)
        t.heightRecentS = 600
        XCTAssertEqual(try JSONDecoder().decode(Tunables.self, from: try JSONEncoder().encode(t)).heightRecent, 600)
    }

    func testEventEncoding() throws {
        let e = EventIn(id: "00000000-0000-4000-8000-000000000001", t: 5, type: "state", airtimeMs: nil,
                        state: .stopped, reason: .dayOver, lowPower: false)
        let s = String(decoding: try APIClient.encoder().encode(APIClient.EventsBody(events: [e])), as: UTF8.self)
        XCTAssertTrue(s.hasPrefix("{\"events\":["))
        XCTAssertTrue(s.contains("\"reason\":\"day_over\""))
        XCTAssertFalse(s.contains("airtime_ms"))
    }

    func testServerAddressNormalizing() {
        XCTAssertEqual(ServerAddress.normalize("ski.aaro.cc")?.absoluteString, "https://ski.aaro.cc")
        XCTAssertEqual(ServerAddress.normalize(" https://ski.aaro.cc/ ")?.absoluteString, "https://ski.aaro.cc")
        XCTAssertEqual(ServerAddress.normalize("http://127.0.0.1:8787")?.absoluteString, "http://127.0.0.1:8787")
        XCTAssertNil(ServerAddress.normalize(""))
        XCTAssertNil(ServerAddress.normalize("ski aaro"))
    }

    func testMapLinkCarriesTheTokenInTheFragment() {
        XCTAssertEqual(ServerAddress.mapLink(server: "ski.aaro.cc/", token: "abc-DEF_12")?.absoluteString,
                       "https://ski.aaro.cc/#token=abc-DEF_12")
        // The web map reads it with URLSearchParams: "+" and "/" must survive as themselves.
        XCTAssertEqual(ServerAddress.mapLink(server: "https://ski.aaro.cc", token: "a+b/c=")?.absoluteString,
                       "https://ski.aaro.cc/#token=a%2Bb%2Fc%3D")
        XCTAssertEqual(ServerAddress.mapLink(server: "http://127.0.0.1:8787", token: nil)?.absoluteString,
                       "http://127.0.0.1:8787")
        XCTAssertNil(ServerAddress.mapLink(server: "", token: "abc"))
    }

    func testAPIPaths() {
        let api = APIClient(base: URL(string: "https://ski.aaro.cc")!, token: "tok")
        XCTAssertEqual(api.url("api/group/riders", query: [URLQueryItem(name: "code", value: "a b")]).absoluteString,
                       "https://ski.aaro.cc/api/group/riders?code=a%20b")
        let r = api.batchRequest(id: "b1")
        XCTAssertEqual(r.url?.absoluteString, "https://ski.aaro.cc/api/points/batch")
        XCTAssertEqual(r.value(forHTTPHeaderField: "Content-Encoding"), "gzip")
        XCTAssertEqual(r.value(forHTTPHeaderField: "X-Batch-Id"), "b1")
        XCTAssertEqual(r.value(forHTTPHeaderField: "Authorization"), "Bearer tok")
        XCTAssertTrue(r.allowsCellularAccess, "0.5.2: the track uploads over any network")
        let sub = APIClient(base: URL(string: "https://example.test/corduroy")!, token: nil)
        XCTAssertEqual(sub.url("api/live").absoluteString, "https://example.test/corduroy/api/live")
    }
}

final class StoreTests: XCTestCase {
    var dir: URL!
    var store: TrackStore!

    override func setUpWithError() throws {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("corduroy-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        store = try TrackStore(path: dir.appendingPathComponent("t.sqlite").path)
    }

    override func tearDownWithError() throws {
        store = nil
        try? FileManager.default.removeItem(at: dir)
    }

    func testPointsGoOnlyAfterConfirm() throws {
        for i in 0..<10 {
            try store.insert(Fix(t: Int64(i), lat: 30, lon: -140, alt: i % 2 == 0 ? 2500 : nil, p: nil, spd: 1, acc: 5))
        }
        XCTAssertEqual(store.unbatchedCount(), 10)
        let b1 = try XCTUnwrap(try store.makeBatch(id: "b1", maxPoints: 4, now: 100))
        XCTAssertEqual(b1.count, 4)
        XCTAssertEqual(b1.firstT, 0)
        XCTAssertEqual(b1.lastT, 3)
        XCTAssertEqual(store.unbatchedCount(), 6)
        XCTAssertEqual(store.pendingPointCount(), 10)
        let pts = try store.points(inBatch: "b1")
        XCTAssertEqual(pts.map(\.t), [0, 1, 2, 3])
        XCTAssertEqual(pts[0].alt, 2500)
        XCTAssertNil(pts[1].alt)
        try store.confirmBatch("b1")
        XCTAssertEqual(store.pendingPointCount(), 6)
        _ = try store.makeBatch(id: "b2", maxPoints: 100, now: 101)
        XCTAssertEqual(store.unbatchedCount(), 0)
        XCTAssertNil(try store.makeBatch(id: "b3", maxPoints: 100, now: 102))
        try store.releaseBatch("b2")
        XCTAssertEqual(store.unbatchedCount(), 6, "a released batch gives its points back")
        XCTAssertTrue(store.openBatches().isEmpty)
    }

    func testBatchesSurviveReopen() throws {
        try store.insert(Fix(t: 1, lat: 30, lon: -140))
        _ = try store.makeBatch(id: "keep", maxPoints: 10, now: 5)
        store.setBatchBackground("keep", true)
        store.noteBatchFailure("keep", "HTTP 500")
        store = nil
        store = try TrackStore(path: dir.appendingPathComponent("t.sqlite").path)
        let open = store.openBatches()
        XCTAssertEqual(open.map(\.id), ["keep"])
        XCTAssertEqual(open.first?.background, true)
        XCTAssertEqual(open.first?.attempts, 1)
        XCTAssertEqual(open.first?.lastError, "HTTP 500")
        store.clearAllBackgroundFlags()
        XCTAssertEqual(store.openBatches().first?.background, false)
    }

    func testQuarantinedBatchSurvivesReopenUntilCleared() throws {
        try store.insert(Fix(t: 1, lat: 30, lon: -140))
        _ = try store.makeBatch(id: "bad", maxPoints: 10, now: 5)
        try store.insert(Fix(t: 2, lat: 30, lon: -140))
        _ = try store.makeBatch(id: "good", maxPoints: 10, now: 6)
        store.setBatchQuarantined("bad", true)
        XCTAssertEqual(store.openBatches().first { !$0.quarantined }?.id, "good", "later batches still go")
        store = nil
        store = try TrackStore(path: dir.appendingPathComponent("t.sqlite").path)
        XCTAssertEqual(store.openBatches().filter(\.quarantined).map(\.id), ["bad"])
        store.clearQuarantine()
        XCTAssertTrue(store.openBatches().allSatisfy { !$0.quarantined })
        XCTAssertEqual(store.pendingPointCount(), 2, "quarantine never deletes points")
    }

    func testOldDatabaseGainsTheQuarantineColumn() throws {
        let path = dir.appendingPathComponent("old.sqlite").path
        var db: OpaquePointer?
        XCTAssertEqual(sqlite3_open(path, &db), SQLITE_OK)
        sqlite3_exec(db, """
            CREATE TABLE batches(id TEXT PRIMARY KEY, created INTEGER NOT NULL, count INTEGER NOT NULL,
              first_t INTEGER, last_t INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
              background INTEGER NOT NULL DEFAULT 0, last_error TEXT);
            INSERT INTO batches(id, created, count) VALUES('first-release', 1, 0);
            """, nil, nil, nil)
        sqlite3_close(db)
        let upgraded = try TrackStore(path: path)
        XCTAssertEqual(upgraded.openBatches().map(\.id), ["first-release"])
        XCTAssertEqual(upgraded.openBatches().first?.quarantined, false)
    }

    func testEventsQueue() throws {
        let e1 = EventIn(id: "e1", t: 2, type: "state", airtimeMs: nil, state: .riding, reason: nil, lowPower: false)
        let e2 = EventIn(id: "e2", t: 1, type: "state", airtimeMs: nil, state: .stopped, reason: .user, lowPower: false)
        try store.addEvent(e1)
        try store.addEvent(e2)
        try store.addEvent(e1)
        XCTAssertEqual(store.eventCount(), 2, "same id is stored once")
        XCTAssertEqual(store.pendingEvents(limit: 10).map(\.id), ["e2", "e1"])
        try store.deleteEvents(["e2"])
        XCTAssertEqual(store.pendingEvents(limit: 10), [e1])
    }
}

final class DebugLogTests: XCTestCase {
    func testRollsOverAndKeepsRecent() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("log-\(UUID().uuidString).txt")
        defer { try? FileManager.default.removeItem(at: url) }
        let log = DebugLog(url: url, maxBytes: 20_000)
        log.mirrorToConsole = false
        for i in 0..<2000 { log.add("test", "line \(i) with some padding to make it longer") }
        log.flush()
        let size = (try FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.intValue ?? 0
        XCTAssertLessThanOrEqual(size, 20_000)
        XCTAssertTrue(log.fullText().contains("line 1999 "))
        XCTAssertFalse(log.fullText().contains("line 0 "))
        XCTAssertEqual(log.recentLines(1).first?.hasSuffix("line 1999 with some padding to make it longer"), true)
    }
}
