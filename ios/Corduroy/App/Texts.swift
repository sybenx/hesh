import CoreLocation
import CoreMotion
import Foundation
import UIKit

/// The native sentences people read: notifications and short notes over the map (everything else
/// is the web map's). Plain words, no tech terms, no dashes, Android's words wherever Android says
/// the same thing. Numbers (battery levels, times) come from the tracker, never from here.
enum Texts {
    /// A title and a line under it.
    struct Card: Equatable {
        var title: String
        var body: String
    }

    /// "At <ski area>?" (0.9.0) couldn't add the resort.
    static let skiAreaFailed = "Couldn't add it. Check your connection and try again."

    /// START without location.
    static func startNeedsLocation(phoneWide: Bool) -> Card {
        Card(title: "Hesh needs your location",
             body: phoneWide ? "Location is off on this phone. Turn it on, then tap Start."
                             : "Location is off for Hesh. Turn it on, then tap Start.")
    }

    /// What a refused START says, in one line (the log, and the note over the map for the
    /// refusals that have no card on the map).
    static func refusal(_ r: StartRefusal) -> String {
        switch r {
        case .alreadyTracking: return "Already on."
        case .noConfig: return "Can't reach the server yet. Connect to the internet once, then tap Start."
        case .noResorts: return "There's no mountain to ski yet. Ask whoever runs the server to add one."
        case .dayOver: return "The lifts are closed for today. Tap Start tomorrow when you head out."
        case .batteryLow(let pct):
            return "Battery at \(pct)%, so Hesh didn't start. Charge up and tap Start, or start anyway."
        case .badConfig:
            return "This mountain's setup can't be read, so Hesh can't tell when the day ends. Ask whoever runs the server to check it."
        }
    }

    // MARK: - Notifications

    /// The notification when the tracker stops by itself: Android's words. `waited`: it was
    /// Waiting, nothing recorded (an iPhone-only case: Android has no notice for it).
    static func stopNotice(_ r: StopReason, at t: Int64, waited: Bool, battery: Int?, resort session: ResortSummary?,
                           clock: ResortClock?, waitsAgain: Bool = false) -> Card {
        let place = session?.name ?? "the resort"
        let saved = "So you still have enough battery to call or text. Charge up and tap Start, or keep going anyway."
        switch r {
        case .boundary:
            return Card(title: waited ? "Hesh stopped waiting" : "Recording stopped: you left \(place)",
                        body: waitsAgain ? "Head back up and Hesh starts again." : "Still skiing? Open Hesh and tap Start.")
        case .dayOver:
            if waited {
                return Card(title: "Hesh stopped waiting", body: "The lifts are closed everywhere for today. Tap Start tomorrow.")
            }
            return Card(title: "Recording stopped for today", body: "The lifts closed at \(place), so Hesh stopped on its own.")
        case .lowBattery:
            let at = battery.map { " at \($0)%" } ?? ""
            return Card(title: waited ? "Stopped waiting\(at)" : "Recording stopped\(at)", body: saved)
        case .user:
            return Card(title: waited ? "Hesh stopped waiting" : "You stopped recording", body: "")
        }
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
}
