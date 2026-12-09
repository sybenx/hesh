import Foundation

// Shapes from schema/openapi.yaml (contract 0.8.2). Keys are snake_case on the wire.
// Everything in Core is plain Foundation so it builds for iOS and for `swift test` on a Mac.

/// The tracker's five states. `off` is app-only and never sent (contract `TrackerState`). `waiting`
/// (0.8.0): START was tapped away from every resort, and recording begins on reaching one.
enum TrackerState: String, Codable, Equatable {
    case off, riding, paused, stopped, waiting
}

/// Contract `StopReason`.
enum StopReason: String, Codable, Equatable {
    case boundary
    case dayOver = "day_over"
    case user
    case lowBattery = "low_battery"
}

/// Contract `TrackerFault` (0.3.0): the phone can't record right now although the rider did not stop.
/// Sent on a `state` event once when it starts, and on every ping while it lasts (a ping without it
/// clears it on the server).
enum TrackerFault: String, Codable, Equatable {
    case locationOff = "location_off"
    case noPermission = "no_permission"
    case approximateLocation = "approximate_location"
    case backgroundRestricted = "background_restricted"
    case restartBlocked = "restart_blocked"
    case appClosed = "app_closed"
}

/// One GPS fix. `spdAcc` is kept on the phone for the movement rule and never uploaded.
struct Fix: Codable, Equatable {
    var t: Int64
    var lat: Double
    var lon: Double
    var alt: Double?
    var p: Double?
    var spd: Double?
    var acc: Double?
    var spdAcc: Double?

    init(t: Int64, lat: Double, lon: Double, alt: Double? = nil, p: Double? = nil,
         spd: Double? = nil, acc: Double? = nil, spdAcc: Double? = nil) {
        self.t = t; self.lat = lat; self.lon = lon; self.alt = alt
        self.p = p; self.spd = spd; self.acc = acc; self.spdAcc = spdAcc
    }

    /// The contract `Point` view of this fix: invalid values are left out, never sent as placeholders.
    var point: Point {
        Point(t: t, lat: lat, lon: lon,
              alt: alt.flatMap { $0.isFinite ? $0 : nil },
              p: p.flatMap { $0 > 0 && $0.isFinite ? $0 : nil },
              spd: spd.flatMap { $0 >= 0 && $0.isFinite ? $0 : nil },
              acc: acc.flatMap { $0 >= 0 && $0.isFinite ? $0 : nil })
    }
}

/// Contract `Point`.
struct Point: Codable, Equatable {
    var t: Int64
    var lat: Double
    var lon: Double
    var alt: Double?
    var p: Double?
    var spd: Double?
    var acc: Double?
}

/// Contract `Tunables`. The 13 contract fields are required. The optional ones (0.3.0, 0.3.3) use the
/// contract's defaults when the server leaves them out: the app reads them when sent and falls back to the
/// documented defaults in `TunableDefaults` otherwise, so the server can retune them without a reinstall.
struct Tunables: Codable, Equatable {
    var fixIntervalMs: Int
    var pauseAfterStillS: Int
    var outsideStopS: Int
    var outsideMinAccuracyM: Double
    var dayOverAfterMin: Int
    var liveIntervalS: Int
    var staleAfterS: Int
    var batteryLowPct: Int
    var batteryLowFixIntervalMs: Int
    var batteryStopPct: Int
    var jumpMinAirtimeMs: Int
    var batchMaxPoints: Int
    var maxChunkBytes: Int

    // Optional in the contract (0.3.0); defaults below.
    var moveRadiusM: Double?
    var moveSpeedMps: Double?
    var goodFixAccuracyM: Double?
    var recordMaxAccuracyM: Double?
    var pausedCheckMinS: Int?
    var pausedCheckMaxS: Int?
    var gpsWindowS: Int?
    var startFixTimeoutS: Int?
    var watchdogS: Int?
    // Optional in the contract (0.8.0, 0.8.1, 0.8.5): Waiting and the drive-by rule.
    var waitingCheckS: Int?
    var driveByClimbM: Double?
    var driveByDwellS: Int?
    // Optional in the contract (0.8.6): auto start.
    var autoStartMarginM: Double?
    // Optional in the contract (0.9.1): auto start all day.
    var autoStartFromMin: Int?
    var autoStartMoveM: Double?
    // Optional in the contract (0.3.3): the jump detector's thresholds.
    var jumpFreefallG: Double?
    var jumpContactG: Double?
    var jumpMaxAirtimeMs: Int?
    // Optional in the contract (0.9.3): GPS rate off the ski area itself.
    var offAreaFixIntervalMs: Int?
    // Optional in the contract (0.9.4): away pings after leaving the ski area.
    var awayPingIntervalMs: Int?
    var awayMaxAccuracyM: Double?
    var awayStillM: Double?
    var awayStillMin: Int?
    var awayNearZoneKmV: Double?
    var awayFarCheckSV: Int?
    var lodgingRadiusMV: Double?
    var awayEndAfterCloseMinV: Int?
    var awayRoadIntervalMs: Int?
    var awayRoadSpeedMps: Double?
    var awayNearKmV: Double?
    // Optional in the contract (0.9.15): how recent a barometer reading on a ping must be.
    var heightRecentS: Int?
    // Optional in the contract (0.9.23): around town.
    var aroundIntervalS: Int?
    var aroundStillM: Double?
    var aroundSettleMin: Int?
    var aroundHeartbeatS: Int?
    // Optional in the contract (0.9.16): raw motion. All absent from older servers: nothing is recorded.
    var motionAccelHz: Int?
    var motionGyroHz: Int?
    var motionBaroHz: Int?
    var motionChunkS: Int?
    var motionUpload: Int?
    var motionPhoneMaxMb: Int?
    // Optional in the contract (0.9.19): rough fixes and the barometer as movement, quick resume,
    // waiting after leaving.
    var moveDriftWindowS: Int?
    var moveDriftSigmas: Double?
    var pressureMoveHpa: Double?
    var quickResumeS: Int?
    var quickResumeMotionN: Int?
    var quickResumeMotionS: Int?
    var waitAfterCloseMin: Int?

    enum CodingKeys: String, CodingKey {
        case fixIntervalMs = "fix_interval_ms"
        case pauseAfterStillS = "pause_after_still_s"
        case outsideStopS = "outside_stop_s"
        case outsideMinAccuracyM = "outside_min_accuracy_m"
        case dayOverAfterMin = "day_over_after_min"
        case liveIntervalS = "live_interval_s"
        case staleAfterS = "stale_after_s"
        case batteryLowPct = "battery_low_pct"
        case batteryLowFixIntervalMs = "battery_low_fix_interval_ms"
        case offAreaFixIntervalMs = "off_area_fix_interval_ms"
        case batteryStopPct = "battery_stop_pct"
        case jumpMinAirtimeMs = "jump_min_airtime_ms"
        case batchMaxPoints = "batch_max_points"
        case maxChunkBytes = "max_chunk_bytes"
        case moveRadiusM = "move_radius_m"
        case moveSpeedMps = "move_speed_mps"
        case goodFixAccuracyM = "good_fix_accuracy_m"
        case recordMaxAccuracyM = "record_max_accuracy_m"
        case pausedCheckMinS = "paused_check_min_s"
        case pausedCheckMaxS = "paused_check_max_s"
        case gpsWindowS = "gps_window_s"
        case startFixTimeoutS = "start_fix_timeout_s"
        case watchdogS = "watchdog_s"
        case waitingCheckS = "waiting_check_s"
        case driveByClimbM = "drive_by_climb_m"
        case driveByDwellS = "drive_by_dwell_s"
        case autoStartMarginM = "auto_start_margin_m"
        case autoStartFromMin = "auto_start_from_min"
        case autoStartMoveM = "auto_start_move_m"
        case jumpFreefallG = "jump_freefall_g"
        case jumpContactG = "jump_contact_g"
        case jumpMaxAirtimeMs = "jump_max_airtime_ms"
        case awayPingIntervalMs = "away_ping_interval_ms"
        case awayMaxAccuracyM = "away_max_accuracy_m"
        case awayStillM = "away_still_m"
        case awayStillMin = "away_still_min"
        case awayNearZoneKmV = "away_near_zone_km"
        case awayFarCheckSV = "away_far_check_s"
        case lodgingRadiusMV = "lodging_radius_m"
        case awayEndAfterCloseMinV = "away_end_after_close_min"
        case awayRoadIntervalMs = "away_road_interval_ms"
        case awayRoadSpeedMps = "away_road_speed_mps"
        case awayNearKmV = "away_near_km"
        case heightRecentS = "height_recent_s"
        case aroundIntervalS = "around_interval_s"
        case aroundStillM = "around_still_m"
        case aroundSettleMin = "around_settle_min"
        case aroundHeartbeatS = "around_heartbeat_s"
        case motionAccelHz = "motion_accel_hz"
        case motionGyroHz = "motion_gyro_hz"
        case motionBaroHz = "motion_baro_hz"
        case motionChunkS = "motion_chunk_s"
        case motionUpload = "motion_upload"
        case motionPhoneMaxMb = "motion_phone_max_mb"
        case moveDriftWindowS = "move_drift_window_s"
        case moveDriftSigmas = "move_drift_sigmas"
        case pressureMoveHpa = "pressure_move_hpa"
        case quickResumeS = "quick_resume_s"
        case quickResumeMotionN = "quick_resume_motion_n"
        case quickResumeMotionS = "quick_resume_motion_s"
        case waitAfterCloseMin = "wait_after_close_min"
    }
}

/// The contract's defaults for the optional tunables (0.3.3). Used only while the server leaves them out.
enum TunableDefaults {
    static let moveRadiusM = 30.0
    static let moveSpeedMps = 1.5
    static let goodFixAccuracyM = 20.0
    static let recordMaxAccuracyM = 100.0
    static let pausedCheckMinS = 30
    static let pausedCheckMaxS = 300
    static let gpsWindowS = 30
    static let startFixTimeoutS = 20
    static let watchdogS = 600
    static let waitingCheckS = 300
    static let driveByClimbM = 100.0
    static let driveByDwellS = 900
    static let autoStartMarginM = 3000.0
    static let autoStartFromMin = 420
    static let autoStartMoveM = 150.0
    static let jumpFreefallG = 0.35
    static let jumpContactG = 0.6
    static let jumpMaxAirtimeMs = 4000
    static let offAreaFixIntervalMs = 30000
    static let awayPingIntervalMs = 10000
    static let awayMaxAccuracyM = 2000.0
    static let awayStillM = 400.0
    static let awayStillMin = 15
    static let awayNearZoneKm = 12.0
    static let awayFarCheckS = 420
    static let lodgingRadiusM = 250.0
    static let awayEndAfterCloseMin = 60
    static let awayRoadIntervalMs = 60000
    static let awayRoadSpeedMps = 20.0
    static let awayNearKm = 3.0
    static let heightRecentS = 420
    static let aroundIntervalS = 45
    static let aroundStillM = 100.0
    static let aroundSettleMin = 5
    static let aroundHeartbeatS = 900
    static let moveDriftWindowS = 60
    static let moveDriftSigmas = 2.0
    static let pressureMoveHpa = 0.4
    static let quickResumeS = 600
    static let quickResumeMotionN = 3
    static let quickResumeMotionS = 120
    static let waitAfterCloseMin = 0
}

extension Tunables {
    var moveRadius: Double { moveRadiusM ?? TunableDefaults.moveRadiusM }
    var moveSpeed: Double { moveSpeedMps ?? TunableDefaults.moveSpeedMps }
    var goodFixAccuracy: Double { goodFixAccuracyM ?? TunableDefaults.goodFixAccuracyM }
    var recordMaxAccuracy: Double { recordMaxAccuracyM ?? TunableDefaults.recordMaxAccuracyM }
    var pausedCheckMin: Int { max(1, pausedCheckMinS ?? TunableDefaults.pausedCheckMinS) }
    var pausedCheckMax: Int { max(pausedCheckMin, pausedCheckMaxS ?? TunableDefaults.pausedCheckMaxS) }
    var gpsWindow: Int { max(1, gpsWindowS ?? TunableDefaults.gpsWindowS) }
    var startFixTimeout: Int { max(1, startFixTimeoutS ?? TunableDefaults.startFixTimeoutS) }
    var watchdog: Int { max(60, watchdogS ?? TunableDefaults.watchdogS) }
    var waitingCheck: Int { max(1, waitingCheckS ?? TunableDefaults.waitingCheckS) }
    var driveByClimb: Double { max(0, driveByClimbM ?? TunableDefaults.driveByClimbM) }
    var driveByDwell: Int { max(0, driveByDwellS ?? TunableDefaults.driveByDwellS) }
    var offAreaFixInterval: Int { max(200, offAreaFixIntervalMs ?? TunableDefaults.offAreaFixIntervalMs) }
    var autoStartMargin: Double { max(0, autoStartMarginM ?? TunableDefaults.autoStartMarginM) }
    var autoStartFrom: Int { min(1439, max(0, autoStartFromMin ?? TunableDefaults.autoStartFromMin)) }
    /// iOS doesn't watch regions much smaller than 100 m reliably.
    var awayPingInterval: Int { max(1000, awayPingIntervalMs ?? TunableDefaults.awayPingIntervalMs) }
    var awayMaxAccuracy: Double { awayMaxAccuracyM ?? TunableDefaults.awayMaxAccuracyM }
    var awayStill: Double { max(0, awayStillM ?? TunableDefaults.awayStillM) }
    var awayStillMinutes: Int { max(1, awayStillMin ?? TunableDefaults.awayStillMin) }
    var awayNearZoneKm: Double { max(0, awayNearZoneKmV ?? TunableDefaults.awayNearZoneKm) }
    var awayFarCheckS: Int { max(10, awayFarCheckSV ?? TunableDefaults.awayFarCheckS) }
    var lodgingRadius: Double { max(0, lodgingRadiusMV ?? TunableDefaults.lodgingRadiusM) }
    var awayEndAfterCloseMin: Int { awayEndAfterCloseMinV ?? TunableDefaults.awayEndAfterCloseMin }
    var awayRoadInterval: Int { max(1000, awayRoadIntervalMs ?? TunableDefaults.awayRoadIntervalMs) }
    var awayRoadSpeed: Double { awayRoadSpeedMps ?? TunableDefaults.awayRoadSpeedMps }
    var awayNearKm: Double { max(0, awayNearKmV ?? TunableDefaults.awayNearKm) }
    var autoStartMove: Double { max(100, autoStartMoveM ?? TunableDefaults.autoStartMoveM) }
    var heightRecent: Int { max(1, heightRecentS ?? TunableDefaults.heightRecentS) }
    /// Around town (0.9.23), ms / m / minutes / s.
    var aroundInterval: Int { max(10, aroundIntervalS ?? TunableDefaults.aroundIntervalS) * 1000 }
    var aroundStill: Double { (aroundStillM ?? 0) > 0 ? aroundStillM! : TunableDefaults.aroundStillM }
    var aroundSettleMinutes: Int { max(1, aroundSettleMin ?? TunableDefaults.aroundSettleMin) }
    var aroundHeartbeat: Int { max(300, aroundHeartbeatS ?? TunableDefaults.aroundHeartbeatS) }
    var moveDriftWindow: Int { max(10, moveDriftWindowS ?? TunableDefaults.moveDriftWindowS) }
    var moveDriftSigma: Double { max(0, moveDriftSigmas ?? TunableDefaults.moveDriftSigmas) }
    var pressureMove: Double { (pressureMoveHpa ?? 0) > 0 ? pressureMoveHpa! : TunableDefaults.pressureMoveHpa }
    var quickResume: Int { max(0, quickResumeS ?? TunableDefaults.quickResumeS) }
    var quickResumeMotionCount: Int { max(1, quickResumeMotionN ?? TunableDefaults.quickResumeMotionN) }
    var quickResumeMotionWindow: Int { max(1, quickResumeMotionS ?? TunableDefaults.quickResumeMotionS) }
    var waitAfterClose: Int { max(0, waitAfterCloseMin ?? TunableDefaults.waitAfterCloseMin) }

    /// What the jump detector needs, from the server where it says so.
    var jumpSettings: JumpDetector.Settings {
        let freefall = jumpFreefallG ?? TunableDefaults.jumpFreefallG
        return JumpDetector.Settings(
            minAirtimeMs: max(1, jumpMinAirtimeMs),
            freefallG: freefall,
            contactG: max(freefall, jumpContactG ?? TunableDefaults.jumpContactG),
            maxAirtimeMs: max(max(1, jumpMinAirtimeMs), jumpMaxAirtimeMs ?? TunableDefaults.jumpMaxAirtimeMs))
    }
}

struct ResortSummary: Codable, Equatable {
    var id: String
    var name: String
    var timezone: String
    var liftsClose: String
    var bufferM: Double
    var packageVersion: String
    /// Only sent to organizers: true for a hidden test area.
    var hidden: Bool? = nil
    /// The resort's own run and lift status page (0.7.0), if an organizer set one.
    var statusUrl: String? = nil

    enum CodingKeys: String, CodingKey {
        case id, name, timezone, hidden
        case liftsClose = "lifts_close"
        case bufferM = "buffer_m"
        case packageVersion = "package_version"
        case statusUrl = "status_url"
    }
}

/// A trip builds itself on the server from the group's ride days (contract 0.5.0). The tracker only
/// shows it; nothing about START depends on it.
struct Trip: Codable, Equatable {
    var id: String
    var groupId: String
    var resort: ResortSummary
    var startDate: String
    var endDate: String
    var days: [String]?
    var status: String

    enum CodingKeys: String, CodingKey {
        case id, resort, status, days
        case groupId = "group_id"
        case startDate = "start_date"
        case endDate = "end_date"
    }
}

/// A resort the server has a map for: tracking works inside its boundary plus buffer.
struct TrackerResort: Codable, Equatable {
    var resort: ResortSummary
    var boundary: GeoJsonPolygon
}

/// GeoJSON Polygon or MultiPolygon, [lon, lat] order. Stored as a list of polygons, each a list of
/// rings (first ring outer, the rest holes), each ring a list of [lon, lat].
struct GeoJsonPolygon: Codable, Equatable {
    var type: String
    var polygons: [[[[Double]]]]

    enum CodingKeys: String, CodingKey { case type, coordinates }

    init(type: String, polygons: [[[[Double]]]]) {
        self.type = type
        self.polygons = polygons
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        type = try c.decode(String.self, forKey: .type)
        switch type {
        case "Polygon":
            polygons = [try c.decode([[[Double]]].self, forKey: .coordinates)]
        case "MultiPolygon":
            polygons = try c.decode([[[[Double]]]].self, forKey: .coordinates)
        default:
            throw DecodingError.dataCorruptedError(forKey: .type, in: c,
                debugDescription: "Unsupported boundary type \(type)")
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(type, forKey: .type)
        if type == "Polygon", let first = polygons.first {
            try c.encode(first, forKey: .coordinates)
        } else {
            try c.encode(polygons, forKey: .coordinates)
        }
    }
}

/// Contract `TrackerConfig` (0.5.0): every resort with a map, the trip the rider is on today (if
/// any, for show), and the tunables.
struct TrackerConfig: Codable, Equatable {
    var riderId: String
    var serverTime: Int64
    var resorts: [TrackerResort]
    var trip: Trip?
    var tunables: Tunables

    init(riderId: String, serverTime: Int64, resorts: [TrackerResort], trip: Trip? = nil, tunables: Tunables) {
        self.riderId = riderId
        self.serverTime = serverTime
        self.resorts = resorts
        self.trip = trip
        self.tunables = tunables
    }

    enum CodingKeys: String, CodingKey {
        case riderId = "rider_id"
        case serverTime = "server_time"
        case resorts, trip, boundary, tunables
    }

    /// Also reads a config cached by an older build (a `trip` plus its `boundary`, before 0.5.0), so
    /// START works offline right after the update.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        riderId = try c.decode(String.self, forKey: .riderId)
        serverTime = try c.decode(Int64.self, forKey: .serverTime)
        tunables = try c.decode(Tunables.self, forKey: .tunables)
        trip = try? c.decodeIfPresent(Trip.self, forKey: .trip)
        if let list = try c.decodeIfPresent([TrackerResort].self, forKey: .resorts) {
            resorts = list
        } else if let trip, let old = try? c.decodeIfPresent(GeoJsonPolygon.self, forKey: .boundary) {
            resorts = [TrackerResort(resort: trip.resort, boundary: old)]
        } else {
            resorts = []
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(riderId, forKey: .riderId)
        try c.encode(serverTime, forKey: .serverTime)
        try c.encode(resorts, forKey: .resorts)
        try c.encodeIfPresent(trip, forKey: .trip)
        try c.encode(tunables, forKey: .tunables)
    }
}

struct Rider: Codable, Equatable, Identifiable {
    var id: String
    var name: String
    var color: String
    var avatarUrl: String?
    var mediaPublic: Bool

    enum CodingKeys: String, CodingKey {
        case id, name, color
        case avatarUrl = "avatar_url"
        case mediaPublic = "media_public"
    }
}

struct GroupInfo: Codable, Equatable {
    var id: String
    var name: String
    var riders: [Rider]
    /// The colors this group's riders can pick, in display order (contract 0.6.1). Nil from an
    /// older server.
    var palette: [String]?
}

/// Contract `Me`: the rider and device this token belongs to, with the group.
struct Me: Codable, Equatable {
    var rider: Rider
    var deviceId: String
    var platform: String
    var group: GroupInfo
    /// The group's code as it was set (0.8.0), for "Group code" with Copy. Nil from an older server
    /// and for a code set before 0.8.0.
    var groupCode: String? = nil

    enum CodingKeys: String, CodingKey {
        case rider, platform, group
        case deviceId = "device_id"
        case groupCode = "group_code"
    }
}

struct JoinRequest: Codable, Equatable {
    var code: String
    var platform: String = "ios"
    var deviceId: String
    var deviceName: String?
    var name: String?
    var color: String?
    var riderId: String?

    enum CodingKeys: String, CodingKey {
        case code, platform, name, color
        case deviceId = "device_id"
        case deviceName = "device_name"
        case riderId = "rider_id"
    }
}

struct JoinResponse: Codable, Equatable {
    var token: String
    var rider: Rider
    var deviceId: String
    var group: GroupInfo
    /// 0.8.0; nil from an older server.
    var groupCode: String? = nil

    enum CodingKeys: String, CodingKey {
        case token, rider, group
        case deviceId = "device_id"
        case groupCode = "group_code"
    }
}

/// Contract `LivePing`. `fix` is required while riding and never sent while waiting; `reason` only
/// when stopped.
struct LivePing: Codable, Equatable {
    var t: Int64
    var batt: Int
    var state: TrackerState
    var reason: StopReason?
    var lowPower: Bool?
    var fault: TrackerFault?
    /// The session resort (0.5.0): lets the server file the ride day before any point arrives.
    var resortId: String?
    var fix: Point?
    /// Where the phone is after leaving the ski area (0.9.4). Only while `stopped` (boundary) or
    /// `waiting`, never with `fix`.
    var away: Point?
    /// Far from the ski area (0.9.4): distances only, never with `away`.
    var far: FarReport?
    /// The ping that ends away or Waiting back at the lodging (0.9.4).
    var backHome: Bool?
    /// The latest barometer reading (0.9.15), with or without `fix`: only while riding or paused.
    var pressure: PressureReading?

    init(t: Int64, batt: Int, state: TrackerState, reason: StopReason? = nil, lowPower: Bool? = nil,
         fault: TrackerFault? = nil, resortId: String? = nil, fix: Point? = nil, away: Point? = nil,
         far: FarReport? = nil, backHome: Bool? = nil, pressure: PressureReading? = nil) {
        self.t = t; self.batt = batt; self.state = state; self.reason = reason
        self.lowPower = lowPower; self.fault = fault; self.resortId = resortId; self.fix = fix
        self.away = away; self.far = far; self.backHome = backHome; self.pressure = pressure
    }

    enum CodingKeys: String, CodingKey {
        case t, batt, state, reason, fix, fault, away, far, pressure
        case backHome = "back_home"
        case lowPower = "low_power"
        case resortId = "resort_id"
    }
}

/// Contract `PressureReading` (0.9.15): one barometer reading, hPa.
struct PressureReading: Codable, Equatable {
    var t: Int64
    var p: Double
}

extension LivePing {
    /// This ping with the phone's latest barometer reading (0.9.15): only while riding or paused, only a
    /// sane reading no older than `height_recent_s`. Indoors there is often no fix, and this is how the map
    /// can still tell someone is two floors up.
    func withPressure(_ reading: PressureReading?, recentS: Int, now: Int64) -> LivePing {
        guard state == .riding || state == .paused, let r = reading, r.p.isFinite, r.p >= 250, r.p <= 1100,
              r.t <= now + 60_000, now - r.t <= Int64(recentS) * 1000 else { return self }
        var out = self
        out.pressure = r
        return out
    }
}

/// Contract `FarReport` (0.9.4): straight-line distances only.
struct FarReport: Codable, Equatable {
    var t: Int64
    var resortId: String
    var resortM: Double
    var lodgingM: Double?

    enum CodingKeys: String, CodingKey {
        case t
        case resortId = "resort_id"
        case resortM = "resort_m"
        case lodgingM = "lodging_m"
    }
}

/// Contract `EventIn`: state changes and jumps.
struct EventIn: Codable, Equatable {
    var id: String
    var t: Int64
    var type: String
    var airtimeMs: Int?
    var state: TrackerState?
    var reason: StopReason?
    var lowPower: Bool?
    var fault: TrackerFault?
    /// The session resort (0.5.0).
    var resortId: String?

    init(id: String, t: Int64, type: String, airtimeMs: Int? = nil, state: TrackerState? = nil,
         reason: StopReason? = nil, lowPower: Bool? = nil, fault: TrackerFault? = nil, resortId: String? = nil) {
        self.id = id; self.t = t; self.type = type; self.airtimeMs = airtimeMs; self.state = state
        self.reason = reason; self.lowPower = lowPower; self.fault = fault; self.resortId = resortId
    }

    enum CodingKeys: String, CodingKey {
        case id, t, type, state, reason, fault
        case airtimeMs = "airtime_ms"
        case lowPower = "low_power"
        case resortId = "resort_id"
    }
}

struct BatchResult: Codable, Equatable {
    var accepted: Int
    var duplicates: Int
    var dropped: Int
    var rejected: Int
}

struct APIErrorBody: Codable, Equatable {
    var error: String
    var message: String?
}
