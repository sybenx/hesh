import Foundation

/// What on this phone gets in the way of recording a day (contract 0.9.29), for
/// `PUT /api/device/health`: organizers see it before anyone skis, not after. The same rules as
/// Android's `PhoneHealth`. Pure, so it is unit tested.
enum PhoneHealth {
    struct Input: Equatable {
        /// Location Services are on for the whole phone.
        var locationOn = true
        /// Hesh may use location at all (While Using or Always).
        var allowed = true
        var precise = true
        /// "Always".
        var always = true
        /// Background App Refresh.
        var keepRunning = true
        var notifications = true
        var autoTrack = true
    }

    struct Report: Codable, Equatable {
        var t: Int64
        var appVersion: String
        var problems: [String]
        var worksUntil: Int64?

        enum CodingKeys: String, CodingKey {
            case t, problems
            case appVersion = "app_version"
            case worksUntil = "works_until"
        }
    }

    /// The contract's `PhoneProblem` values, the worst first. One location problem at a time.
    static func problems(_ i: Input) -> [String] {
        var out: [String] = []
        if !i.locationOn { out.append("location_off") }
        else if !i.allowed { out.append("no_permission") }
        else if !i.precise { out.append("approximate_location") }
        else if !i.always { out.append("only_while_open") }
        if !i.keepRunning { out.append("background_limited") }
        if !i.notifications { out.append("notifications_off") }
        if !i.autoTrack { out.append("auto_off") }
        return out
    }

    static let everyMs: Int64 = 30 * 60_000

    /// Sent when it changed since the last one that got through, else every half hour.
    static func due(sent: Report?, next: Report) -> Bool {
        guard let sent else { return true }
        if sent.problems != next.problems || sent.appVersion != next.appVersion || sent.worksUntil != next.worksUntil { return true }
        return next.t < sent.t || next.t - sent.t >= everyMs
    }

    /// The contract's limit for one log.
    static let logMaxBytes = 512 * 1024

    /// The header and as much of the log's end as fits, starting at a whole line.
    static func logBody(header: String, log: String, maxBytes: Int = logMaxBytes) -> Data {
        let head = Data(header.utf8)
        let room = maxBytes - head.count
        let body = Data(log.utf8)
        guard room > 0 else { return Data(head.prefix(maxBytes)) }
        guard body.count > room else { return head + body }
        let tail = body.suffix(room)
        guard let nl = tail.firstIndex(of: 0x0A) else { return head }
        return head + tail[tail.index(after: nl)...]
    }
}
