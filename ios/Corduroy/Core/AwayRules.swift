// Away pings (contract 0.9.4). After the outside rule stops a real session (or a drive-by sends the
// tracker back to Waiting), the phone keeps the group posted on roughly where it is: about every
// `away_ping_interval_ms` one coarse location goes out as a live ping's `away`, with the current
// state. Nothing is recorded, batched or sent as a state event.
//
// Pace: `away_ping_interval_ms` near the ski area and when slow; `away_road_interval_ms` on open
// road (the last two locations both at least `away_road_speed_mps` and farther than `away_near_km`
// past the left resort's boundary plus buffer). Away ends, with one last live ping without `away`,
// `away_end_after_close_min` after the left resort's lifts close, once the phone has stayed within
// `away_still_m` of one spot for `away_still_min`, more than `away_max_km` past the left resort's
// boundary plus buffer, on low battery, or when the rider stops it. It ends silently when a new session starts riding. Pure, so it is unit tested;
// the app feeds it locations and the tracker's state, and sends what it returns.
import Foundation

/// What the app keeps (and saves) while away pings go out.
struct AwayState: Codable, Equatable {
    /// `away_end_after_close_min` after the left resort's lifts close: away ends then.
    var endAt: Int64
    /// The resort just left: its id for `stopped` pings, its boundary for distances.
    var resort: TrackerResort
    var resortId: String? { resort.resort.id }
    /// The last usable location and whether it was at road speed, for the pace.
    var lastFix: AwayFix?
    var lastFast = false
    var lastPingAt: Int64?
    /// The last position sent, put on the tracker's own pings meanwhile so they don't end away early.
    var lastAway: Point?
    /// The spot the phone has stayed near, and since when.
    var stillLat: Double?
    var stillLon: Double?
    var stillSince: Int64?
}

/// Why away ended.
enum AwayEnd: String, Equatable {
    case closed, still, tooFar, lowBattery, stopped, riding
}

/// One coarse location for away.
struct AwayFix: Codable, Equatable {
    var t: Int64
    var lat: Double
    var lon: Double
    var acc: Double?
    /// The phone's own speed (m/s), when it gave a valid one.
    var spd: Double? = nil

    var point: Point { Point(t: t, lat: lat, lon: lon, alt: nil, p: nil, spd: nil, acc: acc) }
}

/// The tracker as away sees it.
struct AwayContext: Equatable {
    var state: TrackerState
    var reason: StopReason?
    var battery: BatteryReading?
}

enum AwayRules {
    struct Step: Equatable {
        var ping: LivePing?
        /// Set when away ended on this step.
        var ended: AwayEnd?
    }

    /// Begin (or restart) away after leaving a resort. Nil when it already ended for today, or the
    /// resort's clock or boundary can't be read.
    static func begin(resort: TrackerResort?, tunables t: Tunables, now: Int64) -> AwayState? {
        guard let r = resort, Boundary(geoJSON: r.boundary, bufferM: r.resort.bufferM) != nil else { return nil }
        let clock = ResortClock(timezone: r.resort.timezone)
        guard clock.zoneKnown,
              let end = clock.dayOverAt(dayOf: now, liftsClose: r.resort.liftsClose, afterMin: t.awayEndAfterCloseMin),
              end > now else { return nil }
        return AwayState(endAt: end, resort: r)
    }

    /// Meters past the left resort's boundary plus buffer (0 inside).
    static func pastArea(_ f: AwayFix, _ st: AwayState) -> Double {
        guard let b = Boundary(geoJSON: st.resort.boundary, bufferM: st.resort.resort.bufferM) else { return 0 }
        return max(0, b.distanceOutside(lat: f.lat, lon: f.lon) - b.bufferM)
    }

    /// The phone's speed, else from the last location.
    static func speed(_ f: AwayFix, after prev: AwayFix?) -> Double? {
        if let v = f.spd, v >= 0 { return v }
        guard let p = prev, f.t > p.t else { return nil }
        return Geo.distance(lat1: p.lat, lon1: p.lon, lat2: f.lat, lon2: f.lon) / (Double(f.t - p.t) / 1000)
    }

    /// The current pace (ms): the road pace once the last two locations were both fast and far.
    static func interval(_ st: AwayState?, tunables t: Tunables) -> Int64 {
        guard let st, st.lastFast else { return Int64(t.awayPingInterval) }
        return Int64(t.awayRoadInterval)
    }

    /// Checks the end rules and, given a location, sends an away ping when one is due.
    /// Call on every location while away, and on ticks or state changes with `fix` nil.
    static func step(_ a: inout AwayState?, fix: AwayFix?, context c: AwayContext, tunables t: Tunables,
                     now: Int64) -> Step {
        guard var st = a else { return Step() }
        // A new session: ends silently.
        if c.state == .riding || c.state == .paused {
            a = nil
            return Step(ping: nil, ended: .riding)
        }
        // The rider stopped it, or the tracker stopped for another reason: its own stop ping (no
        // `away`) already said so.
        if c.state == .stopped && c.reason != .boundary {
            a = nil
            return Step(ping: nil, ended: .stopped)
        }
        if now >= st.endAt { return end(&a, .closed, c, st, t, now) }
        if let b = c.battery, !b.charging, let lvl = b.level, lvl <= t.batteryLowPct {
            return end(&a, .lowBattery, c, st, t, now)
        }
        guard let f = fix, now - f.t <= Mechanics.maxFixAgeMs else { return Step() }
        guard let acc = f.acc, acc <= t.awayMaxAccuracy else { return Step() }

        let past = pastArea(f, st)
        if past > t.awayMaxKm * 1000 { return end(&a, .tooFar, c, st, t, now) }
        let fast = past > t.awayNearKm * 1000 && (speed(f, after: st.lastFix).map { $0 >= t.awayRoadSpeed } ?? false)
        let road = fast && st.lastFast
        st.lastFast = fast
        st.lastFix = f

        // Still: within away_still_m of one spot for away_still_min.
        if let lat = st.stillLat, let lon = st.stillLon, let since = st.stillSince,
           Geo.distance(lat1: lat, lon1: lon, lat2: f.lat, lon2: f.lon) <= t.awayStill {
            if f.t - since >= Int64(t.awayStillMinutes) * 60_000 {
                a = st
                return end(&a, .still, c, st, t, now)
            }
        } else {
            st.stillLat = f.lat
            st.stillLon = f.lon
            st.stillSince = f.t
        }

        // Due: a little early is fine, iOS rarely wakes on the dot.
        let interval = Int64(road ? t.awayRoadInterval : t.awayPingInterval)
        if let last = st.lastPingAt, now - last < interval * 9 / 10 {
            a = st
            return Step()
        }
        st.lastPingAt = now
        st.lastAway = f.point
        a = st
        return Step(ping: ping(c, st, t, now: now, away: f.point), ended: nil)
    }

    /// The rider's own Stop or Cancel while away, when the tracker sends no ping of its own.
    static func stop(_ a: inout AwayState?, context c: AwayContext, tunables t: Tunables, now: Int64) -> Step {
        guard let st = a else { return Step() }
        return end(&a, .stopped, c, st, t, now)
    }

    /// Puts the last away position on the tracker's own ping while away, so a waiting ping doesn't
    /// look like away ended. Never on a ping with `fix` or in another state.
    static func decorate(_ p: LivePing, _ a: AwayState?) -> LivePing {
        guard let a, let last = a.lastAway, p.fix == nil,
              p.state == .waiting || (p.state == .stopped && p.reason == .boundary) else { return p }
        var q = p
        q.away = last
        return q
    }

    private static func end(_ a: inout AwayState?, _ why: AwayEnd, _ c: AwayContext, _ st: AwayState,
                            _ t: Tunables, _ now: Int64) -> Step {
        a = nil
        return Step(ping: ping(c, st, t, now: now, away: nil), ended: why)
    }

    /// Off counts as `stopped` reason `boundary`.
    private static func ping(_ c: AwayContext, _ st: AwayState, _ t: Tunables, now: Int64, away: Point?) -> LivePing {
        let waiting = c.state == .waiting
        let low = c.battery.map { !$0.charging && ($0.level.map { $0 <= t.batteryLowPct } ?? false) } ?? false
        let reason: StopReason? = waiting ? nil : (c.state == .stopped ? (c.reason ?? .boundary) : .boundary)
        return LivePing(t: now, batt: min(100, max(0, c.battery?.level ?? 100)),
                        state: waiting ? .waiting : .stopped, reason: reason, lowPower: low,
                        resortId: waiting ? nil : st.resortId, away: away)
    }
}
