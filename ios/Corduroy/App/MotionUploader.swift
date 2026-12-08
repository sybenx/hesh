import Foundation

/// Raw motion files (contract 0.9.16) to the server: like full-size photos, on Wi-Fi or with the
/// rider's cell toggle, one file at a time, oldest first, and never ahead of track points, events
/// or photo previews. A file is deleted once the server has all of it, or when it refuses it for
/// good. Runs while the app is running (tracking keeps it running); what is left waits for the
/// next time.
@MainActor
final class MotionUploader {
    private let model: AppModel
    private let network: NetworkMonitor
    private let store: TrackStore?
    private let recorder: MotionRecorder
    private let log: DebugLog
    private var pumping = false
    private var nextTry = Date.distantPast
    private var failures = 0

    init(model: AppModel, network: NetworkMonitor, store: TrackStore?, recorder: MotionRecorder, log: DebugLog) {
        self.model = model
        self.network = network
        self.store = store
        self.recorder = recorder
        self.log = log
    }

    private enum Outcome { case done, drop(String), wait(String) }

    func pump(reason: String) {
        guard !pumping, Date() >= nextTry, model.identity != nil, !model.needsRejoin,
              let s = model.config?.tunables.motion, s.upload else { return }
        guard MotionRules.mayUpload(bulkAllowed: network.allowsBulk(cell: model.cellUpload), s) else { return }
        pumping = true
        let task = BackgroundTask.begin("motion")
        Task {
            await sendAll(s)
            pumping = false
            task.end()
        }
    }

    private func othersFirst() -> Bool {
        guard let store else { return false }
        let previews = store.mediaJobs().filter { !$0.previewDone && $0.dropped == nil }.count
        return MotionRules.othersFirst(points: store.pendingPointCount(), events: store.eventCount(), previews: previews)
    }

    private func sendAll(_ s: MotionSettings) async {
        let dir = recorder.dir
        if MotionFiles.recover(dir, writing: recorder.writing) > 0 { log.add("motion", "kept a file left open") }
        var sent = 0
        var bytes: Int64 = 0
        defer { if sent > 0 { log.add("motion", "sent \(sent) motion files (\(bytes / 1024) KB)") } }
        for (url, name) in MotionFiles.closed(dir) {
            guard MotionRules.mayUpload(bulkAllowed: network.allowsBulk(cell: model.cellUpload), s),
                  !model.needsRejoin, let api = model.api() else { return }
            if othersFirst() { return }  // their uploads come back here through the periodic pump
            let size = MotionFiles.size(url)
            switch await send(api, url, name, size: size) {
            case .done:
                sent += 1
                bytes += size
                failures = 0
                try? FileManager.default.removeItem(at: url)
            case .drop(let why):
                log.add("motion", "motion file \(name.id.prefix(8)) dropped: \(why)")
                try? FileManager.default.removeItem(at: url)
            case .wait(let why):
                failures += 1
                nextTry = Date().addingTimeInterval(min(3600, 30 * pow(2, Double(min(failures, 7)))))
                log.add("motion", "motion files wait: \(why)")
                return
            }
        }
    }

    private func send(_ api: APIClient, _ url: URL, _ name: MotionRules.Name, size: Int64) async -> Outcome {
        guard size > 0, let sha = try? FileDigest.sha256(of: url) else { return .drop("unreadable") }
        let body = MotionFileCreate(name, bytes: size, sha256: sha)
        let maxChunk = Int64(min(model.config?.tunables.maxChunkBytes ?? 8_388_608, 8_388_608))
        do {
            redeclare: for _ in 0..<2 {
                let (status, data) = try await api.createMotion(body)
                switch MotionRules.onDeclare(status) {
                case .send: break
                case .drop: return .drop("refused (HTTP \(status))")
                case .rejoin:
                    model.markUnauthorized()
                    return .wait("not signed in")
                case .wait: return .wait("HTTP \(status)")
                }
                guard let up = try? JSONDecoder().decode(MotionUpload.self, from: data) else { return .wait("unreadable answer") }
                if up.complete { return .done }
                var offset = up.offset
                var steps = 0
                while offset < size && steps < 10_000 {
                    steps += 1
                    if !MotionRules.mayUpload(bulkAllowed: network.allowsBulk(cell: model.cellUpload), model.config?.tunables.motion) {
                        return .wait("waiting for Wi-Fi")
                    }
                    let piece = try FileDigest.read(url, offset..<min(size, offset + maxChunk))
                    let r = try await api.motionChunk(id: name.id, offset: offset, data: piece, allowCell: model.cellUpload)
                    switch r.status {
                    case 200:
                        if (try? JSONDecoder().decode(MotionUpload.self, from: r.body))?.complete == true { return .done }
                        offset = r.offset ?? offset + Int64(piece.count)
                    case 409:
                        guard let o = r.offset else { return .wait("offset unknown") }
                        offset = o
                    case 404:
                        continue redeclare
                    case 401:
                        model.markUnauthorized()
                        return .wait("not signed in")
                    case 422:
                        return .wait("bytes did not match; sending again later")
                    default:
                        return .wait("HTTP \(r.status)")
                    }
                }
                return offset >= size ? .done : .wait("stopped at \(offset) of \(size)")
            }
            return .wait("kept losing the upload")
        } catch {
            return .wait("\(error)")
        }
    }
}
