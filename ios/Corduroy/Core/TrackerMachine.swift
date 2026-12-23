import Foundation

// The tracker rules, as a pure value type. No CoreLocation, no clocks, no I/O: the app feeds it
// fixes, motion cues, battery readings and ticks with an explicit `now` (UTC ms), executes what
// comes out of `drain()`, and puts the GPS in `gpsMode`. Every rule is unit tested with a fake
// clock in CorduroyTests/TrackerMachineTests.swift.
//
// States: Off -> START -> Riding <-> Paused -> Stopped (only START restarts).
// START away from every resort goes to Waiting instead (0.8.0), which goes to Riding on reaching
// one. A session begun from Waiting (or on a rough-fix START, 0.8.5) that leaves its resort before
// it counts as real, by a first lift ride or `drive_by_dwell_s` inside, goes back to Waiting (the
// drive-by rule, 0.8.1).
// Stops happen for exactly four reasons: boundary, day_over, user, low_battery.

struct BatteryReading: Codable, Equatable {
    /// 0...100, nil when the phone does not report it (the simulator).
    var level: Int?
    var charging: Bool
}

/// What the location hardware should be doing.
enum GPSMode: String, Codable, Equatable {
    /// Location fully off.
    case off
    /// Coarse location only (about 100 m: Wi-Fi and cell, GPS now and then). Low power, and it keeps
    /// iOS from suspending the app, so timers, motion updates and the next GPS check keep running.
    case keepAlive
    /// Best accuracy, about one fix per second.
    case high
}

/// Engineering constants that are not behavior rules. Behavior thresholds live in `Tunables`.
enum Mechanics {
    /// A fix counts as off the ski area only past the boundary by at least this much (and its own accuracy), 0.9.3.
    static let offAreaMinM = 25.0
    /// Fix intervals this long or longer turn the GPS off between fixes (battery saving mode).
    static let samplingThresholdMs: Int64 = 10_000
    /// In that mode, the GPS turns on this long before the next fix is due.
    static let sampleLeadMs: Int64 = 5_000
    /// Cached fixes older than this are ignored.
    static let maxFixAgeMs: Int64 = 600_000
    /// A clock moving backwards by more than this re-anchors the timers.
    static let clockJumpMs: Int64 = 60_000
    /// iOS delivers 1 Hz fixes a few ms early now and then.
    static let recordToleranceMs: Int64 = 100
}

/// When the app's one wake-up timer should fire. Pure, so it is unit tested.
enum WakePlanner {
    /// Ticks run at most this often.
    static let minTickGapMs: Int64 = 1_000
    /// Even with nothing due, wake this often (battery check, safety-net notification, uploads).
    static let heartbeatMs: Int64 = 60_000

    /// The fire time (UTC ms) to arm, or nil to keep the armed timer.
    /// - An armed timer is never pushed later: location callbacks arriving every second must not
    ///   starve a check that is due.
    /// - The one-second floor counts from the last tick, not from now, for the same reason.
    static func plan(nextWake: Int64?, now: Int64, lastTick: Int64?, armed: Int64?) -> Int64? {
        var target = min(nextWake ?? now + heartbeatMs, now + heartbeatMs)
        if let lastTick { target = max(target, lastTick + minTickGapMs) }
        if let armed, armed <= target + 500 { return nil }
        return target
    }

    /// While tracking, ticks come at least once a heartbeat. A gap far longer than that means iOS
    /// had the app suspended (or the phone was off). Returns the gap in ms, nil for a normal one.
    static func sleptFor(lastTick: Int64?, now: Int64) -> Int64? {
        guard let lastTick else { return nil }
        let gap = now - lastTick
        return gap > 2 * heartbeatMs ? gap : nil
    }
}

/// A short stretch of best-accuracy GPS while the hardware is otherwise coarse.
struct GPSWindow: Codable, Equatable {
    enum Purpose: String, Codable { case probe, sample, check }
    /// `probe`: Paused, checking whether the rider moved. `sample`: battery saving, taking the next
    /// fix. `check`: Waiting, looking whether the rider has reached a resort.
    var purpose: Purpose
    var openedAt: Int64
    var deadline: Int64
    var best: Fix?
}

/// Why the tracker is in its current state. Shown on screen.
struct TransitionNote: Codable, Equatable {
    enum Kind: String, Codable {
        case started, still, moved, boundary, dayOver, userStop, lowBattery
        /// START away from every open resort: waiting for one (0.8.0).
        case waiting
        /// Reached a resort while Waiting (0.8.0).
        case arrived
        /// Left the resort before the first lift ride: waiting again (0.8.1).
        case droveBy
    }
    var kind: Kind
    var t: Int64
    var meters: Double?
    var speed: Double?
    var seconds: Int?
    /// The battery level a low battery stop happened at, for the card ("Recording stopped at 9%").
    var battery: Int?
}

enum StartRefusal: Equatable {
    case alreadyTracking
    case noConfig
    /// The server has no resort maps at all, so there is nothing to wait for.
    case noResorts
    /// Every resort's day is over (0.8.0); `at` is the last one's day over.
    case dayOver(at: Int64)
    case batteryLow(pct: Int)
    /// Inside a resort whose timezone or lifts-close time cannot be read (contract 0.3.2), or no
    /// resort's can.
    case badConfig
}

enum TrackerOutput: Equatable {
    /// Write this fix to the local store (it is inside, accurate enough and due).
    case record(Fix)
    /// Send this live ping now.
    case ping(LivePing)
    /// Send this live ping first and alone: a rough-fix START's `waiting` ping (0.8.5). Pings and
    /// uploads after it wait until it is answered (`PingGate`); if it can't be sent it is dropped,
    /// never sent after them.
    case leadPing(LivePing)
    /// Queue this state event for upload.
    case event(EventIn)
    /// Show the "tracking ended" notification (never for STOP).
    case notifyStop(StopReason, at: Int64)
    /// Waiting ended back at the lodging: maybe only lunch, so watch for heading out again.
    case backAtLodging
    case transition(from: TrackerState, to: TrackerState, note: TransitionNote)
    case lowPowerChanged(Bool)
    case log(String)
    /// Left a resort by the outside rule or a drive-by (0.9.4): away pings may begin.
    case leftResort(TrackerResort?)
}

/// The wire order of a rough-fix START (0.8.5): its `waiting` ping goes out alone, and the riding
/// state event and pings only once that ping is answered. Pings and uploads asked for meanwhile wait
/// here, then go in order. A waiting ping that fails is dropped, never sent after them. Pure, so it
/// is unit tested; the uploader does the sending.
struct PingGate: Equatable {
    /// A lead ping is out and not answered yet.
    private(set) var holding = false
    private(set) var heldPings: [LivePing] = []
    private(set) var uploadHeld = false
    private(set) var batchesHeld = false

    /// A lead ping is about to go: hold everything after it. False when one is already out: then
    /// the new one is dropped rather than sent after what the first one holds.
    mutating func lead() -> Bool {
        guard !holding else { return false }
        holding = true
        return true
    }

    /// Whether this ping may go now. If not, it goes after the lead ping's answer.
    mutating func mayPing(_ p: LivePing) -> Bool {
        guard holding else { return true }
        heldPings.append(p)
        return false
    }

    /// Whether an upload of events (and track batches, with `batches`) may run now. If not, one runs
    /// after the lead ping's answer.
    mutating func mayUpload(batches: Bool) -> Bool {
        guard holding else { return true }
        uploadHeld = true
        batchesHeld = batchesHeld || batches
        return false
    }

    /// The lead ping was answered, or failed (it is never sent again). What waited goes now: the
    /// upload first (it carries the riding state event), then the pings in order.
    mutating func answered() -> (upload: Bool, batches: Bool, pings: [LivePing]) {
        let held = (upload: uploadHeld, batches: batchesHeld, pings: heldPings)
        self = PingGate()
        return held
    }
}

/// Live pings go out one at a time, in the order they were made, like Android's ping lane. Sent
/// each on its own, a boundary `stopped` ping and the `waiting` ping right after it could land in
/// either order, and the server then took the whole day for a drive-by (12-08). A state ping that
/// fails stays first in line and goes again (`retry`) before anything made after it; position
/// updates queued meanwhile collapse to the latest. Pure, so it is unit tested; the uploader does
/// the sending.
struct PingLane: Equatable {
    struct Entry: Equatable {
        var ping: LivePing
        /// Its state differs from the ping before it.
        var change: Bool
        /// A rough-fix START's waiting ping (`PingGate`): sent once, never again.
        var lead: Bool
    }

    /// In order; the first one is out when `sending`, or waits for `retry` when not.
    private(set) var queue: [Entry] = []
    private(set) var sending = false
    private var lastState: TrackerState?

    var idle: Bool { queue.isEmpty }
    /// A ping that failed waits at the head of the line for `retry`.
    var stalled: Bool { !sending && !queue.isEmpty }

    /// Queue a ping. Returns the one to send now: this one, or the failed one waiting ahead of it.
    /// Once recording has stopped nothing else tries that one again while the phone counts as
    /// online (weak signal), and the drive home's positions would all wait behind it.
    mutating func add(_ p: LivePing, lead: Bool = false) -> Entry? {
        let change = p.state != lastState
        lastState = p.state
        let e = Entry(ping: p, change: change, lead: lead)
        if !change, !lead, let last = queue.last, !last.change, !last.lead, queue.count > 1 || !sending {
            queue[queue.count - 1] = e  // a newer position update of the same state replaces the older
        } else {
            queue.append(e)
        }
        return sending ? nil : next()
    }

    /// The ping out was answered. Returns the next one to send.
    mutating func sent() -> Entry? {
        guard sending else { return nil }
        sending = false
        queue.removeFirst()
        return next()
    }

    /// The ping out failed. With `keep` (and not a lead ping) it stays first and the lane waits for
    /// `retry`; otherwise it is dropped and the next one is returned to send.
    mutating func failed(keep: Bool) -> Entry? {
        guard sending else { return nil }
        sending = false
        if keep && !queue[0].lead { return nil }
        queue.removeFirst()
        return next()
    }

    /// Send the ping that failed again. Nil unless `stalled`.
    mutating func retry() -> Entry? {
        stalled ? next() : nil
    }

    /// Worth sending the same ping again: no answer, or the server was busy or broken. A ping the
    /// server turned down goes no better a second time.
    static func mayRetry(_ f: APIClient.Failure?) -> Bool {
        switch f {
        case .network: return true
        case .http(let status, _, _): return status >= 500 || status == 429
        default: return false
        }
    }

    private mutating func next() -> Entry? {
        guard let first = queue.first else { return nil }
        sending = true
        return first
    }
}

/// Everything the machine remembers. Persisted to disk so a relaunch picks up where it left off.
struct MachineState: Codable, Equatable {
    var state: TrackerState = .off
    var stopReason: StopReason?
    var note: TransitionNote?
    var sessionStart: Int64?
    /// Riding and Paused: the session resort's day over. Waiting: the last day over of every resort.
    var dayOverAt: Int64?
    /// Last time the rider was seen moving (GPS or motion).
    var lastMovementAt: Int64?
    /// Movement reference while riding; the pause spot while paused.
    var anchor: Fix?
    /// Latest fix accurate enough to judge movement.
    var lastUsable: Fix?
    /// Start of the current run of clearly-outside fixes.
    var outsideSince: Int64?
    /// How far past boundary plus buffer the last good outside fix was.
    var outsideMeters: Double?
    /// Latest recorded fix (always inside boundary plus buffer).
    var lastInside: Fix?
    var lastRecordedT: Int64?
    var lastFixT: Int64?
    var lastPingAt: Int64?
    /// A riding ping is owed but there is no inside fix yet.
    var pingPending = false
    var lowPower = false
    /// Contract 0.9.3: off the ski area itself (in the buffer: the village, the road in), so GPS runs slow. Not saved: the next fix decides.
    var offArea = false
    var window: GPSWindow?
    var nextWindowAt: Int64?
    var probeIntervalS: Int?
    /// When the last paused check or waiting check ended.
    var lastProbeEndedAt: Int64?
    var battery: BatteryReading?
    var lastSeenNow: Int64?
    /// Why the phone can't record right now, if it can't (contract `TrackerFault`).
    var fault: TrackerFault?
    /// The resort picked at START or on arrival (0.5.0): it governs the outside rule and day over for
    /// the whole session, and its id goes on every ping and event. Kept after the stop for the last
    /// ping. None while Waiting.
    var sessionResort: TrackerResort?
    /// When Waiting began (0.8.0).
    var waitingSince: Int64?
    /// While Waiting: the resort the phone's rough fixes last put it near, so entering one asks for a
    /// check once, the way a geofence would.
    var nearResortId: String?
    /// This session began from Waiting: by arriving, or on a rough-fix START (0.8.5). The drive-by
    /// rule applies until it counts as real (a lift ride or the dwell).
    var fromWaiting = false
    /// The drive-by rule's first lift ride was seen (0.8.1).
    var sawLiftRide = false
    /// The session's lowest good inside fix, by barometer altitude and by GPS altitude (meters).
    var lowestBaroAltM: Double?
    var lowestGPSAltM: Double?
    /// Drive-by dwell (0.8.5): time so far in this session with the outside timer not running,
    /// Riding and Paused alike, and the moment it was last added up.
    var dwellMs: Int64 = 0
    var dwellCountedTo: Int64?
    /// The dwell reached `drive_by_dwell_s`: like a lift ride, leaving now ends the day.
    var dwelled = false
    /// Start anyway (0.8.1): the rider's local date on which the battery stop rule is off.
    var batteryStopOffDate: String?
    /// Waiting (0.9.4): a check found the phone away from its lodging, so getting back there ends it.
    var leftLodging = false
    /// Waiting after leaving a resort (0.9.19): it ends by then, that resort's lifts close plus
    /// `wait_after_close_min`, if sooner than every resort's day over.
    var waitCloseAt: Int64?
    /// Paused (0.9.19): the barometer at the pause or the last check, hPa.
    var probePressure: Double?
    /// Paused (0.9.19): the current check saw a fix farther from the pause spot than its own accuracy.
    var probeStirred = false
    /// The last resume came from the barometer or steady motion, not a fix (0.9.19): no quick resume
    /// again until a fix shows movement.
    var quickResumed = false
    /// Waiting that auto start began (a resort region, or the boundary rule with auto start on):
    /// leaving the area around every resort ends it. The region's own exit can be missed (crossed
    /// while still recording, or the phone already outside when the regions went up), so each
    /// waiting check also looks.
    var endsOnLeaving = false

    init() {}

    /// Tolerant decoding: a state file written by an older or newer build (the weekly reinstall)
    /// keeps whatever it can instead of failing and dropping a running session.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        state = (try? c.decodeIfPresent(TrackerState.self, forKey: .state)) ?? .off
        stopReason = try? c.decodeIfPresent(StopReason.self, forKey: .stopReason)
        note = try? c.decodeIfPresent(TransitionNote.self, forKey: .note)
        sessionStart = try? c.decodeIfPresent(Int64.self, forKey: .sessionStart)
        dayOverAt = try? c.decodeIfPresent(Int64.self, forKey: .dayOverAt)
        lastMovementAt = try? c.decodeIfPresent(Int64.self, forKey: .lastMovementAt)
        anchor = try? c.decodeIfPresent(Fix.self, forKey: .anchor)
        lastUsable = try? c.decodeIfPresent(Fix.self, forKey: .lastUsable)
        outsideSince = try? c.decodeIfPresent(Int64.self, forKey: .outsideSince)
        outsideMeters = try? c.decodeIfPresent(Double.self, forKey: .outsideMeters)
        lastInside = try? c.decodeIfPresent(Fix.self, forKey: .lastInside)
        lastRecordedT = try? c.decodeIfPresent(Int64.self, forKey: .lastRecordedT)
        lastFixT = try? c.decodeIfPresent(Int64.self, forKey: .lastFixT)
        lastPingAt = try? c.decodeIfPresent(Int64.self, forKey: .lastPingAt)
        pingPending = (try? c.decodeIfPresent(Bool.self, forKey: .pingPending)) ?? false
        lowPower = (try? c.decodeIfPresent(Bool.self, forKey: .lowPower)) ?? false
        window = try? c.decodeIfPresent(GPSWindow.self, forKey: .window)
        nextWindowAt = try? c.decodeIfPresent(Int64.self, forKey: .nextWindowAt)
        probeIntervalS = try? c.decodeIfPresent(Int.self, forKey: .probeIntervalS)
        lastProbeEndedAt = try? c.decodeIfPresent(Int64.self, forKey: .lastProbeEndedAt)
        battery = try? c.decodeIfPresent(BatteryReading.self, forKey: .battery)
        lastSeenNow = try? c.decodeIfPresent(Int64.self, forKey: .lastSeenNow)
        fault = try? c.decodeIfPresent(TrackerFault.self, forKey: .fault)
        sessionResort = try? c.decodeIfPresent(TrackerResort.self, forKey: .sessionResort)
        waitingSince = try? c.decodeIfPresent(Int64.self, forKey: .waitingSince)
        nearResortId = try? c.decodeIfPresent(String.self, forKey: .nearResortId)
        fromWaiting = (try? c.decodeIfPresent(Bool.self, forKey: .fromWaiting)) ?? false
        sawLiftRide = (try? c.decodeIfPresent(Bool.self, forKey: .sawLiftRide)) ?? false
        lowestBaroAltM = try? c.decodeIfPresent(Double.self, forKey: .lowestBaroAltM)
        lowestGPSAltM = try? c.decodeIfPresent(Double.self, forKey: .lowestGPSAltM)
        dwellMs = (try? c.decodeIfPresent(Int64.self, forKey: .dwellMs)) ?? 0
        dwellCountedTo = try? c.decodeIfPresent(Int64.self, forKey: .dwellCountedTo)
        dwelled = (try? c.decodeIfPresent(Bool.self, forKey: .dwelled)) ?? false
        batteryStopOffDate = try? c.decodeIfPresent(String.self, forKey: .batteryStopOffDate)
        leftLodging = (try? c.decodeIfPresent(Bool.self, forKey: .leftLodging)) ?? false
        waitCloseAt = try? c.decodeIfPresent(Int64.self, forKey: .waitCloseAt)
        probePressure = try? c.decodeIfPresent(Double.self, forKey: .probePressure)
        probeStirred = (try? c.decodeIfPresent(Bool.self, forKey: .probeStirred)) ?? false
        quickResumed = (try? c.decodeIfPresent(Bool.self, forKey: .quickResumed)) ?? false
        endsOnLeaving = (try? c.decodeIfPresent(Bool.self, forKey: .endsOnLeaving)) ?? false
    }
}

struct TrackerMachine {
    struct Movement: Equatable {
        var meters: Double
        var speed: Double?
    }

    enum Cue: Equatable {
        /// The motion coprocessor reports walking, running, cycling or a vehicle.
        case motion
        /// iOS says the phone left the region drawn around the pause spot.
        case regionExit
        /// iOS reported a significant location change.
        case significantChange
        /// iOS says the phone entered the area drawn around a resort (Waiting: check now).
        case resortArea
    }

    /// Where a fix puts the rider: riding at a resort, inside only resorts whose setup can't be read,
    /// or nowhere to ride yet (outside every resort, or inside only ones whose day is over).
    enum Arrival: Equatable {
        case ride(TrackerResort, dayOver: Int64)
        case unreadable
        case none
    }

    private(set) var s: MachineState
    private(set) var config: TrackerConfig?
    private(set) var boundary: Boundary?
    private(set) var clock: ResortClock?
    /// Every resort's boundary plus buffer, for START and for Waiting.
    private var areas: [(resort: TrackerResort, boundary: Boundary)] = []
    var makeID: () -> String
    /// The phone's own timezone: the rider's local date while Waiting (Start anyway, 0.8.1).
    var phoneZone: TimeZone = .current
    /// Where the rider is staying (0.9.4). Kept apart from `s`, which each session starts afresh;
    /// the app saves it.
    var lodgingBook = LodgingBook()
    private var outbox: [TrackerOutput] = []
    /// Barometer readings for the last while (0.9.19). Not saved.
    private var trail = MoveRules.PressureTrail()
    /// Riding: recent fixes no worse than `record_max_accuracy_m`, for drift (0.9.19). Not saved.
    private var recent: [Fix] = []
    /// Paused: recent motion signals, for steady motion (0.9.19). Not saved.
    private var motionTimes: [Int64] = []
    /// Riding: the barometer is what counts as movement right now (for the log).
    private var baroMoving = false

    init(state: MachineState = MachineState(), config: TrackerConfig? = nil,
         makeID: @escaping () -> String = { UUID().uuidString.lowercased() }) {
        s = state
        self.makeID = makeID
        if let config { applyConfig(config) }
        useSessionResort()
    }

    // MARK: - Read-only views

    var state: TrackerState { s.state }
    /// Riding or Paused: a session at a resort.
    var isTracking: Bool { s.state == .riding || s.state == .paused }
    /// Waiting, Riding or Paused: on until STOP (or Cancel), day over or the battery stops it.
    var isActive: Bool { isTracking || s.state == .waiting }
    var tunables: Tunables? { config?.tunables }

    var effectiveIntervalMs: Int64 {
        guard let t = tunables else { return 1000 }
        // Slower off the ski area itself (0.9.3) and on low battery; the slower one wins.
        var ms = t.fixIntervalMs
        if s.offArea { ms = max(ms, t.offAreaFixInterval) }
        if s.lowPower { ms = max(ms, t.batteryLowFixIntervalMs) }
        return Int64(max(1, ms))
    }

    /// True when the fix interval is long enough to switch the GPS off between fixes.
    var sampling: Bool { effectiveIntervalMs >= Mechanics.samplingThresholdMs }

    var gpsMode: GPSMode {
        switch s.state {
        case .off, .stopped: return .off
        case .riding: return sampling ? (s.window != nil ? .high : .keepAlive) : .high
        case .paused, .waiting: return s.window != nil ? .high : .keepAlive
        }
    }

    /// The battery stop rule is off today: the rider chose Start anyway (0.8.1). It is chosen while
    /// stopped, so it carries the phone's date, and that date still counts in a session at a resort
    /// whose date differs (another timezone): Start anyway never stops again right away.
    func batteryStopOff(now: Int64) -> Bool {
        guard let d = s.batteryStopOffDate else { return false }
        return d == riderDate(now) || d == ResortClock(timeZone: phoneZone).localDate(now)
    }

    /// The rider's local date (0.8.1): the session resort's date while Riding or Paused, otherwise the
    /// phone's own (Waiting, and Off or Stopped: Start anyway is not dated by the last session's resort).
    func riderDate(_ now: Int64) -> String {
        if isTracking, let clock { return clock.localDate(now) }
        return ResortClock(timeZone: phoneZone).localDate(now)
    }

    /// Still a possible drive-by: begun from Waiting, with neither a lift ride nor the dwell yet.
    var mayBeDriveBy: Bool { s.fromWaiting && !s.sawLiftRide && !s.dwelled }

    /// When the app should call `tick` next, at the latest.
    func nextWake(now: Int64) -> Int64? {
        guard isActive, let t = tunables else { return nil }
        var c: [Int64] = []
        if let d = s.dayOverAt { c.append(d) }
        if let w = s.window { c.append(w.deadline) } else if let n = s.nextWindowAt { c.append(n) }
        // The boundary stop is due on time even if no fix arrives (contract 0.3: "when the timer reaches").
        if isTracking, let since = s.outsideSince { c.append(since + Int64(t.outsideStopS) * 1000) }
        if s.state == .riding {
            c.append((s.lastPingAt ?? now) + Int64(t.liveIntervalS) * 1000)
            c.append((s.lastMovementAt ?? now) + Int64(t.pauseAfterStillS) * 1000)
        }
        return c.min().map { max($0, now) }
    }

    mutating func drain() -> [TrackerOutput] {
        defer { outbox.removeAll() }
        return outbox
    }

    // MARK: - Config

    mutating func setConfig(_ c: TrackerConfig, now: Int64) {
        applyConfig(c)
        guard isActive, let t = tunables else { return }
        if s.state == .waiting {
            // The resorts or their closing times may have changed; a shorter check interval applies now.
            if let since = s.waitingSince, let end = waitingEnd(dayOf: since) { s.dayOverAt = capped(end, s.waitCloseAt) }
            if s.window == nil, let last = s.lastProbeEndedAt {
                let due = last + Int64(t.waitingCheck) * 1000
                s.nextWindowAt = min(s.nextWindowAt ?? due, due)
            }
            if let b = s.battery { battery(b, now: now) }
            return
        }
        if let start = s.sessionStart, let d = computeDayOver(dayOf: start) { s.dayOverAt = d }
        if s.state == .riding {
            if sampling {
                if s.window == nil && s.nextWindowAt == nil { s.nextWindowAt = now }
            } else {
                if s.window?.purpose == .sample { s.window = nil }
                s.nextWindowAt = nil
            }
        } else if s.state == .paused, let p = s.probeIntervalS {
            s.probeIntervalS = min(max(p, t.pausedCheckMin), t.pausedCheckMax)
        }
        if let b = s.battery { battery(b, now: now) }
    }

    private mutating func applyConfig(_ c: TrackerConfig) {
        config = c
        areas = c.resorts.compactMap { r in
            Boundary(geoJSON: r.boundary, bufferM: r.resort.bufferM).map { (resort: r, boundary: $0) }
        }
        if let current = s.sessionResort {
            // A fresher copy of the session resort (a retuned lifts-close, say) applies at once; a
            // config without it leaves the session as it was.
            if let fresh = c.resorts.first(where: { $0.resort.id == current.resort.id }), fresh != current {
                s.sessionResort = fresh
            }
        } else if isTracking {
            // A session from a build before 0.5.0 has no resort yet: the one it is in, else the only one.
            let here = s.lastInside ?? s.anchor
            s.sessionResort = here.flatMap { f in
                areas.filter { $0.boundary.contains(f) }
                    .min { $0.boundary.distanceOutside(f) < $1.boundary.distanceOutside(f) }?.resort
            } ?? (c.resorts.count == 1 ? c.resorts.first : nil)
        }
        useSessionResort()
    }

    /// Boundary and clock come from the session resort (none before the first START, none while Waiting).
    private mutating func useSessionResort() {
        if let r = s.sessionResort {
            clock = ResortClock(timezone: r.resort.timezone)
            boundary = Boundary(geoJSON: r.boundary, bufferM: r.resort.bufferM)
        } else {
            clock = nil
            boundary = nil
        }
    }

    private func computeDayOver(dayOf ms: Int64) -> Int64? {
        guard let clock, let r = s.sessionResort, let t = tunables else { return nil }
        return clock.dayOverAt(dayOf: ms, liftsClose: r.resort.liftsClose, afterMin: t.dayOverAfterMin)
    }

    /// A resort's day over on the local date (in its own timezone) of `ms`. Nil when its timezone or
    /// lifts-close can't be read.
    private func dayOver(_ r: TrackerResort, dayOf ms: Int64) -> Int64? {
        guard let t = tunables else { return nil }
        let c = ResortClock(timezone: r.resort.timezone)
        guard c.zoneKnown else { return nil }
        return c.dayOverAt(dayOf: ms, liftsClose: r.resort.liftsClose, afterMin: t.dayOverAfterMin)
    }

    /// Waiting ends once every resort's day over has passed (0.8.0): the latest of them, each on its
    /// own local date of `ms`. Nil when no resort's can be read.
    func waitingEnd(dayOf ms: Int64) -> Int64? {
        config?.resorts.compactMap { dayOver($0, dayOf: ms) }.max()
    }

    /// Where a fix puts the rider (0.5.0, 0.8.0): the resort whose boundary plus buffer contains the
    /// fix and whose day is not over yet; if several do, the nearest boundary. With `rough` (START),
    /// a fix worse than `outside_min_accuracy_m` only counts as outside when it is outside even
    /// counting its error; arrivals while Waiting take a good fix as it is.
    func arrival(_ fix: Fix, now: Int64, rough: Bool) -> Arrival {
        guard let t = tunables else { return .none }
        let acc = fix.acc ?? .infinity
        let slack = rough && acc > t.outsideMinAccuracyM ? acc : 0
        var best: (resort: TrackerResort, out: Double, dayOver: Int64)?
        var unreadable = false
        for a in areas {
            let out = a.boundary.distanceOutside(fix)
            guard out <= a.boundary.bufferM + slack else { continue }
            guard let d = dayOver(a.resort, dayOf: now) else {
                unreadable = true
                continue
            }
            guard now < d else { continue }  // its day is over: wait for another resort
            if best == nil || out < best!.out { best = (a.resort, out, d) }
        }
        if let best { return .ride(best.resort, dayOver: best.dayOver) }
        return unreadable ? .unreadable : .none
    }

    /// A rough-fix START (0.8.5): the fix is not a good one and its center is outside the resort's
    /// boundary plus buffer, so only its error puts the rider inside.
    func insideOnlyByItsError(_ fix: Fix, _ r: TrackerResort) -> Bool {
        guard let t = tunables, (fix.acc ?? .infinity) > t.outsideMinAccuracyM,
              let b = Boundary(geoJSON: r.boundary, bufferM: r.resort.bufferM) else { return false }
        return b.distanceOutside(fix) > b.bufferM
    }

    // MARK: - START and STOP

    /// Everything START needs before a location fix. Nil means "go find a fix". Where the rider is,
    /// and with it which resort's rules apply, is settled once the fix comes (or doesn't).
    func precheck(now: Int64) -> StartRefusal? {
        if isActive { return .alreadyTracking }
        guard let c = config else { return .noConfig }
        if c.resorts.isEmpty { return .noResorts }
        if let b = s.battery, !b.charging, let lvl = b.level, lvl <= c.tunables.batteryStopPct, !batteryStopOff(now: now) {
            return .batteryLow(pct: lvl)
        }
        guard let end = waitingEnd(dayOf: now) else { return .badConfig }
        if now >= end { return .dayOver(at: end) }
        return nil
    }

    /// START with the fix the app found, or nil when none came in time. Returns why not, or nil when
    /// the tracker is on: Riding inside a resort, else Waiting for one (0.8.0). An `auto` start
    /// (0.8.6: a resort geofence did it, not a tap) inside a resort counts as begun from Waiting, as a
    /// rough-fix START does, so a pass on a nearby road stays a drive-by.
    @discardableResult
    mutating func start(fix: Fix?, now: Int64, auto: Bool = false) -> StartRefusal? {
        if let r = precheck(now: now) { return r }
        if let fix { noteLodging(fix, now: now) }
        if let fix {
            switch arrival(fix, now: now, rough: true) {
            case .ride(let resort, let dayOver):
                let rough = insideOnlyByItsError(fix, resort) || auto
                if rough {
                    // 0.8.5: a rough-fix START may be a car driving past, so it counts as begun from
                    // Waiting. Its waiting ping goes first and alone, the usual start of riding after it.
                    emit(.log(auto ? "Auto start at \(resort.resort.name): recording as if arriving from waiting"
                                   : "START on a ±\(Int(fix.acc ?? -1)) m fix that may be inside \(resort.resort.name): "
                                   + "recording as if arriving from waiting"))
                    emit(.leadPing(LivePing(t: now, batt: min(100, max(0, s.battery?.level ?? 100)), state: .waiting,
                                            lowPower: lowPower(for: s.battery))))
                }
                beginRiding(resort, dayOver: dayOver, fix: fix, now: now, kind: .started, fromWaiting: rough)
                return nil
            case .unreadable:
                return .badConfig
            case .none:
                break
            }
        }
        enterWaiting(now: now, kind: .waiting)
        if auto, s.state == .waiting { s.endsOnLeaving = true }
        if fix == nil, s.state == .waiting {
            // No fix in time (slow GPS at the lift, say): the first check runs now, not a full
            // waiting_check_s later, so the first run isn't missed. A fix clearly outside keeps the gap.
            emit(.log("no fix at START: looking again now"))
            openWindow(.check, now: now)
        }
        return nil
    }

    /// STOP while Riding or Paused, Cancel while Waiting.
    mutating func stop(now: Int64) {
        guard isActive else { return }
        sanitizeClock(now)
        enterStopped(.user, now: now, at: now)
    }

    /// Auto start on (0.8.6): right after the boundary rule stopped a day, wait for the rider to head
    /// back up, since the region around the resort won't fire again while the phone is still inside
    /// it. Not once every resort's day is over. True when it is Waiting now.
    @discardableResult
    mutating func waitAfterLeaving(now: Int64) -> Bool {
        // 0.9.19: only until the left resort's lifts close, not until every resort's day is over.
        let closeAt = leftWaitEnd(now: now)
        guard s.state == .stopped, s.stopReason == .boundary, let all = waitingEnd(dayOf: now),
              min(all, closeAt ?? all) > now else { return false }
        emit(.log("left \(s.sessionResort?.resort.name ?? "the resort") with auto start on: waiting for the way back up"))
        enterWaiting(now: now, kind: .waiting, closeAt: closeAt)
        s.endsOnLeaving = true
        return true
    }

    /// Waiting after leaving the session resort (0.9.19) ends at its lifts close plus
    /// `wait_after_close_min`, on the session's day; nil when that can't be read.
    func leftWaitEnd(now: Int64) -> Int64? {
        guard let clock, let r = s.sessionResort, let t = tunables else { return nil }
        return clock.dayOverAt(dayOf: s.sessionStart ?? now, liftsClose: r.resort.liftsClose, afterMin: t.waitAfterClose)
    }

    /// Start anyway (0.8.1), after a battery stop or a START refused for battery: the battery stop
    /// rule is off until the rider's local day ends. The saver still applies. Call before START.
    mutating func allowLowBattery(now: Int64) {
        let date = riderDate(now)
        s.batteryStopOffDate = date
        emit(.log("Start anyway: no battery stop for the rest of \(date)"))
    }

    // MARK: - Inputs

    mutating func fix(_ f: Fix, now: Int64) {
        guard isActive, let t = tunables else { return }
        sanitizeClock(now)
        if let last = s.lastFixT, f.t <= last { return }
        if now - f.t > Mechanics.maxFixAgeMs { return }
        s.lastFixT = f.t
        if s.state == .waiting {
            waitingFix(f, now: now)
            return
        }
        guard let b = boundary else { return }
        if dayOverCheck(now) { return }
        countDwell(now)

        let dOut = b.distanceOutside(f)
        let inside = dOut <= b.bufferM
        let acc = f.acc ?? .infinity
        if inside { noteClimb(f) }
        // Boundary rule: only fixes with good accuracy count, one way or the other.
        if acc <= t.outsideMinAccuracyM {
            if inside {
                s.outsideSince = nil
                s.outsideMeters = nil
            } else {
                let since = s.outsideSince ?? f.t
                s.outsideSince = since
                s.outsideMeters = dOut - b.bufferM
                if f.t - since >= Int64(t.outsideStopS) * 1000 {
                    outsideRuleMet(now: now, meters: dOut - b.bufferM)
                    return
                }
            }
        }
        updateOffArea(f, beyondBoundary: dOut, now: now)
        switch s.state {
        case .riding: ridingFix(f, inside: inside, now: now)
        case .paused: pausedFix(f, now: now)
        default: break
        }
    }

    mutating func cue(_ c: Cue, now: Int64) {
        guard isActive, let t = tunables else { return }
        sanitizeClock(now)
        switch s.state {
        case .waiting:
            if c == .resortArea {
                emit(.log("entered the area around a resort"))
                earlyCheck(now)
            }
        case .riding:
            if c == .motion { s.lastMovementAt = max(s.lastMovementAt ?? now, now) }
        case .paused:
            guard c != .resortArea else { return }
            if c == .motion {
                // Steady motion (0.9.19): in a young pause, enough signals close together resume Riding.
                motionTimes.append(now)
                motionTimes.removeAll { $0 < now - Int64(t.quickResumeMotionWindow) * 1000 }
                if quickResumeOK(now: now),
                   MoveRules.steadyMotion(motionTimes, now: now, n: t.quickResumeMotionCount,
                                          withinMs: Int64(t.quickResumeMotionWindow) * 1000) {
                    motionTimes.removeAll()
                    quickResume(now: now, why: "\(t.quickResumeMotionCount) motion signals in \(t.quickResumeMotionWindow) s")
                    return
                }
            } else {
                // The phone left the pause spot by iOS's own reckoning: look often again. A motion
                // signal alone leaves the gap alone (0.9.19): fidgeting keeps it doubling.
                s.probeIntervalS = t.pausedCheckMin
            }
            guard s.window == nil else { return }
            // Motion checks are spaced at least half of paused_check_min_s apart (15 s by default).
            let earliest = c == .motion ? (s.lastProbeEndedAt ?? 0) + Int64(t.pausedCheckMin) * 500 : now
            if now >= earliest {
                openWindow(.probe, now: now)
            } else {
                s.nextWindowAt = min(s.nextWindowAt ?? earliest, earliest)
            }
        default:
            break
        }
    }

    /// A barometer reading in hPa taken at `at` (0.9.19). While Riding a change of
    /// `pressure_move_hpa` over `move_drift_window_s` counts as movement (a gondola with poor fixes);
    /// while Paused a change since the last check starts one at once, and in a young pause resumes
    /// Riding. True when the app should act on the outputs (a check opened, a state changed).
    @discardableResult
    mutating func pressure(_ hPa: Double, at: Int64, now: Int64) -> Bool {
        guard hPa > 0, hPa.isFinite else { return false }
        trail.add(at, hPa)
        guard isTracking, let t = tunables else { return false }
        switch s.state {
        case .riding:
            let moved = (trail.change(Int64(t.moveDriftWindow) * 1000) ?? 0) >= t.pressureMove
            if moved != baroMoving {
                baroMoving = moved
                emit(.log(moved ? "barometer moving: counts as moving" : "barometer steady"))
            }
            if moved { s.lastMovementAt = max(s.lastMovementAt ?? now, now) }
            return false
        case .paused:
            guard let cur = trail.now else { return false }
            guard let ref = s.probePressure else {
                s.probePressure = cur
                return false
            }
            guard abs(cur - ref) >= t.pressureMove else { return false }
            if quickResumeOK(now: now) {
                quickResume(now: now, why: String(format: "the barometer moved %.1f hPa", cur - ref))
                return true
            }
            guard s.window == nil else { return false }
            emit(.log("barometer moved while paused: checking now"))
            openWindow(.probe, now: now)
            return true
        default:
            return false
        }
    }

    /// A pause young enough (`quick_resume_s`) to resume without a fix, and the last resume was not
    /// such a one (0.9.19).
    private func quickResumeOK(now: Int64) -> Bool {
        guard s.state == .paused, let t = tunables, t.quickResume > 0, !s.quickResumed,
              s.note?.kind == .still, let since = s.note?.t else { return false }
        return now - since <= Int64(t.quickResume) * 1000
    }

    private mutating func quickResume(now: Int64, why: String) {
        let prev = s.state
        emit(.log("quick resume: \(why)"))
        s.state = .riding
        s.window = nil
        s.nextWindowAt = nil
        s.probeIntervalS = nil
        s.lastProbeEndedAt = nil
        s.lastMovementAt = now
        s.quickResumed = true
        s.probeStirred = false
        recent.removeAll()
        s.note = TransitionNote(kind: .moved, t: now)
        emit(.transition(from: prev, to: .riding, note: s.note!))
        emit(.event(stateEvent(t: now)))
        sendPing(now)
        if sampling { s.nextWindowAt = now }
    }

    mutating func battery(_ b: BatteryReading, now: Int64) {
        s.battery = b
        guard isActive, let t = tunables else { return }
        sanitizeClock(now)
        if !b.charging, let lvl = b.level, lvl <= t.batteryStopPct, !batteryStopOff(now: now) {
            enterStopped(.lowBattery, now: now, at: now)
            return
        }
        let low = lowPower(for: b)
        guard low != s.lowPower else { return }
        s.lowPower = low
        emit(.lowPowerChanged(low))
        // Waiting goes by live ping only (0.8.0).
        if s.state != .waiting { emit(.event(stateEvent(t: now))) }
        applyRate(now: now)
        sendPing(now)
    }

    /// Riding: GPS windows when the fix interval is long enough to sample, else continuous.
    private mutating func applyRate(now: Int64) {
        guard s.state == .riding else { return }
        if sampling {
            if s.window?.purpose != .sample { openWindow(.sample, now: now) }
        } else {
            if s.window?.purpose == .sample { s.window = nil }
            s.nextWindowAt = nil
        }
    }

    /// Contract 0.9.3: nobody rides in the village, the parking lot or on the
    /// road in, all inside the buffer but outside the boundary itself. A good
    /// fix clearly off the ski area (past the boundary by more than its own
    /// accuracy) slows GPS to off_area_fix_interval_ms; any fix back inside
    /// the boundary brings it back to full rate.
    private mutating func updateOffArea(_ f: Fix, beyondBoundary: Double, now: Int64) {
        guard let t = tunables else { return }
        let acc = f.acc ?? .infinity
        let was = s.offArea
        let off = was ? beyondBoundary > 0 : (acc <= t.outsideMinAccuracyM && beyondBoundary > max(acc, Mechanics.offAreaMinM))
        guard off != was else { return }
        s.offArea = off
        emit(.log(off ? "off the ski area, \(Int(beyondBoundary)) m past its edge: GPS every \(t.offAreaFixInterval / 1000) s" : "back on the ski area: GPS at full rate"))
        applyRate(now: now)
    }

    mutating func tick(now: Int64) {
        guard isActive, let t = tunables else { return }
        sanitizeClock(now)
        if s.state == .waiting {
            waitingTick(now)
            return
        }
        if dayOverCheck(now) { return }
        countDwell(now)
        // The outside timer stops tracking when it runs out, fix or no fix (also while Paused).
        if let since = s.outsideSince, now - since >= Int64(t.outsideStopS) * 1000 {
            outsideRuleMet(now: now, meters: s.outsideMeters)
            return
        }
        if let w = s.window, now >= w.deadline {
            switch w.purpose {
            case .probe:
                finishProbe(w.best, now: now)
            case .sample:
                if let best = w.best { record(best) }
                closeSampleWindow(now: now)
            case .check:
                s.window = nil  // a waiting check left over from before arriving
            }
        }
        switch s.state {
        case .riding:
            checkStill(now)
            guard s.state == .riding else { return }
            if sampling, s.window == nil, let n = s.nextWindowAt, now >= n { openWindow(.sample, now: now) }
            maybePing(now)
        case .paused:
            if s.window == nil, let n = s.nextWindowAt, now >= n { openWindow(.probe, now: now) }
        default:
            break
        }
    }

    /// After the app was relaunched (by iOS or by the rider) with the tracker still on.
    mutating func restore(now: Int64) {
        guard isActive, let t = tunables else { return }
        sanitizeClock(now)
        s.window = nil
        if s.state == .waiting {
            if let d = s.dayOverAt, now >= d {
                enterStopped(.dayOver, now: now, at: d)
                return
            }
            // The app was gone for a while: look now.
            s.nearResortId = nil
            openWindow(.check, now: now)
            return
        }
        // The time the app was gone counts toward the dwell as the outside timer stood (0.8.5).
        countDwell(now)
        s.outsideSince = nil
        s.outsideMeters = nil
        if dayOverCheck(now) { return }
        switch s.state {
        case .riding:
            s.lastMovementAt = now
            s.lastPingAt = nil
            if sampling { openWindow(.sample, now: now) } else { s.nextWindowAt = nil }
        case .paused:
            s.probeIntervalS = t.pausedCheckMin
            openWindow(.probe, now: now)
        default:
            break
        }
    }

    /// The phone can or can't record right now (location off, no permission, approximate only,
    /// background restricted, app closed). A new fault goes out once on a `state` event, then on
    /// every ping while it lasts; clearing it sends a ping without it (contract `TrackerFault`).
    /// While Waiting it goes on pings only.
    mutating func setFault(_ f: TrackerFault?, now: Int64) {
        guard f != s.fault else { return }
        s.fault = f
        guard isActive else { return }
        sanitizeClock(now)
        if let f {
            emit(.log("can't record: \(f.rawValue)"))
            if s.state != .waiting { emit(.event(stateEvent(t: now, fault: f))) }
        } else {
            emit(.log("can record again"))
        }
        sendPing(now)
    }

    /// A fresh ping for the current state, used to resend a state change that failed to go out.
    func currentPing(now: Int64) -> LivePing? {
        guard s.state != .off else { return nil }
        let p = makePing(now: now)
        if p.state == .riding && p.fix == nil { return nil }
        return p
    }

    // MARK: - Waiting (0.8.0)

    private mutating func enterWaiting(now: Int64, kind: TransitionNote.Kind, meters: Double? = nil, closeAt: Int64? = nil) {
        guard let t = tunables else { return }
        let prev = s.state
        let left = s.sessionResort
        var n = MachineState()
        n.battery = s.battery
        n.batteryStopOffDate = s.batteryStopOffDate
        if isActive { n.fault = s.fault }
        n.state = .waiting
        n.waitingSince = now
        n.waitCloseAt = closeAt
        n.dayOverAt = capped(waitingEnd(dayOf: now) ?? s.dayOverAt, closeAt)
        n.lowPower = lowPower(for: s.battery)
        n.lastProbeEndedAt = now
        n.nextWindowAt = now + Int64(t.waitingCheck) * 1000
        n.lastSeenNow = now
        n.note = TransitionNote(kind: kind, t: now, meters: meters)
        s = n
        useSessionResort()
        emit(.transition(from: prev, to: .waiting, note: n.note!))
        if kind == .droveBy {
            // 0.8.1: a state event like any state change. It names the resort just left so the
            // server can set that stretch aside; the ping after it names none, as while Waiting.
            emit(.event(EventIn(id: makeID(), t: now, type: "state", state: .waiting, lowPower: s.lowPower,
                                resortId: left?.resort.id)))
        }
        sendPing(now)
        if kind == .droveBy { emit(.leftResort(left)) }
    }

    private func capped(_ end: Int64?, _ closeAt: Int64?) -> Int64? {
        guard let closeAt else { return end }
        return end.map { min($0, closeAt) } ?? closeAt
    }

    private mutating func waitingTick(_ now: Int64) {
        if let d = s.dayOverAt, now >= d {
            enterStopped(.dayOver, now: now, at: d)
            return
        }
        if let w = s.window, now >= w.deadline {
            finishCheck(w.purpose == .check ? w.best : nil, now: now)
            guard s.state == .waiting else { return }
        }
        if s.window == nil, let n = s.nextWindowAt, now >= n { openWindow(.check, now: now) }
    }

    private mutating func waitingFix(_ f: Fix, now: Int64) {
        guard let t = tunables else { return }
        let acc = f.acc ?? .infinity
        if var w = s.window, w.purpose == .check {
            guard f.t >= w.openedAt else { return }
            // A fix this sharp ends the check early; the best one so far decides at its deadline.
            if acc <= t.goodFixAccuracy {
                finishCheck(f, now: now)
            } else if acc < (w.best?.acc ?? .infinity) {
                w.best = f
                s.window = w
            }
            return
        }
        // Between checks: the phone's own coarse fixes. A good one (no worse than
        // outside_min_accuracy_m, 0.8.5) inside a resort is an arrival like a check's; a rougher one
        // that may be inside works like a geofence and asks for a check.
        if acc <= t.outsideMinAccuracyM, case .ride(let resort, let dayOver) = arrival(f, now: now, rough: false) {
            beginRiding(resort, dayOver: dayOver, fix: f, now: now, kind: .arrived, fromWaiting: true)
            return
        }
        let near = acc <= t.recordMaxAccuracy ? nearResort(f, now: now) : nil
        guard near != s.nearResortId else { return }
        s.nearResortId = near
        if let near {
            emit(.log("near \(config?.resorts.first { $0.resort.id == near }?.resort.name ?? "a resort") (±\(Int(acc)) m)"))
            earlyCheck(now)
        }
    }

    /// The open resort a rough fix may be inside of, counting its error.
    private func nearResort(_ f: Fix, now: Int64) -> String? {
        let slack = f.acc ?? .infinity
        for a in areas where a.boundary.distanceOutside(f) <= a.boundary.bufferM + slack {
            if let d = dayOver(a.resort, dayOf: now), now < d { return a.resort.resort.id }
        }
        return nil
    }

    /// A geofence or a rough fix says a resort is near: check now, but at most once per half
    /// `waiting_check_s`, so a phone parked at a resort's edge can't keep the GPS on.
    private mutating func earlyCheck(_ now: Int64) {
        guard let t = tunables, s.state == .waiting, s.window == nil else { return }
        let earliest = (s.lastProbeEndedAt ?? 0) + Int64(t.waitingCheck) * 500
        if now >= earliest {
            openWindow(.check, now: now)
        } else {
            s.nextWindowAt = min(s.nextWindowAt ?? earliest, earliest)
        }
    }

    private mutating func finishCheck(_ f: Fix?, now: Int64) {
        guard let t = tunables else { return }
        s.window = nil
        s.lastProbeEndedAt = now
        s.nextWindowAt = now + Int64(t.waitingCheck) * 1000
        // A good fix (no worse than outside_min_accuracy_m, 0.8.5) inside an open resort arrives.
        if let f, (f.acc ?? .infinity) <= t.outsideMinAccuracyM {
            switch arrival(f, now: now, rough: false) {
            case .ride(let resort, let dayOver):
                beginRiding(resort, dayOver: dayOver, fix: f, now: now, kind: .arrived, fromWaiting: true)
                return
            case .unreadable:
                emit(.log("at a resort whose setup can't be read; still waiting"))
            case .none:
                break
            }
        }
        var far: FarReport?
        if let f {
            noteLodging(f, now: now)
            if let d = lodgingBook.meters(lat: f.lat, lon: f.lon) {
                if d > t.lodgingRadius {
                    s.leftLodging = true
                } else if s.leftLodging {
                    // Back where they're staying (0.9.4): done for the day.
                    emit(.log("waiting check: back at the lodging"))
                    enterStopped(.dayOver, now: now, at: now, backHome: true)
                    return
                }
            }
            // Clear of every resort's region by more than the fix's own error: as its exit would, the wait ends.
            if s.endsOnLeaving, let cfg = config, let acc = f.acc, acc <= t.awayMaxAccuracy,
               AutoStartRules.near(cfg, lat: f.lat, lon: f.lon, slack: acc) == nil {
                emit(.log("waiting check: left the area around every resort"))
                enterStopped(.user, now: now, at: now)
                return
            }
            if let n = nearestOpen(lat: f.lat, lon: f.lon, now: now) {
                far = FarReport(t: f.t, resortId: n.resort.resort.id, resortM: n.meters,
                                lodgingM: lodgingBook.meters(lat: f.lat, lon: f.lon))
            }
        }
        let seen = f.map { "±\(Int($0.acc ?? -1)) m fix" } ?? "no good fix"
        emit(.log("waiting check: \(seen), not at an open resort; next in \(t.waitingCheck) s"))
        // A live ping after each check, so the map knows the phone is alive (0.8.0), with how far
        // the nearest open resort is (0.9.4).
        sendPing(now, far: far)
    }

    // MARK: - Lodging and distances (0.9.4)

    /// The first good location of the phone's local day judges the lodging.
    mutating func noteLodging(_ f: Fix, now: Int64) {
        guard let t = tunables else { return }
        let date = ResortClock(timeZone: phoneZone).localDate(f.t)
        if lodgingBook.consider(lat: f.lat, lon: f.lon, acc: f.acc, t: f.t, date: date,
                                outsideEveryResort: outsideEveryResort(lat: f.lat, lon: f.lon), radius: t.lodgingRadius) {
            emit(.log("lodging learned (±\(Int(f.acc ?? -1)) m)"))
        }
    }

    func outsideEveryResort(lat: Double, lon: Double) -> Bool {
        !areas.contains { $0.boundary.contains(lat: lat, lon: lon) }
    }

    /// The nearest resort whose day is not over, and meters past its boundary plus buffer.
    func nearestOpen(lat: Double, lon: Double, now: Int64) -> (resort: TrackerResort, meters: Double)? {
        var best: (resort: TrackerResort, meters: Double)?
        for a in areas {
            guard let d = dayOver(a.resort, dayOf: now), now < d else { continue }
            let m = max(0, a.boundary.distanceOutside(lat: lat, lon: lon) - a.boundary.bufferM)
            if best == nil || m < best!.meters { best = (a.resort, m) }
        }
        return best
    }

    // MARK: - Riding

    private mutating func beginRiding(_ resort: TrackerResort, dayOver: Int64, fix: Fix, now: Int64,
                                      kind: TransitionNote.Kind, fromWaiting: Bool) {
        guard let t = tunables, let b = Boundary(geoJSON: resort.boundary, bufferM: resort.resort.bufferM) else { return }
        let prev = s.state
        let acc = fix.acc ?? .infinity
        var n = MachineState()
        n.battery = s.battery
        n.batteryStopOffDate = s.batteryStopOffDate
        if prev == .waiting { n.fault = s.fault }
        n.state = .riding
        n.sessionResort = resort
        n.sessionStart = now
        n.dayOverAt = dayOver
        n.fromWaiting = fromWaiting
        n.dwellCountedTo = now
        n.lastMovementAt = now
        n.anchor = acc <= t.outsideMinAccuracyM ? fix : nil
        n.lastUsable = n.anchor
        n.lastFixT = fix.t
        n.lastSeenNow = now
        n.lowPower = lowPower(for: s.battery)
        n.note = TransitionNote(kind: kind, t: now)
        s = n
        useSessionResort()
        emit(.transition(from: prev, to: .riding, note: n.note!))
        emit(.event(stateEvent(t: now)))
        let inside = b.distanceOutside(fix) <= b.bufferM
        if inside && acc <= t.recordMaxAccuracy { record(fix) }
        if inside { noteClimb(fix) }
        sendPing(now)
        if sampling { s.nextWindowAt = now + effectiveIntervalMs - Mechanics.sampleLeadMs }
    }

    private mutating func ridingFix(_ f: Fix, inside: Bool, now: Int64) {
        guard let t = tunables else { return }
        let acc = f.acc ?? .infinity
        let recordable = inside && acc <= t.recordMaxAccuracy
        if sampling {
            if var w = s.window, w.purpose == .sample, f.t >= w.openedAt {
                if acc <= t.goodFixAccuracy {
                    // A good fix ends the window either way; it is only kept when inside.
                    if recordable { record(f) }
                    closeSampleWindow(now: now)
                } else if recordable && acc < (w.best?.acc ?? .infinity) {
                    w.best = f
                    s.window = w
                }
            }
        } else if recordable {
            let due = s.lastRecordedT.map { f.t - $0 >= effectiveIntervalMs - Mechanics.recordToleranceMs } ?? true
            if due { record(f) }
        }
        var movedNow = false
        if acc <= t.outsideMinAccuracyM {
            if let a = s.anchor {
                if movement(from: a, to: f) != nil {
                    s.anchor = f
                    movedNow = true
                }
            } else {
                s.anchor = f
            }
            s.lastUsable = f
        }
        // Rough fixes count too, by their drift over `move_drift_window_s` (0.9.19).
        let windowMs = Int64(t.moveDriftWindow) * 1000
        if acc <= t.recordMaxAccuracy {
            recent.append(f)
            recent.removeAll { $0.t <= f.t - windowMs }
        }
        // Only on rough fixes: good ones have the rule above, and drift would hold a stop up by half the window.
        if !movedNow, acc > t.outsideMinAccuracyM, let d = MoveRules.drift(recent, windowMs: windowMs, sigmas: t.moveDriftSigma,
                                              floorM: t.moveRadius, maxAccM: t.recordMaxAccuracy) {
            if now - (s.lastMovementAt ?? 0) > 10_000 { emit(.log("rough fixes drifted \(Int(d)) m: counts as moving")) }
            movedNow = true
        }
        if movedNow {
            s.lastMovementAt = max(s.lastMovementAt ?? now, now)
            s.quickResumed = false
        }
        maybePing(now)
        checkStill(now)
    }

    private mutating func checkStill(_ now: Int64) {
        guard s.state == .riding, let t = tunables else { return }
        let last = s.lastMovementAt ?? s.sessionStart ?? now
        let still = now - last
        if still >= Int64(t.pauseAfterStillS) * 1000 { enterPaused(now: now, stillMs: still) }
    }

    private mutating func closeSampleWindow(now: Int64) {
        s.window = nil
        s.nextWindowAt = now + max(0, effectiveIntervalMs - Mechanics.sampleLeadMs)
    }

    // MARK: - Drive-by (0.8.1)

    /// Air pressure (hPa) to altitude (m) in the standard atmosphere. Only differences are used.
    static func pressureAltitude(_ hPa: Double) -> Double {
        44_330.77 * (1 - pow(hPa / 1013.25, 0.190263))
    }

    /// The first lift ride, for a session begun from Waiting: a good fix (no worse than
    /// `outside_min_accuracy_m`, 0.8.5) inside boundary plus buffer at least `drive_by_climb_m` above
    /// the session's lowest good inside fix, by barometer where the fix has a reading, else by GPS.
    /// Only inside fixes count: roads climb away from resorts too.
    private mutating func noteClimb(_ f: Fix) {
        guard mayBeDriveBy, let t = tunables, (f.acc ?? .infinity) <= t.outsideMinAccuracyM else { return }
        let baro = f.p.flatMap { $0 > 0 && $0.isFinite ? TrackerMachine.pressureAltitude($0) : nil }
        let gps = f.alt.flatMap { $0.isFinite ? $0 : nil }
        var climb: Double?
        if let baro {
            if let low = s.lowestBaroAltM { climb = baro - low }
        } else if let gps, let low = s.lowestGPSAltM {
            climb = gps - low
        }
        if let baro { s.lowestBaroAltM = min(s.lowestBaroAltM ?? baro, baro) }
        if let gps { s.lowestGPSAltM = min(s.lowestGPSAltM ?? gps, gps) }
        if let climb, climb >= t.driveByClimb {
            s.sawLiftRide = true
            emit(.log("first lift ride: \(Int(climb)) m up by \(baro != nil ? "barometer" : "GPS"); leaving the resort now ends the day"))
        }
    }

    /// The dwell (0.8.5): a session begun from Waiting also counts as real once it has spent
    /// `drive_by_dwell_s` in its resort, Riding and Paused added up, counting the time the outside
    /// timer is not running (days that never climb far: a magic carpet, a beginner lift). Called on
    /// each fix and tick before the outside timer can change, so the time since the last call goes
    /// by the timer as it stood.
    private mutating func countDwell(_ now: Int64) {
        guard isTracking, mayBeDriveBy, let t = tunables else { return }
        // A session saved by a build before 0.8.5 counts from its start: a real day stays a day.
        if s.outsideSince == nil, let from = s.dwellCountedTo ?? s.sessionStart { s.dwellMs += max(0, now - from) }
        s.dwellCountedTo = now
        if s.dwellMs >= Int64(t.driveByDwell) * 1000 {
            s.dwelled = true
            emit(.log("\(s.dwellMs / 60_000) min at \(s.sessionResort?.resort.name ?? "the resort"); leaving it now ends the day"))
        }
    }

    /// Outside boundary plus buffer for `outside_stop_s`: stop, or for a drive-by, wait again.
    private mutating func outsideRuleMet(now: Int64, meters: Double?) {
        if mayBeDriveBy {
            emit(.log("left \(s.sessionResort?.resort.name ?? "the resort") before a lift ride, "
                      + "\(s.dwellMs / 60_000) min there: waiting again"))
            let closeAt = leftWaitEnd(now: now)
            if let closeAt, closeAt <= now {
                emit(.log("left \(s.sessionResort?.resort.name ?? "the resort") after its lifts closed: not waiting for another resort"))
                enterStopped(.dayOver, now: now, at: now)
                return
            }
            enterWaiting(now: now, kind: .droveBy, meters: meters, closeAt: closeAt)
        } else {
            enterStopped(.boundary, now: now, at: now, meters: meters)
        }
    }

    // MARK: - Paused

    private mutating func enterPaused(now: Int64, stillMs: Int64) {
        guard let t = tunables else { return }
        let prev = s.state
        s.state = .paused
        if let u = s.lastUsable { s.anchor = u }
        s.window = nil
        s.probeIntervalS = t.pausedCheckMin
        s.nextWindowAt = now + Int64(t.pausedCheckMin) * 1000
        s.lastProbeEndedAt = now
        s.probePressure = trail.now
        s.probeStirred = false
        motionTimes.removeAll()
        baroMoving = false
        s.note = TransitionNote(kind: .still, t: now, seconds: Int(stillMs / 1000))
        emit(.transition(from: prev, to: .paused, note: s.note!))
        emit(.event(stateEvent(t: now)))
        sendPing(now)
    }

    private mutating func pausedFix(_ f: Fix, now: Int64) {
        guard let t = tunables, var w = s.window, w.purpose == .probe, f.t >= w.openedAt else { return }
        let acc = f.acc ?? .infinity
        // 0.9.19: farther from the pause spot than the fix's own accuracy is a real move, not fidgeting.
        if acc <= t.outsideMinAccuracyM, let a = s.anchor, Geo.distance(a, f) > acc { s.probeStirred = true }
        if acc <= t.goodFixAccuracy {
            finishProbe(f, now: now)
        } else if acc <= t.outsideMinAccuracyM, acc < (w.best?.acc ?? .infinity) {
            w.best = f
            s.window = w
        }
    }

    private mutating func finishProbe(_ f: Fix?, now: Int64) {
        guard let t = tunables else { return }
        s.window = nil
        s.lastProbeEndedAt = now
        if let f {
            if let a = s.anchor, let ev = movement(from: a, to: f) {
                resumeRiding(f, evidence: ev, now: now)
                return
            }
            if s.anchor == nil { s.anchor = f }
            s.lastUsable = f
            // The check's own fix is the freshest position: it rides along on the paused ping
            // when it is inside and accurate enough to send (never a position from outside).
            if let b = boundary, b.contains(f), (f.acc ?? .infinity) <= t.recordMaxAccuracy,
               f.t > (s.lastInside?.t ?? 0) {
                s.lastInside = f
            }
        }
        let cur = s.probeIntervalS ?? t.pausedCheckMin
        // 0.9.19: back to the minimum only for a real move or the barometer; fidgeting keeps doubling.
        let pNow = trail.now
        let climbing = pNow.flatMap { p in s.probePressure.map { abs(p - $0) >= t.pressureMove } } ?? false
        let stirred = s.probeStirred || climbing
        let next = stirred ? t.pausedCheckMin : min(max(cur * 2, t.pausedCheckMin), t.pausedCheckMax)
        s.probeIntervalS = next
        s.nextWindowAt = now + Int64(next) * 1000
        s.probeStirred = false
        if let pNow { s.probePressure = pNow }
        let seen = f.map { "±\(Int($0.acc ?? -1)) m fix" } ?? "no good fix"
        emit(.log("GPS check: \(seen), no movement\(climbing ? ", barometer moved" : stirred ? ", moved a little" : ""); next in \(next) s"))
        // Contract 0.3.0: a live ping after each check, so the map knows the phone is alive.
        sendPing(now)
    }

    private mutating func resumeRiding(_ f: Fix, evidence: Movement, now: Int64) {
        guard let t = tunables, let b = boundary else { return }
        let prev = s.state
        s.state = .riding
        s.window = nil
        s.nextWindowAt = nil
        s.probeIntervalS = nil
        s.lastProbeEndedAt = nil
        s.lastMovementAt = now
        s.anchor = f
        s.lastUsable = f
        s.quickResumed = false
        s.probeStirred = false
        recent.removeAll()
        s.note = TransitionNote(kind: .moved, t: now, meters: evidence.meters, speed: evidence.speed)
        emit(.transition(from: prev, to: .riding, note: s.note!))
        emit(.event(stateEvent(t: now)))
        if b.contains(f) && (f.acc ?? .infinity) <= t.recordMaxAccuracy { record(f) }
        sendPing(now)
        if sampling { s.nextWindowAt = now + effectiveIntervalMs - Mechanics.sampleLeadMs }
    }

    /// The movement rule, shared by Riding (stillness timer) and Paused (GPS checks).
    func movement(from a: Fix, to f: Fix) -> Movement? {
        guard let t = tunables else { return nil }
        let d = Geo.distance(a, f)
        let threshold = max(t.moveRadius, (a.acc ?? 0) + (f.acc ?? 0))
        if d > threshold { return Movement(meters: d, speed: nil) }
        if let v = f.spd, v >= t.moveSpeed, let va = f.spdAcc, va >= 0, va <= v / 2,
           (f.acc ?? .infinity) <= t.goodFixAccuracy {
            return Movement(meters: d, speed: v)
        }
        return nil
    }

    // MARK: - Stopped

    private mutating func dayOverCheck(_ now: Int64) -> Bool {
        guard let d = s.dayOverAt, now >= d else { return false }
        enterStopped(.dayOver, now: now, at: d)
        return true
    }

    private mutating func enterStopped(_ r: StopReason, now: Int64, at: Int64, meters: Double? = nil,
                                       backHome: Bool = false) {
        let prev = s.state
        s.state = .stopped
        s.stopReason = r
        s.window = nil
        s.nextWindowAt = nil
        s.probeIntervalS = nil
        s.pingPending = false
        s.nearResortId = nil
        s.fault = nil  // a stopped tracker is not "unable to record"
        let kind: TransitionNote.Kind
        switch r {
        case .boundary: kind = .boundary
        case .dayOver: kind = .dayOver
        case .user: kind = .userStop
        case .lowBattery: kind = .lowBattery
        }
        s.note = TransitionNote(kind: kind, t: at, meters: meters,
                                battery: r == .lowBattery ? s.battery?.level : nil)
        emit(.transition(from: prev, to: .stopped, note: s.note!))
        // Waiting goes by live ping only (0.8.0): ending it sends the stopped ping, no state event.
        if prev != .waiting { emit(.event(stateEvent(t: at))) }
        sendPing(now, backHome: backHome)
        // Back at the lodging (0.9.4): nothing new for the rider to see.
        if backHome { emit(.backAtLodging) }
        if r != .user && !backHome { emit(.notifyStop(r, at: at)) }
        if r == .boundary { emit(.leftResort(s.sessionResort)) }
    }

    // MARK: - Helpers

    func lowPower(for b: BatteryReading?) -> Bool {
        guard let t = tunables, let b, !b.charging, let lvl = b.level else { return false }
        return lvl <= t.batteryLowPct
    }

    private mutating func openWindow(_ p: GPSWindow.Purpose, now: Int64) {
        guard let t = tunables else { return }
        s.window = GPSWindow(purpose: p, openedAt: now, deadline: now + Int64(t.gpsWindow) * 1000, best: nil)
        s.nextWindowAt = nil
    }

    private mutating func record(_ f: Fix) {
        if let last = s.lastRecordedT, f.t <= last { return }
        s.lastRecordedT = f.t
        s.lastInside = f
        emit(.record(f))
    }

    private mutating func maybePing(_ now: Int64) {
        guard s.state == .riding, let t = tunables else { return }
        let due = s.lastPingAt.map { now - $0 >= Int64(t.liveIntervalS) * 1000 } ?? true
        if due || s.pingPending { sendPing(now) }
    }

    private mutating func sendPing(_ now: Int64, far: FarReport? = nil, backHome: Bool = false) {
        var p = makePing(now: now)
        p.far = far
        if backHome { p.backHome = true }
        if p.state == .riding && p.fix == nil {
            // Owed until the first inside fix. Counts as an attempt so the timer never spins on it.
            s.pingPending = true
            s.lastPingAt = now
            return
        }
        s.pingPending = false
        s.lastPingAt = now
        emit(.ping(p))
    }

    private func makePing(now: Int64) -> LivePing {
        var fix: Point?
        if s.state != .waiting, let li = s.lastInside {
            if s.state == .riding {
                fix = li.point
            } else if let t = tunables, now - li.t <= Int64(t.staleAfterS) * 1000 {
                fix = li.point
            }
        }
        return LivePing(t: now, batt: min(100, max(0, s.battery?.level ?? 100)),
                        state: s.state == .off ? .stopped : s.state,
                        reason: s.state == .stopped ? s.stopReason : nil,
                        lowPower: s.lowPower, fault: s.fault,
                        resortId: s.state == .waiting ? nil : s.sessionResort?.resort.id, fix: fix)
    }

    private func stateEvent(t: Int64, fault: TrackerFault? = nil) -> EventIn {
        EventIn(id: makeID(), t: t, type: "state", airtimeMs: nil, state: s.state,
                reason: s.state == .stopped ? s.stopReason : nil, lowPower: s.lowPower, fault: fault,
                resortId: s.sessionResort?.resort.id)
    }

    /// A jump event for this session (contract `jump`: `t` is takeoff).
    func jumpEvent(takeoff: Int64, airtimeMs: Int) -> EventIn {
        EventIn(id: makeID(), t: takeoff, type: "jump", airtimeMs: airtimeMs, resortId: s.sessionResort?.resort.id)
    }

    private mutating func emit(_ o: TrackerOutput) { outbox.append(o) }

    /// If the phone's clock jumped backwards, shift the timers with it so nothing stalls for hours.
    private mutating func sanitizeClock(_ now: Int64) {
        defer { s.lastSeenNow = now }
        guard let last = s.lastSeenNow, now < last - Mechanics.clockJumpMs else { return }
        let shift = last - now
        func back(_ v: Int64?) -> Int64? { v.map { $0 - shift } }
        s.lastMovementAt = back(s.lastMovementAt)
        s.lastPingAt = back(s.lastPingAt)
        s.nextWindowAt = back(s.nextWindowAt)
        s.lastProbeEndedAt = back(s.lastProbeEndedAt)
        // The dwell so far keeps counting under the new clock; time the outside timer ran does not.
        if s.dwellCountedTo != nil { s.dwellCountedTo = s.outsideSince == nil ? back(s.dwellCountedTo) : now }
        if var w = s.window {
            w.openedAt -= shift
            w.deadline -= shift
            s.window = w
        }
        s.outsideSince = nil
        s.lastFixT = nil
        s.lastRecordedT = nil
        emit(.log("Phone clock went back \(shift / 1000) s; timers moved with it"))
    }
}
