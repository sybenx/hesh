import Foundation

/// Tells the server whether this phone can record by itself, and sends its log (contract 0.9.29),
/// so a problem shows without the phone in hand. Called whenever the app is awake anyway: on
/// screen, after new settings, and every minute or so while tracking. Never wakes the phone.
@MainActor
final class PhoneReporter {
    private let services: AppServices
    private var busy = false
    /// Per device, so someone joining anew on this phone is reported at once.
    private var key: String { "phoneReport." + (services.model.identity?.deviceId ?? "") }

    init(_ services: AppServices) { self.services = services }

    private var sent: PhoneHealth.Report? {
        get { UserDefaults.standard.data(forKey: key).flatMap { try? JSONDecoder().decode(PhoneHealth.Report.self, from: $0) } }
        set { UserDefaults.standard.set(newValue.flatMap { try? JSONEncoder().encode($0) }, forKey: key) }
    }

    func sendIfDue() {
        guard !busy, services.model.identity != nil, !services.model.needsRejoin, let api = services.model.api() else { return }
        let t = services.tracker
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?"
        let next = PhoneHealth.Report(
            t: nowMs(), appVersion: version,
            problems: PhoneHealth.problems(.init(
                locationOn: t.locationServicesEnabled, allowed: SetupChecks.canStart(t), precise: t.preciseLocation,
                always: t.authStatus == .authorizedAlways, keepRunning: SetupChecks.keepRunning(t),
                notifications: SetupChecks.notifications(services.notifier), autoTrack: t.autoTrack)),
            worksUntil: services.installExpires.map { Int64($0.timeIntervalSince1970 * 1000) })
        guard PhoneHealth.due(sent: sent, next: next) else { return }
        busy = true
        let log = services.log
        Task {
            defer { busy = false }
            do {
                try await api.putPhoneHealth(next)
                sent = next
                log.add("phone", "check sent: \(next.problems.isEmpty ? "all set" : next.problems.joined(separator: ", "))")
                try await api.postDeviceLog(PhoneHealth.logBody(header: AppLog.header(), log: log.fullText()))
            } catch {
                log.add("phone", "check or log not sent: \(error)")
            }
        }
    }
}
