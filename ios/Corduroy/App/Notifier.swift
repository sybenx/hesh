import Foundation
import UserNotifications

/// Local notifications: tracking ended, the safety net when tracking dies without a word, and
/// permission changes that stop tracking from working.
@MainActor
final class Notifier: NSObject, ObservableObject, UNUserNotificationCenterDelegate {
    enum ID {
        static let stop = "tracking-ended"
        static let watchdog = "tracking-silent"
        static let closed = "app-closed"
        static let resumed = "tracking-again"
        static let permission = "permission"
        static let install = "install-ends"
    }

    enum PermissionProblem {
        case whileUsing, locationOff, approximate
    }

    @Published private(set) var status: UNAuthorizationStatus = .notDetermined
    private let center = UNUserNotificationCenter.current()
    private let log: DebugLog

    init(log: DebugLog) {
        self.log = log
        super.init()
        center.delegate = self
        Task { await refreshStatus() }
    }

    func refreshStatus() async {
        let s = await center.notificationSettings()
        status = s.authorizationStatus
    }

    /// Asks once. Returns whether notifications can show.
    @discardableResult
    func requestIfUndetermined() async -> Bool {
        await refreshStatus()
        if status == .notDetermined {
            let ok = (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
            log.add("notify", "notifications \(ok ? "allowed" : "not allowed")")
            await refreshStatus()
        }
        return status == .authorized || status == .provisional || status == .ephemeral
    }

    // MARK: - What the rider sees

    /// Recording stopped on its own (Texts.stopNotice: Android's words).
    func trackingEnded(_ notice: Texts.Card) {
        post(ID.stop, title: notice.title, body: notice.body)
        disarmWatchdog()
    }

    /// The safety net: a notification scheduled `seconds` ahead and pushed back every minute
    /// while the tracker runs. If the app dies or stalls, it goes off and the rider knows.
    func armWatchdog(after seconds: Int, waiting: Bool) {
        let c = UNMutableNotificationContent()
        c.title = waiting ? "Hesh stopped waiting" : "Recording stopped"
        c.body = waiting ? "Hesh can't tell when you reach the mountain. Open it so recording starts when you get there."
                         : "Hesh stopped recording. Open it to keep going."
        c.sound = .default
        let trigger = UNTimeIntervalNotificationTrigger(timeInterval: TimeInterval(max(60, seconds)), repeats: false)
        center.add(UNNotificationRequest(identifier: ID.watchdog, content: c, trigger: trigger)) { [log] err in
            if let err { log.add("notify", "could not schedule the safety net: \(err.localizedDescription)") }
        }
    }

    func disarmWatchdog() {
        center.removePendingNotificationRequests(withIdentifiers: [ID.watchdog])
    }

    /// Swiped away (or closed by iOS) while on. The process is about to end, so this waits
    /// (at most 2 s, off the main queue's callbacks) until iOS has the notification.
    func appClosedWhileTracking(waiting: Bool) {
        disarmWatchdog()
        let c = UNMutableNotificationContent()
        c.title = "Hesh was closed"
        c.body = waiting ? "It won't start recording at the mountain. Open Hesh to keep waiting."
                         : "Recording stopped. Open Hesh to keep recording your day."
        c.sound = .default
        let done = DispatchSemaphore(value: 0)
        center.add(UNNotificationRequest(identifier: ID.closed, content: c, trigger: nil)) { _ in done.signal() }
        if done.wait(timeout: .now() + 2) == .timedOut {
            log.add("notify", "closing notice may not have reached iOS in time")
        }
    }

    /// The tracker came back by itself after the app was closed. Replaces the bad news, if it was shown.
    func resumedAfterRestart(waiting: Bool) {
        center.getDeliveredNotifications { [weak self] delivered in
            let ids = Set(delivered.map(\.request.identifier))
            let hadBadNews = ids.contains(ID.closed) || ids.contains(ID.watchdog)
            DispatchQueue.main.async {
                guard let self else { return }
                self.center.removeDeliveredNotifications(withIdentifiers: [ID.closed, ID.watchdog])
                if hadBadNews {
                    if waiting {
                        self.post(ID.resumed, title: "Waiting again", body: "Hesh starts recording when you reach the mountain.")
                    } else {
                        self.post(ID.resumed, title: "Recording again", body: "Hesh is recording your day again.")
                    }
                }
            }
        }
    }

    func clearClosedNotices() {
        center.removeDeliveredNotifications(withIdentifiers: [ID.closed, ID.watchdog, ID.resumed])
    }

    func permissionProblem(_ p: PermissionProblem) {
        switch p {
        case .whileUsing:
            post(ID.permission, title: "Location is set to While Using",
                 body: "Hesh keeps going for now. Set Location to Always so Hesh can restart by itself.")
        case .locationOff:
            post(ID.permission, title: "Location is off for Hesh",
                 body: "Your dot stopped. Turn Location back on and Hesh picks up where you left off.")
        case .approximate:
            post(ID.permission, title: "Precise Location is off",
                 body: "Your runs won't show up. Turn on Precise Location for Hesh in Settings.")
        }
    }

    /// A reminder a day before this install stops opening. Set at every launch and return to the
    /// screen; a new one replaces the old.
    func scheduleInstallReminder(expires: Date?) {
        guard let expires, let fire = InstallInfo.reminderDate(expires: expires, now: Date()) else {
            center.removePendingNotificationRequests(withIdentifiers: [ID.install])
            return
        }
        let c = UNMutableNotificationContent()
        c.title = "Hesh needs a reinstall"
        c.body = InstallInfo.warningText(expires, now: fire)
        c.sound = .default
        let trigger = UNTimeIntervalNotificationTrigger(timeInterval: fire.timeIntervalSinceNow, repeats: false)
        center.add(UNNotificationRequest(identifier: ID.install, content: c, trigger: trigger)) { [log] err in
            if let err { log.add("notify", "could not set the reinstall reminder: \(err.localizedDescription)") }
        }
    }

    private func post(_ id: String, title: String, body: String) {
        let c = UNMutableNotificationContent()
        c.title = title
        c.body = body
        c.sound = .default
        let allowed = status == .authorized || status == .provisional || status == .ephemeral
        center.add(UNNotificationRequest(identifier: id, content: c, trigger: nil)) { [log] err in
            if let err {
                log.add("notify", "could not show \"\(title)\": \(err.localizedDescription)")
            } else {
                log.add("notify", allowed ? "shown: \(title)" : "not shown (notifications are off): \(title)")
            }
        }
    }

    // Show banners even while Hesh is on screen.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                            withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .list, .sound])
    }
}
