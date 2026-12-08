import Compression
import Foundation

/// Raw motion (contract 0.9.15): rates and switches from the server's tunables. Never compiled
/// in: an older server sends none of them, and then nothing is recorded (it has nowhere to keep
/// the files). See `Tunables.motion`.
struct MotionSettings: Equatable {
    var accelHz = 50
    var gyroHz = 50
    var baroHz = 10
    var chunkS = 300
    var upload = true
    var phoneMaxMb = 300

    var recordsAnything: Bool { accelHz > 0 || gyroHz > 0 || baroHz > 0 }
    /// Most unsent files kept, and the least free space needed to record, bytes.
    var phoneMaxBytes: Int64 { Int64(phoneMaxMb) * 1_000_000 }
}

extension Tunables {
    /// Nil when the server sent no motion tunables (older than 0.9.15).
    var motion: MotionSettings? {
        guard let accel = motionAccelHz else { return nil }
        let d = MotionSettings()
        return MotionSettings(
            accelHz: min(400, max(0, accel)),
            gyroHz: min(400, max(0, motionGyroHz ?? d.gyroHz)),
            baroHz: min(50, max(0, motionBaroHz ?? d.baroHz)),
            chunkS: min(3600, max(30, motionChunkS ?? d.chunkS)),
            upload: (motionUpload ?? 1) != 0,
            phoneMaxMb: min(100_000, max(10, motionPhoneMaxMb ?? d.phoneMaxMb)))
    }
}

/// What the header says about one sensor.
struct MotionSensorInfo: Equatable {
    var hz: Int
    var scale: Double
    var unit: String
    var name: String?
    var vendor: String?
    var range: Double?
    var resolution: Double?

    var json: [String: Any] {
        var o: [String: Any] = ["hz": hz, "scale": scale, "unit": unit]
        if let name { o["name"] = name }
        if let vendor { o["vendor"] = vendor }
        if let range { o["range"] = range }
        if let resolution { o["resolution"] = resolution }
        return o
    }
}

/// The `.hmot.gz` file (contract 0.9.15, version 1). Decompressed: `HESHMOT1`, a u32 header
/// length, the header JSON, then records (u8 kind, i32 dt in tenths of a millisecond from `t0`,
/// the values), little-endian. Each `MotionChunk.drain()` is one whole gzip member.
enum MotionFormat {
    static let magic = "HESHMOT1"
    static let accel: UInt8 = 1
    static let gyro: UInt8 = 2
    static let baro: UInt8 = 3
    static let imuBytes = 11
    static let baroBytes = 9
    static let standardG = 9.80665
    /// iPhone accelerometers read ±16 g; gyroscopes ±2000 °/s.
    static let accelRange = 16 * standardG
    static let gyroRange = 34.906585
    static var accelScale: Double { accelRange / 32767 }
    static var gyroScale: Double { gyroRange / 32767 }

    static func quantize(_ v: Double, _ scale: Double) -> Int16 {
        guard v.isFinite else { return 0 }
        return Int16(max(-32767, min(32767, (v / scale).rounded())))
    }

    /// The header JSON's fixed part; the caller adds the device and sensors.
    static func header(id: String, recording: String, seq: Int, t0: Int64, resortId: String?) -> [String: Any] {
        [
            "format": "hesh-motion", "version": 1, "id": id, "recording": recording, "seq": seq, "t0": t0,
            "resort_id": resortId ?? NSNull(),
            "records": ["1": imuBytes, "2": imuBytes, "3": baroBytes],
        ]
    }

    static func headerBytes(_ header: [String: Any]) -> Data {
        let json = (try? JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])) ?? Data("{}".utf8)
        var d = Data(magic.utf8)
        d.appendLE(UInt32(json.count))
        d.append(json)
        return d
    }

    /// One complete gzip member (RFC 1952) holding `raw`.
    static func gzipMember(_ raw: Data) -> Data {
        var out = Data([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff])
        out.append(deflate(raw))
        out.appendLE(crc32(raw))
        out.appendLE(UInt32(truncatingIfNeeded: raw.count))
        return out
    }

    /// Raw DEFLATE (Compression's ZLIB is RFC 1951 with no zlib wrapper).
    static func deflate(_ raw: Data) -> Data {
        if raw.isEmpty { return Data([0x03, 0x00]) } // an empty final block
        let cap = raw.count + raw.count / 8 + 1024
        var dst = Data(count: cap)
        let n = dst.withUnsafeMutableBytes { d in
            raw.withUnsafeBytes { s in
                compression_encode_buffer(d.bindMemory(to: UInt8.self).baseAddress!, cap,
                                          s.bindMemory(to: UInt8.self).baseAddress!, raw.count, nil, COMPRESSION_ZLIB)
            }
        }
        if n > 0 { return dst.prefix(n) }
        // Should not happen with that much room; store it uncompressed instead.
        return stored(raw)
    }

    /// DEFLATE "stored" blocks: no compression, always valid.
    static func stored(_ raw: Data) -> Data {
        var out = Data()
        var i = raw.startIndex
        repeat {
            let n = min(65535, raw.endIndex - i)
            let last: UInt8 = i + n >= raw.endIndex ? 1 : 0
            out.append(last)
            out.appendLE(UInt16(n))
            out.appendLE(~UInt16(n))
            out.append(raw[i..<(i + n)])
            i += n
        } while i < raw.endIndex
        return out
    }

    private static let crcTable: [UInt32] = (0..<256).map { n -> UInt32 in
        var c = UInt32(n)
        for _ in 0..<8 { c = (c & 1) != 0 ? 0xEDB8_8320 ^ (c >> 1) : c >> 1 }
        return c
    }

    static func crc32(_ data: Data) -> UInt32 {
        var c: UInt32 = 0xFFFF_FFFF
        for b in data { c = crcTable[Int((c ^ UInt32(b)) & 0xff)] ^ (c >> 8) }
        return c ^ 0xFFFF_FFFF
    }
}

extension Data {
    mutating func appendLE<T: FixedWidthInteger>(_ v: T) {
        var le = v.littleEndian
        Swift.withUnsafeBytes(of: &le) { append(contentsOf: $0) }
    }
}

/// One motion file being written: records go into memory and `drain()` turns everything since the
/// last drain into one gzip member, to append to the file in one write. One queue writes a chunk.
struct MotionChunk {
    let id: String
    let t0: Int64
    private var buf = Data()
    private(set) var records = 0
    /// UTC ms of the latest record, nil before the first.
    private(set) var lastMs: Int64?

    init(id: String, t0: Int64, header: [String: Any]) {
        self.id = id
        self.t0 = t0
        buf.reserveCapacity(64 * 1024)
        buf.append(MotionFormat.headerBytes(header))
    }

    /// Bytes waiting for the next drain.
    var pending: Int { buf.count }

    /// Times are UTC in tenths of a millisecond. Values in m/s² (gravity included, Android's sign:
    /// a phone face up reads z = +9.81) and rad/s.
    mutating func accel(_ t: Int64, _ x: Double, _ y: Double, _ z: Double) {
        imu(MotionFormat.accel, t, x, y, z, MotionFormat.accelScale)
    }

    mutating func gyro(_ t: Int64, _ x: Double, _ y: Double, _ z: Double) {
        imu(MotionFormat.gyro, t, x, y, z, MotionFormat.gyroScale)
    }

    mutating func baro(_ t: Int64, hPa: Double) {
        buf.append(MotionFormat.baro)
        buf.appendLE(dt(t))
        buf.appendLE(Float(hPa).bitPattern)
        seen(t)
    }

    private mutating func imu(_ kind: UInt8, _ t: Int64, _ x: Double, _ y: Double, _ z: Double, _ scale: Double) {
        buf.append(kind)
        buf.appendLE(dt(t))
        buf.appendLE(MotionFormat.quantize(x, scale))
        buf.appendLE(MotionFormat.quantize(y, scale))
        buf.appendLE(MotionFormat.quantize(z, scale))
        seen(t)
    }

    private func dt(_ t: Int64) -> Int32 {
        Int32(clamping: t - t0 * 10)
    }

    private mutating func seen(_ t: Int64) {
        records += 1
        let ms = t / 10
        if lastMs == nil || ms > lastMs! { lastMs = ms }
    }

    /// One gzip member of everything since the last drain, or nil when there is nothing.
    mutating func drain() -> Data? {
        guard !buf.isEmpty else { return nil }
        let member = MotionFormat.gzipMember(buf)
        buf.removeAll(keepingCapacity: true)
        return member
    }
}

/// Keeps about `hz` samples a second out of whatever the sensor delivers. Times in tenths of a ms.
struct RateGate {
    let period: Int64
    private var next: Int64?

    init(hz: Int) { period = hz > 0 ? 10_000 / Int64(hz) : 0 }

    var enabled: Bool { period > 0 }

    mutating func keep(_ t: Int64) -> Bool {
        guard period > 0 else { return false }
        if let n = next, t < n - 2 * period { next = nil } // the clock went back: start over
        if let due = next, t < due - period / 10 { return false }
        if let due = next, t - due <= period {
            next = due + period
        } else {
            next = t + period
        }
        return true
    }
}

/// Contract 0.9.15, raw motion on the phone: when to record, upload and drop files.
enum MotionRules {
    static let fileExt = ".hmot.gz"
    static let partExt = ".part"

    /// Sends like full-size photos: Wi-Fi, or cell with the rider's toggle (`bulkAllowed`), and
    /// only when the server wants them.
    static func mayUpload(bulkAllowed: Bool, _ s: MotionSettings?) -> Bool { bulkAllowed && (s?.upload ?? false) }

    /// Track points, events and photo previews always go first.
    static func othersFirst(points: Int, events: Int, previews: Int) -> Bool { points > 0 || events > 0 || previews > 0 }

    /// Records only while the phone has at least the cap free.
    static func mayRecord(freeBytes: Int64, _ s: MotionSettings) -> Bool { s.recordsAnything && freeBytes >= s.phoneMaxBytes }

    static func chunkDue(openedAt: Int64, now: Int64, _ s: MotionSettings) -> Bool { now - openedAt >= Int64(s.chunkS) * 1000 }

    struct Stored: Equatable {
        var name: String
        var bytes: Int64
        var startMs: Int64
    }

    /// Oldest first, the files to delete so the rest fit in `cap`.
    static func toDrop(_ files: [Stored], cap: Int64) -> [Stored] {
        var total = files.reduce(0) { $0 + $1.bytes }
        var out: [Stored] = []
        for f in files.sorted(by: { $0.startMs < $1.startMs }) {
            if total <= cap { break }
            out.append(f)
            total -= f.bytes
        }
        return out
    }

    /// One file's facts, kept in its name: `<start>_<end>_<id>_<resort or ->.hmot.gz`, or
    /// `<start>_<id>_<resort>.part` while open. Same as Android.
    struct Name: Equatable {
        var startMs: Int64
        var endMs: Int64?
        var id: String
        var resortId: String?

        var closed: String { "\(startMs)_\(endMs ?? startMs)_\(id)_\(resortId ?? "-")\(MotionRules.fileExt)" }
        var open: String { "\(startMs)_\(id)_\(resortId ?? "-")\(MotionRules.partExt)" }
    }

    static func parse(_ fileName: String) -> Name? {
        let closed: Bool
        let base: Substring
        if fileName.hasSuffix(fileExt) {
            closed = true
            base = fileName.dropLast(fileExt.count)
        } else if fileName.hasSuffix(partExt) {
            closed = false
            base = fileName.dropLast(partExt.count)
        } else {
            return nil
        }
        let p = base.split(separator: "_", omittingEmptySubsequences: false).map(String.init)
        if closed, p.count == 4, let s = Int64(p[0]), let e = Int64(p[1]) {
            return Name(startMs: s, endMs: e, id: p[2], resortId: p[3] == "-" ? nil : p[3])
        }
        if !closed, p.count == 3, let s = Int64(p[0]) {
            return Name(startMs: s, endMs: nil, id: p[1], resortId: p[2] == "-" ? nil : p[2])
        }
        return nil
    }

    enum Answer: Equatable { case send, drop, wait, rejoin }

    /// What a `POST /api/motion` answer means: 200 send (or done), 409/413/422 refused for good
    /// (drop the file), 401 sign in again, anything else (507 low on space) keep it for later.
    static func onDeclare(_ status: Int) -> Answer {
        switch status {
        case 200: return .send
        case 401: return .rejoin
        case 409, 413, 422: return .drop
        default: return .wait
        }
    }
}

/// The contract's `MotionFileCreate` and `MotionUpload`.
struct MotionFileCreate: Codable, Equatable {
    var id: String
    var start: Int64
    var end: Int64?
    var bytes: Int64
    var sha256: String
    var resortId: String?

    enum CodingKeys: String, CodingKey {
        case id, start, end, bytes, sha256
        case resortId = "resort_id"
    }

    init(_ n: MotionRules.Name, bytes: Int64, sha256: String) {
        id = n.id
        start = n.startMs
        end = n.endMs.map { max($0, n.startMs) }
        self.bytes = bytes
        self.sha256 = sha256
        resortId = n.resortId
    }
}

struct MotionUpload: Codable, Equatable {
    var id: String
    var offset: Int64
    var bytes: Int64
    var complete: Bool
}

/// The motion files on the phone: everything in the folder is unsent. Safe from any thread.
enum MotionFiles {
    /// Finished files, oldest first.
    static func closed(_ dir: URL) -> [(url: URL, name: MotionRules.Name)] {
        let urls = (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? []
        return urls.compactMap { u -> (url: URL, name: MotionRules.Name)? in
            guard u.lastPathComponent.hasSuffix(MotionRules.fileExt), let n = MotionRules.parse(u.lastPathComponent) else { return nil }
            return (u, n)
        }.sorted { $0.name.startMs < $1.name.startMs }
    }

    static func size(_ url: URL) -> Int64 {
        ((try? FileManager.default.attributesOfItem(atPath: url.path)[.size]) as? NSNumber)?.int64Value ?? 0
    }

    /// Files left open when the app was stopped (all but `writing`): finished as they are, ending
    /// when last written. Returns how many.
    @discardableResult
    static func recover(_ dir: URL, writing: String?) -> Int {
        let fm = FileManager.default
        var n = 0
        for u in (try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? [] {
            let file = u.lastPathComponent
            guard file.hasSuffix(MotionRules.partExt), file != writing else { continue }
            guard var name = MotionRules.parse(file), size(u) > 0 else {
                try? fm.removeItem(at: u)
                continue
            }
            let modified = (try? fm.attributesOfItem(atPath: u.path)[.modificationDate]) as? Date
            name.endMs = max(name.startMs, Int64(((modified ?? Date()).timeIntervalSince1970 * 1000).rounded()))
            if (try? fm.moveItem(at: u, to: dir.appendingPathComponent(name.closed))) != nil { n += 1 }
        }
        return n
    }

    /// Drops the oldest unsent files until the rest fit in the cap. Returns what was dropped.
    @discardableResult
    static func enforceCap(_ dir: URL, _ s: MotionSettings) -> [MotionRules.Stored] {
        let files = closed(dir).map { MotionRules.Stored(name: $0.url.lastPathComponent, bytes: size($0.url), startMs: $0.name.startMs) }
        let drop = MotionRules.toDrop(files, cap: s.phoneMaxBytes)
        for f in drop { try? FileManager.default.removeItem(at: dir.appendingPathComponent(f.name)) }
        return drop
    }
}
