import Foundation

/// Local dates and times in the resort's timezone. The phone's own timezone never matters:
/// a rider whose phone is set to another zone still gets the resort's day.
struct ResortClock {
    let timeZone: TimeZone
    /// False when the resort's timezone name was not recognized and the phone's zone is used instead.
    let zoneKnown: Bool

    init(timezone identifier: String) {
        if let tz = TimeZone(identifier: identifier) {
            timeZone = tz
            zoneKnown = true
        } else {
            timeZone = .current
            zoneKnown = false
        }
    }

    init(timeZone: TimeZone) {
        self.timeZone = timeZone
        zoneKnown = true
    }

    private var calendar: Calendar {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = timeZone
        return c
    }

    static func date(_ ms: Int64) -> Date { Date(timeIntervalSince1970: Double(ms) / 1000) }
    static func ms(_ date: Date) -> Int64 { Int64((date.timeIntervalSince1970 * 1000).rounded()) }

    /// Local date of an instant, "YYYY-MM-DD".
    func localDate(_ ms: Int64) -> String {
        let c = calendar.dateComponents([.year, .month, .day], from: ResortClock.date(ms))
        return String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0)
    }

    /// Minutes after local midnight.
    func minuteOfDay(_ ms: Int64) -> Int {
        let c = calendar.dateComponents([.hour, .minute], from: ResortClock.date(ms))
        return (c.hour ?? 0) * 60 + (c.minute ?? 0)
    }

    /// Lifts-close plus `afterMin` on the local day containing `ms`. Nil when `liftsClose` is not HH:MM.
    func dayOverAt(dayOf ms: Int64, liftsClose: String, afterMin: Int) -> Int64? {
        let parts = liftsClose.split(separator: ":")
        guard parts.count == 2, let h = Int(parts[0]), let m = Int(parts[1]),
              (0...23).contains(h), (0...59).contains(m) else { return nil }
        var c = calendar.dateComponents([.year, .month, .day], from: ResortClock.date(ms))
        c.hour = h
        c.minute = m
        c.second = 0
        guard let close = calendar.date(from: c) else { return nil }
        return ResortClock.ms(close) + Int64(afterMin) * 60_000
    }

    /// "4:00 PM" style, in the resort's zone.
    func timeText(_ ms: Int64) -> String {
        let f = DateFormatter()
        f.timeZone = timeZone
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "h:mm a"
        return f.string(from: ResortClock.date(ms))
    }

    /// "Dec 7" style for a YYYY-MM-DD local date.
    static func shortDate(_ ymd: String) -> String {
        let p = ymd.split(separator: "-")
        guard p.count == 3, let m = Int(p[1]), let d = Int(p[2]), (1...12).contains(m) else { return ymd }
        let months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
        return "\(months[m - 1]) \(d)"
    }
}
