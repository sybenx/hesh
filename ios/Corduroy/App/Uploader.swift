import Foundation
import UIKit

/// Sends live pings, state events and detailed track batches.
///
/// - Live pings and events go over any network, right away.
/// - Track batches go as they are made, over any network (contract 0.5.2): every few minutes while
///   tracking, when a batch is full, and at the stop. Points are deleted only after the server
///   answers 200 for their batch.
/// - While tracking, the app stays running, so uploads use a normal session. When tracking is off
///   and the app is about to be suspended, what is left is handed to a background session so it
///   finishes on the hotel Wi-Fi with the app closed.
@MainActor
final class Uploader: ObservableObject {
    @Published private(set) var lastUploadAt: Date?
    @Published private(set) var lastPingAt: Date?
    @Published private(set) var lastPingFailed = false
    @Published private(set) var pendingPoints = 0
    @Published private(set) var lastProblem: String?

    var backgroundCompletion: (() -> Void)?
    /// Photos and videos share the background session (pieces described "media:...").
    weak var media: MediaService?

    private let store: TrackStore?
    private let model: AppModel
    private let network: NetworkMonitor
    private let paths: AppPaths
    private let log: DebugLog
    private var pumping = false
    private var flushAgain = false
    private var flushAgainBatches = false
    private var nextTry = Date.distantPast
    private var failures = 0
    private var lastFlush = Date.distantPast
    private var batchCap = Int.max
    /// Live pings go one at a time, in order; a failed state ping goes again before the rest.
    private var lane = PingLane()
    var statePingOwed: Bool { lane.stalled }
    /// A rough-fix START's waiting ping goes first and alone (0.8.5).
    private var gate = PingGate()
    private var bgDelegate: BackgroundUploadDelegate?
    private lazy var bgSession: URLSession = makeBackgroundSession()

    static let backgroundSessionID = "cc.aaro.corduroy.upload"

    init(store: TrackStore?, model: AppModel, network: NetworkMonitor, paths: AppPaths, log: DebugLog) {
        self.store = store
        self.model = model
        self.network = network
        self.paths = paths
        self.log = log
        refreshCounts()
    }

    func refreshCounts() {
        pendingPoints = store?.pendingPointCount() ?? 0
    }

    // MARK: - Live pings

    func sendPing(_ p: LivePing) {
        guard model.api() != nil, !model.needsRejoin else { return }
        guard gate.mayPing(p) else { return }  // goes once the waiting ping before it is answered
        if let e = lane.add(p) { post(e) }
    }

    /// A rough-fix START's `waiting` ping (0.8.5). It goes out alone: the riding state event and the
    /// pings and uploads asked for until it is answered wait for it, so the server sees the waiting
    /// ping first. If it can't be sent it is dropped, never sent after them.
    func sendLeadPing(_ p: LivePing) {
        guard model.api() != nil, !model.needsRejoin else { return }
        guard gate.lead() else {
            log.add("ping", "waiting ping dropped: the one before it is still out")
            return
        }
        if let e = lane.add(p, lead: true) { post(e) }
    }

    /// A state ping did not get through and waits in line; send it again (and what came after it).
    func resend() {
        guard model.api() != nil, !model.needsRejoin, let e = lane.retry() else { return }
        post(e)
    }

    /// Sends pings one at a time until the lane is empty or waits for a retry. Only one of these
    /// runs at once: the lane hands out a ping only when none is out.
    private func post(_ first: PingLane.Entry) {
        let task = BackgroundTask.begin("ping")
        Task {
            defer { task.end() }
            var next: PingLane.Entry? = first
            while let e = next { next = await send(e) }
        }
    }

    /// Sends one ping; returns the next one to send.
    private func send(_ e: PingLane.Entry) async -> PingLane.Entry? {
        let p = e.ping
        guard let api = model.api(), !model.needsRejoin else {
            let next = lane.failed(keep: false)
            if e.lead { leadDone() }
            return next
        }
        do {
            try await api.postLive(p)
            lastPingAt = Date()
            lastPingFailed = false
            if e.lead {
                log.add("ping", "waiting batt \(p.batt)% no fix, before riding (START on a rough fix)")
            } else {
                log.add("ping", "\(p.state.rawValue)\(p.reason.map { " (\($0.rawValue))" } ?? "") batt \(p.batt)%\(p.fix == nil ? " no fix" : "")\(p.away == nil ? "" : " away")")
            }
            let next = lane.sent()
            if e.lead { leadDone() }
            return next
        } catch {
            let f = error as? APIClient.Failure
            if f?.status == 401 { model.markUnauthorized() }
            if e.lead {
                log.add("ping", "waiting ping failed: \(error); dropped, riding goes on")
                let next = lane.failed(keep: false)
                leadDone()
                return next
            }
            lastPingFailed = true
            // A server from before contract 0.8.0 turns Waiting down: sending it again won't help.
            let unknownState = p.state == .waiting && (f?.status == 400 || f?.status == 422)
            let keep = PingLane.mayRetry(f) && (e.change || p.state != .riding)
            log.add("ping", "failed: \(error)\(unknownState ? " (this server doesn't know Waiting yet)" : "")\(keep ? "; goes again before the next one" : "")")
            return lane.failed(keep: keep)
        }
    }

    /// The lead ping was answered or failed: what waited for it goes now.
    private func leadDone() {
        let held = gate.answered()
        if held.upload { flush(reason: "after the waiting ping", force: true, batches: held.batches) }
        for q in held.pings { sendPing(q) }
    }

    // MARK: - Events

    func queue(event: EventIn) {
        store(event: event)
        flush(reason: "event", force: true, batches: false)
    }

    /// Save an event for upload without starting an upload now.
    func store(event: EventIn) {
        do {
            try store?.addEvent(event)
        } catch {
            log.add("upload", "could not save an event: \(error)")
        }
    }

    /// The app is being closed: try to get the last ping and events out within `timeout` seconds,
    /// blocking. Whatever doesn't make it stays queued (events) or is simply late (the ping).
    func sendBeforeExit(ping: LivePing?, events: [EventIn], timeout: TimeInterval) {
        guard let api = model.api(), !model.needsRejoin else { return }
        guard !gate.holding else {
            // Nothing may overtake a waiting ping still out (0.8.5): the events stay queued.
            log.add("upload", "closing: a waiting ping is still out; the rest goes on the next launch")
            return
        }
        // Earlier pings still out or waiting to go again: this one would overtake them.
        let lastPing = lane.idle ? ping : nil
        if ping != nil && lastPing == nil { log.add("upload", "closing: earlier pings are still going; the last one stays here") }
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = timeout
        c.timeoutIntervalForResource = timeout
        let session = URLSession(configuration: c)
        let group = DispatchGroup()
        var sent: [String] = []
        let lock = NSLock()
        func post(_ r: URLRequest, _ what: String) {
            group.enter()
            session.dataTask(with: r) { _, response, _ in
                if let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) {
                    lock.lock(); sent.append(what); lock.unlock()
                }
                group.leave()
            }.resume()
        }
        if let lastPing, let body = try? APIClient.encoder().encode(lastPing) {
            post(api.request("api/live", method: "POST", json: body, timeout: timeout), "ping")
        }
        if !events.isEmpty, let body = try? APIClient.encoder().encode(APIClient.EventsBody(events: events)) {
            post(api.request("api/events", method: "POST", json: body, timeout: timeout), "events")
        }
        _ = group.wait(timeout: .now() + timeout)
        session.invalidateAndCancel()
        lock.lock(); let done = sent; lock.unlock()
        if done.contains("events") { try? store?.deleteEvents(events.map(\.id)) }
        log.add("upload", "closing: sent \(done.isEmpty ? "nothing" : done.joined(separator: " and "))")
    }

    // MARK: - Batches

    /// The toggle only covers full-size photos and videos (0.5.2). Their pieces already with iOS keep
    /// the old network rule: take them back so they go again under the new one.
    func cellSettingChanged() {
        log.add("upload", "full-size photos and videos over cell \(model.cellUpload ? "on" : "off")")
        bgSession.getAllTasks { tasks in
            for t in tasks where (t.taskDescription ?? "").hasPrefix("media:") && (t.taskDescription ?? "").contains(":original:") {
                t.cancel()
            }
        }
    }

    /// While tracking: every few minutes, and as soon as a full batch is waiting.
    static let periodicFlushS: TimeInterval = 180

    func maybePeriodicFlush() {
        let full = (store?.unbatchedCount() ?? 0) >= (model.config?.tunables.batchMaxPoints ?? 3600)
        if full || Date().timeIntervalSince(lastFlush) > Uploader.periodicFlushS {
            flush(reason: full ? "full batch" : "periodic")
        }
    }

    /// Events always; track batches too unless `batches` is false (a state event alone should not
    /// cut a one-point batch). Any network will do.
    func flush(reason: String, force: Bool = false, batches: Bool = true) {
        guard store != nil, model.identity != nil, !model.needsRejoin, network.isOnline else { return }
        guard gate.mayUpload(batches: batches) else { return }  // runs once the waiting ping is answered
        if pumping {
            // Asked again mid-upload (a state change, say): go once more right after.
            if force {
                flushAgain = true
                flushAgainBatches = flushAgainBatches || batches
            }
            return
        }
        if !force && Date() < nextTry { return }
        pumping = true
        if batches { lastFlush = Date() }
        let task = BackgroundTask.begin("upload")
        Task {
            await sendEvents()
            if batches { await sendBatches() }
            pumping = false
            refreshCounts()
            task.end()
            if flushAgain {
                let again = flushAgainBatches
                flushAgain = false
                flushAgainBatches = false
                flush(reason: "again", force: true, batches: again)
            }
        }
    }

    private func sendEvents() async {
        guard let store, let api = model.api() else { return }
        for _ in 0..<20 {
            // A waiting ping went out meanwhile (0.8.5): the rest goes after its answer.
            guard gate.mayUpload(batches: false) else { return }
            let evs = store.pendingEvents(limit: 200)
            guard !evs.isEmpty else { return }
            do {
                let r = try await api.postEvents(evs)
                try? store.deleteEvents(evs.map(\.id))
                log.add("upload", "events: \(evs.count) sent, \(r.accepted) new, \(r.duplicates) repeats, \(r.rejected) rejected")
            } catch let e as APIClient.Failure {
                if e.status == 401 { model.markUnauthorized(); return }
                if e.status == 422 {
                    // The server could not read the list at all; retrying the same bytes never helps.
                    try? store.deleteEvents(evs.map(\.id))
                    log.add("upload", "events: server could not read \(evs.count) events; dropped them")
                    continue
                }
                backoff("events: \(e)")
                return
            } catch {
                backoff("events: \(error)")
                return
            }
        }
    }

    private func sendBatches() async {
        guard let store, let api = model.api() else { return }
        let maxPoints = max(50, min(model.config?.tunables.batchMaxPoints ?? 3600, batchCap))
        for _ in 0..<40 {
            var batch = store.openBatches().first { !$0.background && !$0.quarantined }
            if batch == nil, store.unbatchedCount() > 0 {
                batch = try? store.makeBatch(id: UUID().uuidString.lowercased(), maxPoints: maxPoints, now: nowMs())
            }
            guard let b = batch else { break }
            guard let file = batchFile(b) else {
                log.add("upload", "could not write batch \(short(b.id)); will retry")
                backoff("batch file")
                break
            }
            do {
                let r = try await api.postBatch(id: b.id, file: file)
                confirm(b, result: r)
                failures = 0
            } catch let e as APIClient.Failure {
                store.noteBatchFailure(b.id, e.description)
                switch e.status {
                case 401:
                    model.markUnauthorized()
                    return
                case 413:
                    try? store.releaseBatch(b.id)
                    try? FileManager.default.removeItem(at: file)
                    batchCap = max(50, b.count / 2)
                    log.add("upload", "batch too large for the server; trying \(batchCap) points")
                    continue
                case 422:
                    // The server can't read this one at all. Keep its points, set it aside so it
                    // doesn't hold up the rest, and try it again on the next launch.
                    store.setBatchQuarantined(b.id, true)
                    log.add("upload", "batch \(short(b.id)) set aside: the server could not read it (422); \(b.count) points kept, later batches go on")
                    continue
                default:
                    backoff("batch \(short(b.id)): \(e)")
                    return
                }
            } catch {
                backoff("batch \(short(b.id)): \(error)")
                return
            }
        }
    }

    private func confirm(_ b: TrackStore.BatchInfo, result r: BatchResult?) {
        do {
            try store?.confirmBatch(b.id)
        } catch {
            log.add("upload", "could not clear sent batch \(short(b.id)): \(error)")
        }
        try? FileManager.default.removeItem(at: paths.batches.appendingPathComponent("\(b.id).ndjson.gz"))
        lastUploadAt = Date()
        lastProblem = nil
        let detail = r.map { ": \($0.accepted) new, \($0.duplicates) repeats, \($0.dropped) outside trip, \($0.rejected) rejected" } ?? ""
        log.add("upload", "batch \(short(b.id)) of \(b.count) points stored\(detail)")
        refreshCounts()
    }

    private func backoff(_ why: String, minimum: TimeInterval = 0) {
        failures += 1
        let wait = max(minimum, min(900, 30 * pow(2, Double(min(failures - 1, 5)))))
        nextTry = Date().addingTimeInterval(wait)
        lastProblem = "Not uploaded yet. Trying again in \(max(1, Int(wait / 60))) min."
        log.add("upload", "\(why); next try in \(Int(wait)) s")
    }

    /// The gzipped NDJSON for a batch, written once and reused for retries.
    private func batchFile(_ b: TrackStore.BatchInfo) -> URL? {
        let url = paths.batches.appendingPathComponent("\(b.id).ndjson.gz")
        if FileManager.default.fileExists(atPath: url.path) { return url }
        guard let store, let points = try? store.points(inBatch: b.id), !points.isEmpty,
              let gz = Gzip.compress(NDJSON.encode(points)) else { return nil }
        do {
            try gz.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            return url
        } catch {
            return nil
        }
    }

    // MARK: - Background session

    /// Called when the app goes to the background without tracking (it will be suspended soon).
    func handOffToBackground(reason: String) {
        guard let store, let api = model.api(), !model.needsRejoin else { return }
        let maxPoints = max(50, min(model.config?.tunables.batchMaxPoints ?? 3600, batchCap))
        while store.unbatchedCount() > 0,
              (try? store.makeBatch(id: UUID().uuidString.lowercased(), maxPoints: maxPoints, now: nowMs())) != nil {}
        var handed = 0
        for b in store.openBatches() where !b.background && !b.quarantined {
            guard let file = batchFile(b) else { continue }
            let t = bgSession.uploadTask(with: api.batchRequest(id: b.id), fromFile: file)
            t.taskDescription = "batch:\(b.id)"
            t.resume()
            store.setBatchBackground(b.id, true)
            handed += 1
        }
        // Events never overtake a waiting ping still out (0.8.5); they go after its answer.
        let evs = gate.holding ? [] : store.pendingEvents(limit: 500)
        if !evs.isEmpty, let body = try? APIClient.encoder().encode(APIClient.EventsBody(events: evs)) {
            let file = paths.batches.appendingPathComponent("events-\(UUID().uuidString.lowercased()).json")
            if (try? body.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])) != nil {
                var req = api.request("api/events", method: "POST", json: nil)
                req.setValue("application/json", forHTTPHeaderField: "Content-Type")
                let t = bgSession.uploadTask(with: req, fromFile: file)
                t.taskDescription = "events:\(file.lastPathComponent):" + evs.map(\.id).joined(separator: ",")
                t.resume()
            }
        }
        if handed > 0 || !evs.isEmpty {
            log.add("upload", "handed \(handed) batches and \(evs.count) events to iOS to finish (\(reason))")
        }
        media?.handOffToBackground()
    }

    /// One more upload for the background session (photo and video pieces).
    func enqueueBackground(_ request: URLRequest, file: URL, description: String) {
        let t = bgSession.uploadTask(with: request, fromFile: file)
        t.taskDescription = description
        t.resume()
    }

    /// Make sure the background session exists (iOS relaunched the app for it).
    func touchBackgroundSession() { _ = bgSession }

    /// After a launch: batches marked as with iOS but no longer queued there go back to normal, and
    /// set-aside batches get one more try.
    func reconcileBackgroundTasks() {
        store?.clearQuarantine()
        bgSession.getAllTasks { [weak self] tasks in
            let live = Set(tasks.compactMap { t -> String? in
                guard let d = t.taskDescription, d.hasPrefix("batch:") else { return nil }
                return String(d.dropFirst(6))
            })
            let liveMedia = Set(tasks.compactMap { t -> String? in
                guard let d = t.taskDescription, d.hasPrefix("media:") else { return nil }
                return d.split(separator: ":").dropFirst().first.map(String.init)
            })
            DispatchQueue.main.async {
                guard let self, let store = self.store else { return }
                for b in store.openBatches() where b.background && !live.contains(b.id) {
                    store.setBatchBackground(b.id, false)
                }
                self.media?.reconcileBackground(live: liveMedia)
            }
        }
    }

    fileprivate func backgroundTaskFinished(description: String, response: HTTPURLResponse?, error: String?, body: Data?) {
        let status = response?.statusCode
        if description.hasPrefix("media:") {
            media?.backgroundPieceFinished(description: description, response: response, body: body, error: error)
            return
        }
        if description.hasPrefix("batch:") {
            let id = String(description.dropFirst(6))
            guard let b = store?.openBatches().first(where: { $0.id == id }) else { return }
            if status == 200 {
                confirm(b, result: body.flatMap { try? JSONDecoder().decode(BatchResult.self, from: $0) })
            } else {
                store?.setBatchBackground(id, false)
                store?.noteBatchFailure(id, error ?? "HTTP \(status ?? 0)")
                if status == 401 { model.markUnauthorized() }
                log.add("upload", "background batch \(short(id)) not stored (\(error ?? "HTTP \(status ?? 0)"))")
            }
        } else if description.hasPrefix("events:") {
            let parts = description.split(separator: ":", maxSplits: 2).map(String.init)
            if parts.count == 3 {
                try? FileManager.default.removeItem(at: paths.batches.appendingPathComponent(parts[1]))
                if status == 200 {
                    let ids = parts[2].split(separator: ",").map(String.init)
                    try? store?.deleteEvents(ids)
                    log.add("upload", "background events stored (\(ids.count))")
                }
            }
        }
        refreshCounts()
    }

    fileprivate func backgroundEventsFinished() {
        let done = backgroundCompletion
        backgroundCompletion = nil
        done?()
    }

    private func makeBackgroundSession() -> URLSession {
        let c = URLSessionConfiguration.background(withIdentifier: Uploader.backgroundSessionID)
        c.isDiscretionary = false
        c.sessionSendsLaunchEvents = true
        c.allowsCellularAccess = true  // each request says what it may use (full-size media: the toggle)
        let d = BackgroundUploadDelegate()
        d.owner = self
        bgDelegate = d
        let q = OperationQueue()
        q.maxConcurrentOperationCount = 1
        return URLSession(configuration: c, delegate: d, delegateQueue: q)
    }

    private func short(_ id: String) -> String { String(id.prefix(8)) }
}

/// Collects response bodies for background upload tasks and reports completions on the main queue.
final class BackgroundUploadDelegate: NSObject, URLSessionDataDelegate {
    weak var owner: Uploader?
    private var bodies: [Int: Data] = [:]  // touched only on the session's serial delegate queue

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        bodies[dataTask.taskIdentifier, default: Data()].append(data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let response = task.response as? HTTPURLResponse
        let description = task.taskDescription ?? ""
        let body = bodies.removeValue(forKey: task.taskIdentifier)
        let message = error.map { e -> String in
            let ns = e as NSError
            return "\(ns.domain) \(ns.code): \(ns.localizedDescription)"
        }
        DispatchQueue.main.async { [weak self] in
            self?.owner?.backgroundTaskFinished(description: description, response: response, error: message, body: body)
        }
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        DispatchQueue.main.async { [weak self] in
            self?.owner?.backgroundEventsFinished()
        }
    }
}

/// A little extra time to finish a request when the app is about to be suspended.
@MainActor
struct BackgroundTask {
    let id: UIBackgroundTaskIdentifier

    static func begin(_ name: String) -> BackgroundTask {
        var taskID = UIBackgroundTaskIdentifier.invalid
        taskID = UIApplication.shared.beginBackgroundTask(withName: name) {
            UIApplication.shared.endBackgroundTask(taskID)
            taskID = .invalid
        }
        return BackgroundTask(id: taskID)
    }

    func end() {
        if id != .invalid { UIApplication.shared.endBackgroundTask(id) }
    }
}

func nowMs() -> Int64 { Int64((Date().timeIntervalSince1970 * 1000).rounded()) }
