import Foundation

/// Auto start all day (contract 0.9.1): which resort's auto start region a spot is in, and whether
/// an auto start there may go ahead now. Pure, so the hours rule is unit tested; TrackerController
/// acts on it.
enum AutoStartRules {
    /// The resort whose auto start circle (the region it draws: boundary plus buffer, widened by
    /// auto_start_margin_m) holds the spot, the nearest center first. Nil when none does. `slack`
    /// widens every circle (a fix's error, so nil means clear of them all).
    static func near(_ cfg: TrackerConfig, lat: Double, lon: Double, slack: Double = 0) -> TrackerResort? {
        cfg.resorts.compactMap { r -> (TrackerResort, Double)? in
            guard let b = Boundary(geoJSON: r.boundary, bufferM: r.resort.bufferM) else { return nil }
            let c = b.enclosingCircle()
            let d = Geo.distance(lat1: lat, lon1: lon, lat2: c.lat, lon2: c.lon)
            return d <= c.radiusM + cfg.tunables.autoStartMargin + slack ? (r, d) : nil
        }.min { $0.1 < $1.1 }?.0
    }

    /// From auto_start_from_min on the resort's clock until its lifts close, today. A resort whose
    /// zone or closing time can't be read holds nothing back (the tracker's own rules still apply).
    static func inHours(_ r: ResortSummary, now: Int64, tunables t: Tunables) -> Bool {
        let clock = ResortClock(timezone: r.timezone)
        guard clock.zoneKnown, let close = clock.dayOverAt(dayOf: now, liftsClose: r.liftsClose, afterMin: 0) else { return true }
        return clock.minuteOfDay(now) >= t.autoStartFrom && now < close
    }
}
