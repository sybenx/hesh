import Foundation
import UIKit

/// Who this phone is (token, rider, server), the cached tracker config, and the join flow.
@MainActor
final class AppModel: ObservableObject {
    struct Identity: Codable, Equatable {
        var server: String
        var token: String
        var riderId: String
        var riderName: String
        var riderColor: String
        var groupId: String
        var groupName: String
        var deviceId: String
        /// The group's colors, kept from the join screen for the "You" screen (nil: joined earlier).
        var palette: [String]?
        /// The rider's picture as the server last gave it.
        var avatarUrl: String?
        /// The group code for "Group code: X" with Copy: the server's (0.8.0), else the one typed
        /// to join. Nil for a phone that joined before this was kept and talks to an older server.
        var groupCode: String?
    }

    /// The cached config plus when it was fetched and the measured clock offset.
    struct CachedConfig: Codable {
        var config: TrackerConfig
        var fetchedAt: Date
        var clockOffsetS: Double?
    }

    @Published private(set) var identity: Identity?
    @Published var serverText: String
    @Published private(set) var config: TrackerConfig?
    @Published private(set) var configFetchedAt: Date?
    @Published private(set) var configProblem: String?
    @Published private(set) var clockOffsetS: Double?
    @Published private(set) var needsRejoin = false
    @Published var setupDone: Bool {
        didSet { defaults.set(setupDone, forKey: Keys.setupDone) }
    }
    /// "Upload photos and videos over cell" (off by default): only full-size photos and videos
    /// wait for Wi-Fi; the track, events and previews always go as they are made (contract 0.5.2).
    @Published var cellUpload: Bool {
        didSet {
            defaults.set(cellUpload, forKey: Keys.cellUpload)
            if oldValue != cellUpload { onCellChanged?() }
        }
    }

    /// "Share photos you take while skiing" (on by default): off, new photos and videos stay on the phone.
    @Published var sharePhotos: Bool {
        didSet {
            defaults.set(sharePhotos, forKey: Keys.sharePhotos)
            if oldValue != sharePhotos { onSharePhotosChanged?() }
        }
    }

    var onConfig: ((TrackerConfig) -> Void)?
    var onCellChanged: (() -> Void)?
    var onSharePhotosChanged: (() -> Void)?

    let paths: AppPaths
    let log: DebugLog
    private let defaults = UserDefaults.standard
    private var refreshing = false

    let session: URLSession = {
        let c = URLSessionConfiguration.default
        c.timeoutIntervalForRequest = 20
        c.timeoutIntervalForResource = 90
        c.waitsForConnectivity = false
        c.httpMaximumConnectionsPerHost = 2
        return URLSession(configuration: c)
    }()

    private enum Keys {
        static let setupDone = "setupDone"
        static let cellUpload = "cellUpload"
        static let sharePhotos = "sharePhotos"
        static let pendingDeviceId = "pendingDeviceId"
        static let serverText = "serverText"
    }

    init(paths: AppPaths, log: DebugLog) {
        self.paths = paths
        self.log = log
        let saved = JSONFile.load(Identity.self, from: paths.identity)
        identity = saved
        serverText = saved?.server ?? UserDefaults.standard.string(forKey: Keys.serverText) ?? ServerAddress.defaultText
        setupDone = UserDefaults.standard.bool(forKey: Keys.setupDone)
        cellUpload = UserDefaults.standard.bool(forKey: Keys.cellUpload)
        sharePhotos = UserDefaults.standard.object(forKey: Keys.sharePhotos) as? Bool ?? true
        if let cached = JSONFile.load(CachedConfig.self, from: paths.config) {
            config = cached.config
            configFetchedAt = cached.fetchedAt
            clockOffsetS = cached.clockOffsetS
        }
    }

    var serverURL: URL? { ServerAddress.normalize(identity?.server ?? serverText) }

    /// "Open the map": the group map in Safari, signed in as this rider.
    var mapURL: URL? { ServerAddress.mapLink(server: identity?.server ?? serverText, token: identity?.token) }

    func api() -> APIClient? {
        guard let id = identity, let url = ServerAddress.normalize(id.server) else { return nil }
        return APIClient(base: url, token: id.token, session: session)
    }

    /// The device id for joining: made once and reused on every retry, so a lost reply never
    /// leaves a second copy of the rider behind.
    /// The palette from the last code lookup, kept with the identity at join.
    private var lookedUpPalette: [String]?

    private var joinDeviceId: String {
        if let id = defaults.string(forKey: Keys.pendingDeviceId) { return id }
        let id = UUID().uuidString.lowercased()
        defaults.set(id, forKey: Keys.pendingDeviceId)
        return id
    }

    // MARK: - Config

    /// Fetch `/api/tracker/config` and cache it. Safe to call often; returns whether it worked.
    @discardableResult
    func refreshConfig(reason: String) async -> Bool {
        guard let api = api(), !refreshing else { return false }
        refreshing = true
        defer { refreshing = false }
        do {
            let r = try await api.trackerConfig()
            let mid = r.sentAt.addingTimeInterval(r.receivedAt.timeIntervalSince(r.sentAt) / 2)
            let offset = Double(r.config.serverTime) / 1000 - mid.timeIntervalSince1970
            config = r.config
            configFetchedAt = r.receivedAt
            clockOffsetS = offset
            configProblem = nil
            needsRejoin = false
            try? JSONFile.save(CachedConfig(config: r.config, fetchedAt: r.receivedAt, clockOffsetS: offset), to: paths.config)
            let resorts = r.config.resorts.map(\.resort.name).joined(separator: ", ")
            let trip = r.config.trip.map { "on a trip at \($0.resort.name) since \($0.startDate)" } ?? "no ride today yet"
            log.add("config", "fetched (\(reason)): resorts \(resorts.isEmpty ? "none" : resorts); \(trip); clock offset \(Int(offset)) s")
            onConfig?(r.config)
            return true
        } catch let e as APIClient.Failure {
            if e.status == 401 { markUnauthorized() }
            if case .badBody(let m) = e { configProblem = "The server sent a setup this app can't read." ; log.add("config", "unreadable: \(m)") }
            log.add("config", "fetch failed (\(reason)): \(e)")
            return false
        } catch {
            log.add("config", "fetch failed (\(reason)): \(error)")
            return false
        }
    }

    func markUnauthorized() {
        if !needsRejoin { log.add("auth", "server no longer knows this phone's token") }
        needsRejoin = true
    }

    // MARK: - Runs and lifts

    /// Sends what the Runs and lifts screen read from the resort's page (0.7.0). Returns whether
    /// the server took it.
    // MARK: - At <ski area>? (0.9.0)

    /// A ski area the phone is at that has no resort yet: "At <name>?" shows on the home card while set.
    @Published var trackHere: APIClient.SkiArea?
    @Published private(set) var addingTrackHere = false
    @Published private(set) var trackHereFailed = false

    /// On open, outside every resort: is this a ski area with no resort yet?
    func checkTrackHere(at fix: Fix) async {
        guard let api = api(), trackHere == nil else { return }
        do {
            let r = try await api.skiAreaHere(lat: fix.lat, lon: fix.lon)
            guard r.resortId == nil, let a = r.skiArea else { return }
            if UserDefaults.standard.string(forKey: "trackHereDeclined") == "\(a.id)/\(Self.today())" { return }
            log.add("config", "At <ski area>? offered at \(a.name)")
            trackHere = a
        } catch {
            log.add("config", "ski area lookup failed: \(error)")
        }
    }

    func declineTrackHere() {
        trackHereFailed = false
        if let a = trackHere { UserDefaults.standard.set("\(a.id)/\(Self.today())", forKey: "trackHereDeclined") }
        trackHere = nil
    }

    /// Add: makes the resort for everyone and fetches the settings that now hold it. True when added.
    /// On failure the card stays, so trying again is one tap.
    func acceptTrackHere() async -> Bool {
        guard let a = trackHere, let api = api(), !addingTrackHere else { return false }
        addingTrackHere = true
        trackHereFailed = false
        defer { addingTrackHere = false }
        do {
            _ = try await api.addSkiAreaResort(id: a.id)
            log.add("config", "added \(a.name)")
            trackHere = nil
            _ = await refreshConfig(reason: "added \(a.name)")
            return true
        } catch {
            log.add("config", "adding \(a.name) failed: \(error)")
            trackHereFailed = true
            return false
        }
    }

    private static func today() -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd"
        return f.string(from: Date())
    }

    func shareResortStatus(resortId: String, _ status: ResortStatusIn) async -> Bool {
        guard let api = api() else { return false }
        let what = "\(status.lifts.count) lifts and \(status.runs.count) runs as of \(status.sourceTime)"
        do {
            try await api.shareResortStatus(resortId: resortId, status)
            log.add("status", "shared \(what)")
            return true
        } catch {
            if (error as? APIClient.Failure)?.status == 401 { markUnauthorized() }
            log.add("status", "could not share \(what): \(error)")
            return false
        }
    }

    // MARK: - Join

    enum JoinError: Error, LocalizedError {
        case message(String)
        var errorDescription: String? {
            if case .message(let m) = self { return m }
            return nil
        }
    }

    private func joinClient() throws -> APIClient {
        guard let url = ServerAddress.normalize(serverText) else {
            throw JoinError.message("That server address doesn't look right.")
        }
        return APIClient(base: url, token: nil, session: session)
    }

    func lookup(code: String) async throws -> JoinScreen {
        let api = try joinClient()
        do {
            let screen = try await api.groupForJoin(code: code.trimmingCharacters(in: .whitespacesAndNewlines))
            defaults.set(serverText, forKey: Keys.serverText)
            lookedUpPalette = screen.palette.map(\.color)
            return screen
        } catch {
            throw JoinError.message(Self.joinMessage(error))
        }
    }

    func joinNew(code: String, name: String, color: String) async throws {
        try await join(JoinRequest(code: code.trimmingCharacters(in: .whitespacesAndNewlines), deviceId: joinDeviceId,
                                   deviceName: DeviceInfo.model,
                                   name: name.trimmingCharacters(in: .whitespacesAndNewlines), color: color))
    }

    func joinExisting(code: String, riderId: String) async throws {
        try await join(JoinRequest(code: code.trimmingCharacters(in: .whitespacesAndNewlines), deviceId: joinDeviceId,
                                   deviceName: DeviceInfo.model, riderId: riderId))
    }

    private func join(_ req: JoinRequest) async throws {
        let api = try joinClient()
        do {
            let r = try await api.join(req)
            let id = Identity(server: api.base.absoluteString, token: r.token, riderId: r.rider.id,
                              riderName: r.rider.name, riderColor: r.rider.color, groupId: r.group.id,
                              groupName: r.group.name, deviceId: r.deviceId, palette: r.group.palette ?? lookedUpPalette,
                              avatarUrl: r.rider.avatarUrl, groupCode: r.groupCode ?? req.code)
            try JSONFile.save(id, to: paths.identity)
            identity = id
            needsRejoin = false
            log.add("join", "joined \(r.group.name) as \(r.rider.name)")
            await refreshConfig(reason: "join")
        } catch let e as JoinError {
            throw e
        } catch {
            log.add("join", "failed: \(error)")
            throw JoinError.message(Self.joinMessage(error))
        }
    }

    /// The rider changed on the server (the "You" screen): keep this phone's copy in step.
    func riderChanged(_ r: Rider, group: String? = nil, palette: [String]? = nil, groupCode: String? = nil) {
        guard var id = identity, r.id == id.riderId else { return }
        id.riderName = r.name
        id.riderColor = r.color
        id.avatarUrl = r.avatarUrl
        if let group { id.groupName = group }
        if let palette, !palette.isEmpty { id.palette = palette }
        // Null from the server only means it doesn't know the code yet (0.8.0): keep the typed one.
        if let groupCode, !groupCode.isEmpty { id.groupCode = groupCode }
        guard id != identity else { return }
        do {
            try JSONFile.save(id, to: paths.identity)
        } catch {
            log.add("you", "could not save the change on this phone: \(error)")
        }
        identity = id
    }

    /// Leave the group on this phone. Points not uploaded yet stay and go up after the next join.
    func forgetThisPhone() {
        try? FileManager.default.removeItem(at: paths.identity)
        defaults.removeObject(forKey: Keys.pendingDeviceId)
        identity = nil
        needsRejoin = false
        log.add("join", "left the group on this phone")
    }

    static func joinMessage(_ error: Error) -> String {
        guard let e = error as? APIClient.Failure else { return "Something went wrong. Try again." }
        switch e {
        case .network:
            return "Can't reach the server. Check the address and your connection."
        case .http(let status, let code, let retry):
            switch (status, code) {
            case (403, _): return "That code didn't work. Check it and try again."
            case (409, "name_taken"): return "Someone in the group already has that name."
            case (409, "color_taken"): return "That color was just taken. Pick another one."
            case (409, _): return "That name or color is taken."
            case (429, _):
                if let retry { return "Too many tries. Try again in \(max(1, retry / 60 + 1)) min." }
                return "Too many tries. Wait a minute and try again."
            case (422, _): return "Check the name and color and try again."
            default: return "The server had a problem (\(status)). Try again."
            }
        case .badBody:
            return "The server answered with something this app can't read. Check the server address."
        }
    }
}
