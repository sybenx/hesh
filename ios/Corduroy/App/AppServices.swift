import Foundation
import UIKit

/// Where the app keeps its files: Application Support/Corduroy (the app's first name, kept so
/// nothing moves). Files are readable after the first unlock, so a relaunch by iOS in the
/// background (phone locked in a pocket) still works.
struct AppPaths {
    let dir: URL

    init() {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        dir = base.appendingPathComponent("Corduroy", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true,
                                                 attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        for folder in [batches, mediaPreviews, mediaOriginals, mediaPieces] {
            try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true,
                                                     attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        }
        var excluded = dir
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? excluded.setResourceValues(values)
    }

    var log: URL { dir.appendingPathComponent("log.txt") }
    var state: URL { dir.appendingPathComponent("tracker-state.json") }
    var config: URL { dir.appendingPathComponent("tracker-config.json") }
    var identity: URL { dir.appendingPathComponent("identity.json") }
    var database: URL { dir.appendingPathComponent("track.sqlite") }
    var batches: URL { dir.appendingPathComponent("batches", isDirectory: true) }
    /// Small JPEGs waiting to go up (kept until the item is done: the server holds us to their bytes).
    var mediaPreviews: URL { dir.appendingPathComponent("media", isDirectory: true) }
    /// The one full-size photo copy being sent. In Caches: iOS may clear it, and it is copied again.
    var mediaOriginals: URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("corduroy-media", isDirectory: true)
    }
    /// Single upload pieces (at most `max_chunk_bytes` each) handed to iOS to send with the app
    /// closed. Not in Caches: iOS must still find them when it gets to them.
    var mediaPieces: URL { dir.appendingPathComponent("pieces", isDirectory: true) }
}

/// The app's long-lived objects. Built once at launch, before any UI, because iOS may relaunch the
/// app in the background (location event, finished upload) with no screen at all.
@MainActor
final class AppServices {
    static let shared = AppServices()

    let paths: AppPaths
    let log: DebugLog
    let store: TrackStore?
    let model: AppModel
    let network: NetworkMonitor
    let notifier: Notifier
    let uploader: Uploader
    let tracker: TrackerController
    let media: MediaService
    /// Raw motion files (0.9.16).
    let motionUploader: MotionUploader
    let account: AccountService
    /// When this install stops opening (free signing lasts 7 days), nil when there is no profile.
    let installExpires: Date?
    private var foregroundObserver: NSObjectProtocol?

    private init() {
        paths = AppPaths()
        log = DebugLog(url: paths.log)
        var opened: TrackStore?
        do {
            opened = try TrackStore(path: paths.database.path)
        } catch {
            log.add("store", "could not open the track database: \(error)")
        }
        store = opened
        model = AppModel(paths: paths, log: log)
        network = NetworkMonitor()
        notifier = Notifier(log: log)
        uploader = Uploader(store: store, model: model, network: network, paths: paths, log: log)
        tracker = TrackerController(paths: paths, log: log, store: store, model: model,
                                    uploader: uploader, notifier: notifier, network: network)
        media = MediaService(store: store, model: model, network: network, paths: paths, log: log)
        motionUploader = MotionUploader(model: model, network: network, store: store, recorder: tracker.motionRecorder, log: log)
        account = AccountService(model: model, log: log)
        #if DEBUG
        // Simulator builds have no profile; `-CorduroyTestInstallHours 30` pretends one ends then.
        let testHours = UserDefaults.standard.double(forKey: "CorduroyTestInstallHours")
        installExpires = testHours > 0 ? Date().addingTimeInterval(testHours * 3600) : InstallInfo.expirationDate()
        #else
        installExpires = InstallInfo.expirationDate()
        #endif
        if let d = installExpires {
            let reminder = InstallInfo.reminderDate(expires: d, now: Date())
            log.add("app", "install works until \(ISO8601DateFormatter().string(from: d))"
                    + (reminder.map { ", reminder at \(ISO8601DateFormatter().string(from: $0))" } ?? ", too late for a reminder"))
        } else {
            log.add("app", "install has no end date (no provisioning profile)")
        }
        wire()
    }

    private func wire() {
        notifier.scheduleInstallReminder(expires: installExpires)
        foregroundObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { _ in
            // Notifications may have been allowed since: set the reminder again (it replaces itself).
            onMain {
                let s = AppServices.shared
                s.notifier.scheduleInstallReminder(expires: s.installExpires)
                s.media.refreshAccess()
                s.media.sweep(reason: "back on screen")
                s.motionUploader.pump(reason: "back on screen")
            }
        }
        model.onConfig = { [weak tracker] c in tracker?.configUpdated(c) }
        model.onCellChanged = { [weak uploader, weak media] in
            uploader?.cellSettingChanged()
            media?.cellSettingChanged()
        }
        model.onSharePhotosChanged = { [weak media] in media?.sharePhotosChanged() }
        tracker.onTrackingChanged = { [weak media] tracking, at in
            if tracking { media?.trackingStarted(at: at) } else { media?.trackingStopped(at: at) }
        }
        tracker.onTick = { [weak media, weak motionUploader] in
            media?.pump(reason: "periodic")
            motionUploader?.pump(reason: "periodic")
        }
        tracker.motionRecorder.onFileDone = { [weak motionUploader] in motionUploader?.pump(reason: "file done") }
        uploader.media = media
        media.enqueueBackground = { [weak uploader] request, file, description in
            uploader?.enqueueBackground(request, file: file, description: description)
        }
        network.onChange = { [weak self] in
            guard let self else { return }
            self.log.add("net", self.network.summary)
            if self.network.isOnline {
                Task { await self.model.refreshConfig(reason: "online") }
                self.uploader.flush(reason: "online")
                self.media.pump(reason: "online", force: true)
                self.motionUploader.pump(reason: "online")
                self.tracker.resendStatePingIfOwed()
            }
        }
    }

    /// Debug-build hooks for the simulator route test, set with launch arguments
    /// (`-CorduroyTestServer http://127.0.0.1:8787` and friends). Web pages cannot set these.
    func applyTestHooks() {
        #if DEBUG
        let d = UserDefaults.standard
        if let server = d.string(forKey: "CorduroyTestServer"), model.identity == nil {
            model.serverText = server
        }
        if d.bool(forKey: "CorduroyTestSkipSetup") { model.setupDone = true }
        if d.bool(forKey: "CorduroyTestAskPhotos") { Task { await media.requestAccess() } }
        if let join = d.string(forKey: "CorduroyTestJoin"), model.identity == nil {
            let parts = join.split(separator: "|").map(String.init)
            if parts.count == 3 {
                Task {
                    do {
                        _ = try await model.lookup(code: parts[0])
                        try await model.joinNew(code: parts[0], name: parts[1], color: parts[2])
                        log.add("test", "joined as \(parts[1])")
                        if d.bool(forKey: "CorduroyTestAvatar") { await account.setTestPicture() }
                        if d.bool(forKey: "CorduroyTestStart") { tracker.startTapped() }
                    } catch {
                        log.add("test", "test join failed: \(error)")
                    }
                }
                return
            }
        }
        if d.bool(forKey: "CorduroyTestStart"), model.identity != nil, !tracker.isActive {
            tracker.startTapped()
        }
        if let scene = d.string(forKey: "CorduroyTestScene"), model.identity != nil {
            tracker.showTestScene(scene)
        }
        #endif
    }
}
