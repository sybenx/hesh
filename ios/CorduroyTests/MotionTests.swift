import Compression
import XCTest
#if SWIFT_PACKAGE
@testable import CorduroyCore
#else
@testable import Corduroy
#endif

/// Contract 0.9.15: the raw motion file, its chunking and the upload rules (same as Android).
final class MotionTests: XCTestCase {
    private let t0: Int64 = 1_765_123_456_789

    private func chunk() -> MotionChunk {
        var h = MotionFormat.header(id: "id-1", recording: "rec-1", seq: 2, t0: t0, resortId: "resort-1")
        h["platform"] = "ios"
        h["accel"] = MotionSensorInfo(hz: 50, scale: MotionFormat.accelScale, unit: "m/s2").json
        return MotionChunk(id: "id-1", t0: t0, header: h)
    }

    /// Undoes gzip members using only what RFC 1952 says: a 10-byte header, raw deflate, CRC-32, size.
    private func gunzip(_ members: [Data]) throws -> Data {
        var out = Data()
        for m in members {
            let bytes = [UInt8](m)
            XCTAssertEqual(Array(bytes[0..<3]), [0x1f, 0x8b, 8])
            let body = Data(bytes[10..<(bytes.count - 8)])
            let cap = 4 << 20
            var dst = Data(count: cap)
            let n = dst.withUnsafeMutableBytes { d in
                body.withUnsafeBytes { s in
                    compression_decode_buffer(d.bindMemory(to: UInt8.self).baseAddress!, cap,
                                              s.bindMemory(to: UInt8.self).baseAddress!, body.count, nil, COMPRESSION_ZLIB)
                }
            }
            let raw = dst.prefix(n)
            func u32(_ at: Int) -> UInt32 { (0..<4).reduce(UInt32(0)) { $0 | UInt32(bytes[at + $1]) << (8 * UInt32($1)) } }
            XCTAssertEqual(u32(bytes.count - 8), MotionFormat.crc32(raw))
            XCTAssertEqual(Int(u32(bytes.count - 4)), raw.count)
            out.append(raw)
        }
        return out
    }

    private struct Rec: Equatable { var kind: UInt8; var dt: Int32; var a: Double; var b: Double; var c: Double }

    private func read(_ raw: Data) throws -> (header: [String: Any], records: [Rec]) {
        let bytes = [UInt8](raw)
        XCTAssertEqual(String(bytes: bytes[0..<8], encoding: .ascii), "HESHMOT1")
        func u32(_ at: Int) -> UInt32 { (0..<4).reduce(UInt32(0)) { $0 | UInt32(bytes[at + $1]) << (8 * UInt32($1)) } }
        func i16(_ at: Int) -> Int16 { Int16(bitPattern: UInt16(bytes[at]) | UInt16(bytes[at + 1]) << 8) }
        let n = Int(u32(8))
        let header = try JSONSerialization.jsonObject(with: Data(bytes[12..<(12 + n)])) as! [String: Any]
        let sizes = header["records"] as! [String: Int]
        var recs: [Rec] = []
        var i = 12 + n
        while i < bytes.count {
            let kind = bytes[i]
            let dt = Int32(bitPattern: u32(i + 1))
            switch kind {
            case 1, 2:
                let s = kind == 1 ? MotionFormat.accelScale : MotionFormat.gyroScale
                recs.append(Rec(kind: kind, dt: dt, a: Double(i16(i + 5)) * s, b: Double(i16(i + 7)) * s, c: Double(i16(i + 9)) * s))
            default:
                recs.append(Rec(kind: kind, dt: dt, a: Double(Float(bitPattern: u32(i + 5))), b: 0, c: 0))
            }
            i += sizes[String(kind)]!
        }
        return (header, recs)
    }

    func testCrcMatchesTheStandardCheckValue() {
        XCTAssertEqual(MotionFormat.crc32(Data("123456789".utf8)), 0xCBF4_3926)
    }

    func testAFileIsMagicHeaderAndRecordsInGzipMembersBackToBack() throws {
        var c = chunk()
        c.accel(t0 * 10 + 5, 0.12, -9.81, 0.5)
        c.gyro(t0 * 10 + 7, 1.5, -0.25, 0)
        let first = try XCTUnwrap(c.drain())
        XCTAssertEqual(c.pending, 0)
        c.accel(t0 * 10 - 1234, 0, 0, 9.81)  // read just before the file opened
        c.baro(t0 * 10 + 200_000, hPa: 812.25)
        let second = try XCTUnwrap(c.drain())
        XCTAssertNil(c.drain())

        let (h, recs) = try read(gunzip([first, second]))
        XCTAssertEqual(h["format"] as? String, "hesh-motion")
        XCTAssertEqual(h["version"] as? Int, 1)
        XCTAssertEqual((h["t0"] as? NSNumber)?.int64Value, t0)
        XCTAssertEqual(h["seq"] as? Int, 2)
        XCTAssertEqual(h["resort_id"] as? String, "resort-1")
        XCTAssertEqual(recs.map(\.kind), [1, 2, 1, 3])
        XCTAssertEqual(recs.map(\.dt), [5, 7, -1234, 200_000])
        XCTAssertEqual(recs[0].b, -9.81, accuracy: MotionFormat.accelScale)
        XCTAssertEqual(recs[1].a, 1.5, accuracy: MotionFormat.gyroScale)
        XCTAssertEqual(recs[3].a, 812.25, accuracy: 1e-4)
        XCTAssertEqual(c.records, 4)
        XCTAssertEqual(c.lastMs, t0 + 20_000)
    }

    #if os(macOS)
    func testTheSystemGunzipReadsIt() throws {
        var c = chunk()
        for i in 0..<5000 { c.accel(t0 * 10 + Int64(i) * 200, sin(Double(i) / 9), -9.8, cos(Double(i) / 7)) }
        let a = try XCTUnwrap(c.drain())
        c.baro(t0 * 10, hPa: 790)
        let file = a + (try XCTUnwrap(c.drain()))
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("motion-\(UUID().uuidString).hmot.gz")
        try file.write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/gzip")
        p.arguments = ["-dc", url.path]
        let pipe = Pipe()
        p.standardOutput = pipe
        try p.run()
        let raw = pipe.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        XCTAssertEqual(p.terminationStatus, 0)
        XCTAssertEqual(try read(raw).records.count, 5001)
        XCTAssertLessThan(file.count, raw.count, "compressed")
    }
    #endif

    func testValuesStopAtTheSensorsRange() {
        XCTAssertEqual(MotionFormat.quantize(500, MotionFormat.accelScale), 32767)
        XCTAssertEqual(MotionFormat.quantize(-500, MotionFormat.accelScale), -32767)
        XCTAssertEqual(MotionFormat.quantize(.nan, MotionFormat.accelScale), 0)
        XCTAssertEqual(MotionFormat.stored(Data([1, 2, 3])), Data([1, 3, 0, 0xfc, 0xff, 1, 2, 3]))
    }

    func testTheRateGateKeepsTheAskedRate() {
        func kept(_ ask: Int, _ deliver: Int, seconds: Int = 10) -> Int {
            var g = RateGate(hz: ask)
            let step = 10_000.0 / Double(deliver)
            return (0..<(deliver * seconds)).filter { g.keep(Int64(Double($0) * step)) }.count
        }
        XCTAssertEqual(kept(50, 50), 500)
        XCTAssertEqual(kept(25, 50), 250)
        XCTAssertEqual(kept(50, 100), 500)
        XCTAssertTrue((480...520).contains(kept(50, 60)))
        XCTAssertEqual(kept(50, 10), 100)
        XCTAssertEqual(kept(0, 50), 0)
        var g = RateGate(hz: 50)
        XCTAssertTrue(g.keep(1_000_000))
        XCTAssertTrue(g.keep(10), "a clock that goes back starts over")
    }

    func testSettingsComeFromTheServerAndAnOlderServerRecordsNothing() throws {
        func tunables(_ extra: String) throws -> Tunables {
            let json = """
            {"fix_interval_ms":1000,"pause_after_still_s":120,"outside_stop_s":300,"outside_min_accuracy_m":50,
             "day_over_after_min":90,"live_interval_s":45,"stale_after_s":180,"battery_low_pct":20,
             "battery_low_fix_interval_ms":30000,"battery_stop_pct":10,"jump_min_airtime_ms":250,
             "batch_max_points":3600,"max_chunk_bytes":8388608\(extra)}
            """
            return try JSONDecoder().decode(Tunables.self, from: Data(json.utf8))
        }
        XCTAssertNil(try tunables("").motion)
        XCTAssertEqual(try tunables(#","motion_accel_hz":50"#).motion, MotionSettings())
        let s = try XCTUnwrap(try tunables(#","motion_accel_hz":100,"motion_gyro_hz":0,"motion_baro_hz":5,"motion_chunk_s":1,"motion_upload":0,"motion_phone_max_mb":50"#).motion)
        XCTAssertEqual(s, MotionSettings(accelHz: 100, gyroHz: 0, baroHz: 5, chunkS: 30, upload: false, phoneMaxMb: 50))
        XCTAssertEqual(s.phoneMaxBytes, 50_000_000)
        XCTAssertFalse(MotionSettings(accelHz: 0, gyroHz: 0, baroHz: 0).recordsAnything)
    }

    func testUploadAndStorageRules() {
        let on = MotionSettings()
        XCTAssertTrue(MotionRules.mayUpload(bulkAllowed: true, on))
        XCTAssertFalse(MotionRules.mayUpload(bulkAllowed: false, on))
        XCTAssertFalse(MotionRules.mayUpload(bulkAllowed: true, MotionSettings(upload: false)))
        XCTAssertFalse(MotionRules.mayUpload(bulkAllowed: true, nil))
        XCTAssertFalse(MotionRules.othersFirst(points: 0, events: 0, previews: 0))
        XCTAssertTrue(MotionRules.othersFirst(points: 1, events: 0, previews: 0))
        XCTAssertTrue(MotionRules.othersFirst(points: 0, events: 0, previews: 2))
        XCTAssertTrue(MotionRules.chunkDue(openedAt: 0, now: 300_000, on))
        XCTAssertFalse(MotionRules.chunkDue(openedAt: 0, now: 299_999, on))
        XCTAssertFalse(MotionRules.mayRecord(freeBytes: 299_999_999, on))
        XCTAssertTrue(MotionRules.mayRecord(freeBytes: 300_000_000, on))

        let files = [MotionRules.Stored(name: "c", bytes: 40, startMs: 3), .init(name: "a", bytes: 40, startMs: 1), .init(name: "b", bytes: 40, startMs: 2)]
        XCTAssertEqual(MotionRules.toDrop(files, cap: 120), [])
        XCTAssertEqual(MotionRules.toDrop(files, cap: 100).map(\.name), ["a"])
        XCTAssertEqual(MotionRules.toDrop(files, cap: 40).map(\.name), ["a", "b"])

        XCTAssertEqual(MotionRules.onDeclare(200), .send)
        XCTAssertEqual(MotionRules.onDeclare(413), .drop)
        XCTAssertEqual(MotionRules.onDeclare(409), .drop)
        XCTAssertEqual(MotionRules.onDeclare(401), .rejoin)
        XCTAssertEqual(MotionRules.onDeclare(507), .wait)
    }

    func testFilesLeftOpenAreKeptAndTheOldestGoPastTheCap() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("motion-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let a = MotionRules.Name(startMs: 1000, endMs: 2000, id: "a", resortId: nil)
        let b = MotionRules.Name(startMs: 3000, endMs: 4000, id: "b", resortId: nil)
        let open = MotionRules.Name(startMs: 5000, endMs: nil, id: "c", resortId: "r")
        let writing = MotionRules.Name(startMs: 7000, endMs: nil, id: "d", resortId: "r")
        try Data(count: 6_000_000).write(to: dir.appendingPathComponent(a.closed))
        try Data(count: 6_000_000).write(to: dir.appendingPathComponent(b.closed))
        try Data(count: 1000).write(to: dir.appendingPathComponent(open.open))
        try Data(count: 1000).write(to: dir.appendingPathComponent(writing.open))
        try Data().write(to: dir.appendingPathComponent(MotionRules.Name(startMs: 9, endMs: nil, id: "e", resortId: nil).open))

        XCTAssertEqual(MotionFiles.recover(dir, writing: writing.open), 1)
        XCTAssertEqual(MotionFiles.closed(dir).map(\.name.id), ["a", "b", "c"])
        XCTAssertTrue(FileManager.default.fileExists(atPath: dir.appendingPathComponent(writing.open).path), "the open file is left alone")

        let dropped = MotionFiles.enforceCap(dir, MotionSettings(phoneMaxMb: 10))
        XCTAssertEqual(dropped.map(\.startMs), [1000])
        XCTAssertEqual(MotionFiles.closed(dir).map(\.name.id), ["b", "c"])
    }

    func testAFilesFactsLiveInItsNameAsOnAndroid() throws {
        let open = MotionRules.Name(startMs: 1000, endMs: nil, id: "6f1c2a3e-0000-4000-8000-000000000001", resortId: "9a1b2c3d-0000-4000-8000-000000000002")
        XCTAssertEqual(open.open, "1000_6f1c2a3e-0000-4000-8000-000000000001_9a1b2c3d-0000-4000-8000-000000000002.part")
        XCTAssertEqual(MotionRules.parse(open.open), open)
        var done = open
        done.endMs = 301_000
        XCTAssertEqual(MotionRules.parse(done.closed), done)
        let none = MotionRules.Name(startMs: 5, endMs: 9, id: "x", resortId: nil)
        XCTAssertEqual(none.closed, "5_9_x_-.hmot.gz")
        XCTAssertEqual(MotionRules.parse(none.closed), none)
        XCTAssertNil(MotionRules.parse("notes.txt"))

        let body = try JSONSerialization.jsonObject(with: JSONEncoder().encode(MotionFileCreate(done, bytes: 1234, sha256: "ab"))) as! [String: Any]
        XCTAssertEqual(body["id"] as? String, open.id)
        XCTAssertEqual(body["end"] as? Int, 301_000)
        XCTAssertEqual(body["resort_id"] as? String, open.resortId)
    }
}
