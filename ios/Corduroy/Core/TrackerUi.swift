import Foundation

/// The recording state the web map draws over the map: the bridge's `trackerState()`, also pushed
/// to `window.Corduroy.onTrackerState(json)`. The same JSON as Android's `TrackerUi` (web/src/nativeApp.ts,
/// `TrackerUiState`). Pure, so every mapping is unit tested. Every key is always present (null when
/// it has no value).
enum TrackerUi {
    /// A START that didn't go ahead and has a card on the map (battery, lifts closed), and when.
    struct Refusal: Equatable {
        var reason: StopReason
        var at: Int64
    }

    struct Input {
        var state: MachineState
        var now: Int64
        /// The phone's calendar: a stop from an earlier day shows as idle.
        var calendar: Calendar = .current
        /// START tapped and still finding where the rider is.
        var starting = false
        var startingSince: Int64 = 0
        var refusal: Refusal?
        var battery: BatteryReading?
        /// Location Services are on for the whole phone.
        var locationOn = true
        /// Hesh may use location, precisely.
        var locationAllowed = true
        var setupNeeded = false
        /// A ski area the phone is at with no resort yet: the map offers "At <name>?" (0.9.0).
        var skiArea: (id: String, name: String)?
        /// Recording will start by itself on reaching a mountain (0.8.6).
        var autoTrack = false
        /// Hesh may not show notifications, so a stop or a problem reaches the rider only on the map.
        var alertsOff = false
        /// The phone limits Hesh in the background (Background App Refresh off).
        var limited = false
        /// Location works only while Hesh is on screen, so it can't start by itself.
        var onlyOpen = false
    }

    private struct Shown {
        var state: String
        var resortId: String?
        var since: Int64?
        var stopReason: String?
        var stoppedAt: Int64?
        var dayEndsAt: Int64?
    }

    static func json(_ i: Input) -> [String: Any] {
        let s = i.state
        let shown = shown(i)
        let running = s.state == .waiting || s.state == .riding || s.state == .paused
        let level = (i.battery?.level ?? s.battery?.level).map { min(100, max(0, $0)) }
        func v<T>(_ x: T?) -> Any { x.map { $0 as Any } ?? NSNull() }
        return [
            "v": 1,
            "state": shown.state,
            "resort_id": v(shown.resortId),
            "since_ms": v(shown.since),
            "stop_reason": v(shown.stopReason),
            "stopped_at_ms": v(shown.stoppedAt),
            "battery_pct": v(level),
            "charging": i.battery?.charging ?? false,
            "low_power": running && s.lowPower,
            "day_ends_at_ms": v(shown.dayEndsAt),
            "setup_needed": i.setupNeeded,
            "ski_area": i.skiArea.map { ["id": $0.id, "name": $0.name] as Any } ?? NSNull(),
            "auto_track": i.autoTrack,
            "alerts_off": i.alertsOff,
            "limited": i.limited,
            "only_open": i.onlyOpen,
        ]
    }

    static func string(_ i: Input) -> String {
        JSONText.object(json(i))
    }

    private static func shown(_ i: Input) -> Shown {
        let s = i.state
        switch s.state {
        case .waiting, .riding, .paused:
            let waiting = s.state == .waiting
            let start = waiting ? (s.waitingSince ?? s.sessionStart) : (s.sessionStart ?? s.waitingSince)
            let resortId = waiting ? nil : s.sessionResort?.resort.id
            let ends = s.dayOverAt.flatMap { $0 > 0 ? $0 : nil }
            let cantLook = !i.locationOn || !i.locationAllowed
                || s.fault == .locationOff || s.fault == .noPermission || s.fault == .approximateLocation
            if cantLook {
                // When the dot stopped: the last fix since the start, else the start.
                let at = s.lastFixT.flatMap { f in start.map { f >= $0 ? f : $0 } ?? f } ?? start
                return Shown(state: "stopped", resortId: resortId, since: start, stopReason: "location_off", stoppedAt: at, dayEndsAt: ends)
            }
            switch s.state {
            case .waiting: return Shown(state: "waiting", since: start, dayEndsAt: ends)
            case .paused: return Shown(state: "paused", resortId: resortId, since: start, dayEndsAt: ends)
            default: return Shown(state: "recording", resortId: resortId, since: start, dayEndsAt: ends)
            }
        case .off, .stopped:
            break
        }
        if i.starting { return Shown(state: "waiting", since: i.startingSince > 0 ? i.startingSince : i.now) }
        if let r = i.refusal, r.at > 0, sameDay(r.at, i.now, i.calendar) {
            return Shown(state: "stopped", stopReason: r.reason.rawValue, stoppedAt: r.at)
        }
        if s.state == .stopped, let t = s.note?.t, sameDay(t, i.now, i.calendar) {
            return Shown(state: "stopped", resortId: s.sessionResort?.resort.id, since: s.sessionStart,
                         stopReason: (s.stopReason ?? .user).rawValue, stoppedAt: t)
        }
        return Shown(state: "idle")
    }

    static func sameDay(_ a: Int64, _ b: Int64, _ calendar: Calendar) -> Bool {
        calendar.isDate(Date(timeIntervalSince1970: Double(a) / 1000), inSameDayAs: Date(timeIntervalSince1970: Double(b) / 1000))
    }
}

/// JSON text for the bridge: objects for the page, and strings quoted for a script.
enum JSONText {
    static func object(_ o: [String: Any]) -> String {
        guard let d = try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]) else { return "" }
        return String(decoding: d, as: UTF8.self)
    }

    /// `s` as a JavaScript string literal ("..." with every quote and line break escaped).
    static func quote(_ s: String) -> String {
        guard let d = try? JSONSerialization.data(withJSONObject: [s], options: []) else { return "\"\"" }
        let text = String(decoding: d, as: UTF8.self)
        // JSON allows U+2028 and U+2029 inside strings; older JavaScript doesn't.
        return String(text.dropFirst().dropLast())
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
    }
}
