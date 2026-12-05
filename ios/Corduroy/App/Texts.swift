import CoreLocation
import CoreMotion
import Foundation
import UIKit

/// Every sentence the rider reads, in one place. Plain words, no tech terms, no dashes. Numbers
/// (battery levels, intervals, times) come from the tracker and the server's settings, never from here.
enum Texts {
    /// A title and a line under it, for the cards on the main screen.
    struct Card: Equatable {
        var title: String
        var body: String
    }

    static func time(_ t: Int64, _ clock: ResortClock?) -> String {
        (clock ?? ResortClock(timeZone: .current)).timeText(t)
    }

    // MARK: - Start and Waiting

    /// Under "Start skiing". Names the resort when the group has just one.
    static func startHelper(resorts: [TrackerResort]) -> String {
        let names = resorts.filter { $0.resort.hidden != true }.map(\.resort.name)
        let place = names.count == 1 ? names[0] : "the mountain"
        return "Tap it from anywhere. It begins when you reach \(place) and stops on its own."
    }

    /// Auto start on and nothing running: no button, it starts by itself.
    static func autoReady(resorts: [TrackerResort]) -> Card {
        let names = resorts.filter { $0.resort.hidden != true }.map(\.resort.name)
        let place = names.count == 1 ? names[0] : "a mountain"
        return Card(title: "Ready for the mountain", body: "Hesh starts recording when you reach \(place) and stops on its own.")
    }

    /// "At <ski area>?" (0.9.0): a mountain the group has no map for yet.
    static func skiAreaTitle(_ name: String) -> String { "At \(name)?" }
    static let skiAreaBody = "Add it and Hesh tracks your day here, today and every time after."
    static let skiAreaFailed = "Couldn't add it. Check your connection and try again."

    static let waiting = Card(title: "Ready when you get there", body: "Recording begins when you reach a mountain.")

    // MARK: - Recording

    static func recordingTitle(_ s: MachineState, clock: ResortClock?) -> String {
        guard let start = s.sessionStart else { return "Recording" }
        return "Recording since \(time(start, clock))"
    }

    static func recordingDetail(_ s: MachineState, clock: ResortClock?) -> String {
        if let end = s.dayOverAt { return "Stops on its own at \(time(end, clock)) or when you leave." }
        return "Stops on its own when you leave."
    }

    // MARK: - Stopped on its own

    /// Left the resort or the lifts closed: the card that offers Start again. Nil for other stops.
    static func autoStopped(_ s: MachineState, clock: ResortClock?) -> Card? {
        guard s.state == .stopped, let note = s.note, let r = s.stopReason else { return nil }
        let waited = s.sessionStart == nil  // ended while Waiting: nothing was recorded
        switch r {
        case .dayOver:
            if waited {
                return Card(title: "Stopped waiting at \(time(note.t, clock))",
                            body: "The lifts are closed everywhere for today. Tap Start tomorrow when you head out.")
            }
            return Card(title: "Recording stopped at \(time(note.t, clock))",
                        body: "The lifts closed, so Hesh stopped on its own. Still skiing? Start again.")
        case .boundary:
            let resort = s.sessionResort?.resort.name ?? "the mountain"
            return Card(title: "Recording stopped at \(time(note.t, clock))",
                        body: "You left \(resort), so Hesh stopped on its own. Still skiing? Start again.")
        case .lowBattery, .user:
            return nil
        }
    }

    /// START when every resort's day is over (0.8.0): the day over card, and nothing was sent.
    static func dayOverRefused(at end: Int64) -> Card {
        Card(title: "The lifts are closed for today",
             body: "Every mountain stopped at \(time(end, nil)). Tap Start tomorrow when you head out.")
    }

    // MARK: - Battery

    /// Stopped at `battery_stop_pct` or below, so the phone can still call or text.
    static func batteryStopped(level: Int?, waited: Bool) -> Card {
        let at = level.map { " at \($0)%" } ?? ""
        return Card(title: waited ? "Stopped waiting\(at)" : "Recording stopped\(at)",
                    body: "So you still have enough battery to call or text. Charge up and tap Start, or keep going anyway.")
    }

    /// START at or below `battery_stop_pct`: the same card, before anything was recorded.
    static func batteryRefused(level: Int, stopPct: Int?) -> Card {
        let why = stopPct.map { "Hesh stops at \($0)%, so you still have enough battery to call or text." }
            ?? "So you still have enough battery to call or text."
        return Card(title: "Battery at \(level)%", body: why + " Charge up and tap Start, or start anyway.")
    }

    /// Below `battery_low_pct`: fewer points, the phone lasts the day.
    static func batterySaver(level: Int?, tunables: Tunables?) -> Card {
        let title = level.map { "Saving battery at \($0)%" } ?? "Saving battery"
        guard let t = tunables else {
            return Card(title: title, body: "Your dot moves less often now, so the phone lasts the day.")
        }
        return Card(title: title,
                    body: "Your dot now moves \(every(ms: t.batteryLowFixIntervalMs)) instead of \(every(ms: t.fixIntervalMs)), "
                        + "so the phone lasts the day.")
    }

    /// "every second", "every 30 seconds", "twice a second".
    static func every(ms: Int) -> String {
        let ms = max(1, ms)
        if ms < 1000 {
            let n = Int((1000 / Double(ms)).rounded())
            return n == 2 ? "twice a second" : "\(n) times a second"
        }
        if ms == 1000 { return "every second" }
        if ms % 1000 == 0 { return "every \(ms / 1000) seconds" }
        return String(format: "every %.1f seconds", Double(ms) / 1000)
    }

    // MARK: - Location

    /// Location went away while on (contract faults location_off, no_permission, approximate_location).
    static func locationLost(_ fault: TrackerFault, lastFix: Int64?, clock: ResortClock?) -> Card? {
        let title = lastFix.map { "Your dot stopped at \(time($0, clock))" } ?? "Your dot stopped"
        switch fault {
        case .locationOff:
            return Card(title: title, body: "Location got turned off on this phone. Turn it back on and Hesh picks up where you left off.")
        case .noPermission:
            return Card(title: title, body: "Location got turned off for Hesh. Turn it back on and Hesh picks up where you left off.")
        case .approximateLocation:
            return Card(title: "Your runs can't show up",
                        body: "Precise Location got turned off for Hesh. Turn it back on and Hesh picks up where you left off.")
        case .backgroundRestricted, .restartBlocked, .appClosed:
            return nil
        }
    }

    /// START without location.
    static func startNeedsLocation(phoneWide: Bool) -> Card {
        Card(title: "Hesh needs your location",
             body: phoneWide ? "Location is off on this phone. Turn it on, then tap Start."
                             : "Location is off for Hesh. Turn it on, then tap Start.")
    }

    static let startNeedsPrecise = Card(title: "Hesh needs Precise Location",
                                        body: "Without it Hesh can't tell your runs apart. Turn it on, then tap Start.")

    // MARK: - Other START answers

    /// The card for a START refusal that has no card of its own (no config, no resorts, a setup
    /// that can't be read).
    static func refusalCard(_ r: StartRefusal) -> Card {
        switch r {
        case .noConfig: return Card(title: "Can't reach the server yet", body: refusal(r))
        case .noResorts: return Card(title: "No mountain yet", body: refusal(r))
        case .badConfig: return Card(title: "Can't start here", body: refusal(r))
        case .alreadyTracking, .dayOver, .batteryLow: return Card(title: "Not started", body: refusal(r))
        }
    }

    /// What a refused START says, in one line (the log, and the body of the cards above).
    static func refusal(_ r: StartRefusal) -> String {
        switch r {
        case .alreadyTracking: return "Already on."
        case .noConfig: return "Can't reach the server yet. Connect to the internet once, then tap Start."
        case .noResorts: return "There's no mountain to ski yet. Ask whoever runs the server to add one."
        case .dayOver(let end): return dayOverRefused(at: end).body
        case .batteryLow(let pct): return batteryRefused(level: pct, stopPct: nil).body
        case .badConfig:
            return "This mountain's setup can't be read, so Hesh can't tell when the day ends. Ask whoever runs the server to check it."
        }
    }

    // MARK: - Notifications

    /// The notification when the tracker stops by itself. `waited`: it was Waiting, nothing recorded.
    static func stopNotice(_ r: StopReason, at t: Int64, waited: Bool, battery: Int?, resort session: ResortSummary?,
                           clock: ResortClock?, waitsAgain: Bool = false) -> String {
        let pct = battery.map { "at \($0)%" } ?? "low"
        switch r {
        case .boundary:
            if waitsAgain { return "You left \(session?.name ?? "the mountain"), so recording stopped. Head back up and Hesh starts again." }
            return "You left \(session?.name ?? "the mountain"), so recording stopped. Still skiing? Open Hesh and tap Start."
        case .dayOver:
            if waited { return "The lifts are closed everywhere for today, so Hesh stopped waiting. Tap Start tomorrow." }
            if let close = session?.liftsClose, let clock,
               let closeAt = clock.dayOverAt(dayOf: t, liftsClose: close, afterMin: 0) {
                return "The lifts closed at \(time(closeAt, clock)), so recording stopped at \(time(t, clock)). See you tomorrow."
            }
            return "The day is over, so recording stopped at \(time(t, clock))."
        case .lowBattery:
            return "Battery is \(pct), so Hesh stopped \(waited ? "waiting" : "recording") to leave enough for calls and texts. "
                + "Open Hesh to keep going anyway."
        case .user:
            return waited ? "Hesh stopped waiting." : "Recording stopped."
        }
    }

    // MARK: - Joining

    /// Under the color picker: "This is you on everyone's map. Maya, Sam, Jo and Rae are already in."
    static func alreadyIn(_ names: [String]) -> String {
        let base = "This is you on everyone's map."
        let n = names.filter { !$0.isEmpty }
        switch n.count {
        case 0: return base
        case 1: return base + " \(n[0]) is already in."
        case 2...4: return base + " \(n.dropLast().joined(separator: ", ")) and \(n.last!) are already in."
        default: return base + " \(n.prefix(3).joined(separator: ", ")) and \(n.count - 3) more are already in."
        }
    }

    /// "Three taps now" for the setup screen.
    static func taps(_ n: Int) -> String {
        let words = [1: "One tap", 2: "Two taps", 3: "Three taps", 4: "Four taps", 5: "Five taps"]
        return words[n] ?? "A few taps"
    }

    // MARK: - Small helpers

    static func noteLog(_ n: TransitionNote) -> String {
        var s = n.kind.rawValue
        if let m = n.meters { s += " \(Int(m)) m" }
        if let v = n.speed { s += String(format: " %.1f m/s", v) }
        if let sec = n.seconds { s += " after \(sec) s" }
        if let b = n.battery { s += " at \(b)%" }
        return s
    }

    static func authName(_ st: CLAuthorizationStatus) -> String {
        switch st {
        case .notDetermined: return "not asked yet"
        case .restricted: return "restricted"
        case .denied: return "off"
        case .authorizedAlways: return "Always"
        case .authorizedWhenInUse: return "While Using"
        @unknown default: return "unknown"
        }
    }

    static func motionName(_ st: CMAuthorizationStatus) -> String {
        switch st {
        case .notDetermined: return "not asked yet"
        case .restricted: return "restricted"
        case .denied: return "off"
        case .authorized: return "on"
        @unknown default: return "unknown"
        }
    }

    static func refreshName(_ st: UIBackgroundRefreshStatus) -> String {
        switch st {
        case .available: return "on"
        case .denied: return "off"
        case .restricted: return "restricted"
        @unknown default: return "unknown"
        }
    }

    static func ago(_ date: Date?, now: Date = Date()) -> String {
        guard let date else { return "not yet" }
        let s = Int(now.timeIntervalSince(date))
        if s < 60 { return "just now" }
        if s < 3600 { return "\(s / 60) min ago" }
        let f = DateFormatter()
        f.dateFormat = "h:mm a"
        f.locale = Locale(identifier: "en_US_POSIX")
        return f.string(from: date)
    }
}
