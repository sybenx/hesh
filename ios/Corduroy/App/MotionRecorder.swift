import CoreMotion
import Foundation
import UIKit

/// Raw motion while Riding (contract 0.9.16): the accelerometer (from the jump watcher, at its
/// 50 Hz at most), the gyroscope (on the same motion manager) and the barometer (the tracker's
/// altimeter, about once a second) into `.hmot.gz` files of `motion_chunk_s` each. Samples are
/// packed in memory and written as one gzip member about every 30 seconds. Everything that
/// touches a file runs on one serial queue; a problem writing stops recording for that stretch,
/// is logged, and never touches tracking.
final class MotionRecorder: @unchecked Sendable {
    let dir: URL
    /// Main thread: a file was finished.
    var onFileDone: (() -> Void)?

    private let q = DispatchQueue(label: "cc.aaro.corduroy.motion", qos: .utility)
    private let gyroQueue = OperationQueue()
    private let manager: CMMotionManager
    private let log: DebugLog

    // Main thread only.
    private var settings: MotionSettings?
    private var resortId: String?
    private var failedFor: MotionSettings?
    private var refusedAt: Date?

    // Queue only.
    private var run: Run?

    /// The file being written now, which the uploader must leave alone. Any thread.
    var writing: String? {
        lock.lock()
        defer { lock.unlock() }
        return writingName
    }
    private let lock = NSLock()
    private var writingName: String?

    init(dir: URL, manager: CMMotionManager, log: DebugLog) {
        self.dir = dir
        self.manager = manager
        self.log = log
        gyroQueue.name = "motion-gyro"
        gyroQueue.maxConcurrentOperationCount = 1
        gyroQueue.underlyingQueue = q
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true,
                                                 attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
    }

    var isOn: Bool { settings != nil }

    /// Main thread. Cheap to call again with the same settings.
    func start(_ s: MotionSettings, resortId: String?) {
        if settings == s && self.resortId == resortId { return }
        if failedFor == s { return }  // stays off for this stretch of Riding
        stop()
        guard s.recordsAnything else { return }
        if let r = refusedAt, Date().timeIntervalSince(r) < 600 { return }
        let free = (try? dir.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]))?
            .volumeAvailableCapacityForImportantUsage ?? 0
        guard MotionRules.mayRecord(freeBytes: free, s) else {
            refusedAt = Date()
            log.add("motion", "not recording raw motion: the phone has less than \(s.phoneMaxMb) MB free")
            return
        }
        refusedAt = nil
        failedFor = nil
        settings = s
        self.resortId = resortId
        let r = Run(s: s, resortId: resortId, gyroOn: s.gyroHz > 0 && manager.isGyroAvailable)
        q.async { [self] in
            run = r
            r.timer = DispatchSource.makeTimerSource(queue: q)
            r.timer?.schedule(deadline: .now() + 5, repeating: 5)
            r.timer?.setEventHandler { [weak self] in self?.tick() }
            r.timer?.resume()
        }
        if r.gyroOn {
            manager.gyroUpdateInterval = 1.0 / Double(s.gyroHz)
            manager.startGyroUpdates(to: gyroQueue) { [weak self] data, _ in
                guard let self, let data else { return }
                let rate = data.rotationRate
                self.add({ r, c, t in
                    if r.gyroGate.keep(t) { c.gyro(t, rate.x, rate.y, rate.z) }
                }, at: data.timestamp)
            }
        }
        log.add("motion", "raw motion on: accelerometer \(s.accelHz > 0 ? "\(min(s.accelHz, 50))/s" : "off"), "
                + "gyroscope \(r.gyroOn ? "\(s.gyroHz)/s" : manager.isGyroAvailable ? "off" : "none"), "
                + "barometer \(s.baroHz > 0 ? "about 1/s" : "off")")
    }

    /// Main thread.
    func stop() {
        guard settings != nil else { return }
        settings = nil
        resortId = nil
        if manager.isGyroActive { manager.stopGyroUpdates() }
        q.async { [self] in
            guard let r = run else { return }
            r.timer?.cancel()
            close(r)
            run = nil
        }
        log.add("motion", "raw motion off")
    }

    /// From the jump watcher's queue.
    func accel(_ data: CMAccelerometerData) {
        let a = data.acceleration
        // iPhone reads g with a face-up phone at z = -1; the file uses Android's m/s² (z = +9.81).
        let g = -MotionFormat.standardG
        add({ r, c, t in
            if r.accelGate.keep(t) { c.accel(t, a.x * g, a.y * g, a.z * g) }
        }, at: data.timestamp)
    }

    /// From the tracker's altimeter (main thread).
    func pressure(_ data: CMAltitudeData) {
        let hPa = data.pressure.doubleValue * 10
        add({ r, c, t in
            if r.baroGate.keep(t) { c.baro(t, hPa: hPa) }
        }, at: data.timestamp)
    }

    // MARK: - On the queue

    private final class Run {
        let s: MotionSettings
        let resortId: String?
        let gyroOn: Bool
        let recording = UUID().uuidString.lowercased()
        var accelGate: RateGate
        var gyroGate: RateGate
        var baroGate: RateGate
        var timer: DispatchSourceTimer?
        var failed = false
        var seq = 0
        var chunk: MotionChunk?
        var name: MotionRules.Name?
        var handle: FileHandle?
        var openedAt: Int64 = 0
        var wallMinusUptime: Double = 0
        var drainedAt: Int64 = 0

        init(s: MotionSettings, resortId: String?, gyroOn: Bool) {
            self.s = s
            self.resortId = resortId
            self.gyroOn = gyroOn
            accelGate = RateGate(hz: s.accelHz)
            gyroGate = RateGate(hz: gyroOn ? s.gyroHz : 0)
            baroGate = RateGate(hz: s.baroHz)
        }
    }

    /// Adds one sample (time in seconds since boot, the clock CoreMotion uses) on the queue.
    private func add(_ body: @escaping (Run, inout MotionChunk, Int64) -> Void, at uptime: TimeInterval) {
        q.async { [self] in
            guard let r = run, !r.failed else { return }
            if r.chunk == nil { open(r) }
            guard var c = r.chunk else { return }
            r.chunk = nil  // keep the buffer uniquely owned while it grows
            let t = Int64(((uptime + r.wallMinusUptime) * 10_000).rounded())
            body(r, &c, t)
            r.chunk = c
            if c.pending >= 256 * 1024 { drain(r) }
        }
    }

    private func tick() {
        guard let r = run, !r.failed, r.chunk != nil else { return }
        let now = nowMs()
        if MotionRules.chunkDue(openedAt: r.openedAt, now: now, r.s) {
            close(r)
        } else if now - r.drainedAt >= 30_000 {
            drain(r)
        }
    }

    private func open(_ r: Run) {
        let free = (try? dir.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]))?
            .volumeAvailableCapacityForImportantUsage ?? 0
        let dropped = MotionFiles.enforceCap(dir, r.s)
        if !dropped.isEmpty {
            log.add("motion", "phone limit of \(r.s.phoneMaxMb) MB reached; dropped the \(dropped.count) oldest unsent files")
        }
        guard MotionRules.mayRecord(freeBytes: free, r.s) else {
            fail(r, "the phone has less than \(r.s.phoneMaxMb) MB free")
            return
        }
        let id = UUID().uuidString.lowercased()
        r.openedAt = nowMs()
        r.wallMinusUptime = Date().timeIntervalSince1970 - ProcessInfo.processInfo.systemUptime
        let n = MotionRules.Name(startMs: r.openedAt, endMs: nil, id: id, resortId: r.resortId)
        var h = MotionFormat.header(id: id, recording: r.recording, seq: r.seq, t0: r.openedAt, resortId: r.resortId)
        h["platform"] = "ios"
        h["app"] = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "?"
        h["device"] = MotionRecorder.model
        h["os"] = ProcessInfo.processInfo.operatingSystemVersionString
        h["accel"] = r.accelGate.enabled
            ? MotionSensorInfo(hz: min(r.s.accelHz, 50), scale: MotionFormat.accelScale, unit: "m/s2",
                               name: "accelerometer", vendor: "Apple", range: MotionFormat.accelRange).json : NSNull()
        h["gyro"] = r.gyroGate.enabled
            ? MotionSensorInfo(hz: r.s.gyroHz, scale: MotionFormat.gyroScale, unit: "rad/s",
                               name: "gyroscope", vendor: "Apple", range: MotionFormat.gyroRange).json : NSNull()
        h["baro"] = r.baroGate.enabled
            ? MotionSensorInfo(hz: 1, scale: 1, unit: "hPa", name: "barometer", vendor: "Apple").json : NSNull()
        let url = dir.appendingPathComponent(n.open)
        guard FileManager.default.createFile(atPath: url.path, contents: nil,
                                             attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]),
              let handle = try? FileHandle(forWritingTo: url) else {
            fail(r, "could not start a file")
            return
        }
        setWriting(n.open)
        r.handle = handle
        r.name = n
        r.drainedAt = r.openedAt
        r.chunk = MotionChunk(id: id, t0: r.openedAt, header: h)
    }

    /// Appends everything since the last drain as one gzip member, in one write.
    private func drain(_ r: Run) {
        guard var c = r.chunk else { return }
        r.chunk = nil
        let member = c.drain()
        r.chunk = c
        guard let member else { return }
        do {
            try r.handle?.seekToEnd()
            try r.handle?.write(contentsOf: member)
            r.drainedAt = nowMs()
        } catch {
            fail(r, "could not write: \(error.localizedDescription)")
        }
    }

    /// Finishes the file being written; the next sample starts a new one.
    private func close(_ r: Run) {
        guard let n = r.name else { return }
        drain(r)
        let c = r.chunk
        r.chunk = nil
        r.name = nil
        try? r.handle?.close()
        r.handle = nil
        setWriting(nil)
        let part = dir.appendingPathComponent(n.open)
        guard let c, c.records > 0, !r.failed else {
            try? FileManager.default.removeItem(at: part)
            return
        }
        var done = n
        done.endMs = c.lastMs ?? nowMs()
        do {
            try FileManager.default.moveItem(at: part, to: dir.appendingPathComponent(done.closed))
        } catch {
            log.add("motion", "could not finish a file: \(error.localizedDescription)")
            return
        }
        r.seq += 1
        let dropped = MotionFiles.enforceCap(dir, r.s)
        if !dropped.isEmpty {
            log.add("motion", "phone limit of \(r.s.phoneMaxMb) MB reached; dropped the \(dropped.count) oldest unsent files")
        }
        onMain { [weak self] in self?.onFileDone?() }
    }

    private func fail(_ r: Run, _ why: String) {
        r.failed = true
        log.add("motion", "raw motion stopped: \(why)")
        try? r.handle?.close()
        r.handle = nil
        if let n = r.name { try? FileManager.default.removeItem(at: dir.appendingPathComponent(n.open)) }
        r.name = nil
        r.chunk = nil
        setWriting(nil)
        let s = r.s
        onMain { [weak self] in
            guard let self, self.settings == s else { return }
            if self.manager.isGyroActive { self.manager.stopGyroUpdates() }
            self.failedFor = s
            self.settings = nil
        }
    }

    private func setWriting(_ name: String?) {
        lock.lock()
        writingName = name
        lock.unlock()
    }

    /// "iPhone15,2" and the like.
    static let model: String = {
        var info = utsname()
        uname(&info)
        return withUnsafeBytes(of: &info.machine) { raw in
            String(decoding: raw.prefix { $0 != 0 }, as: UTF8.self)
        }
    }()
}
