import Foundation
import UIKit

/// Who this phone is (token, rider, server) and the cached tracker config. Joining happens on the
/// web map's screens; they hand the token over (`joined`).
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
        /// Kept from earlier versions' join screens, so an identity saved by them still reads.
        var palette: [String]?
        var avatarUrl: String?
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
        cellUpload = UserDefaults.standard.bool(forKey: Keys.cellUpload)
        sharePhotos = UserDefaults.standard.object(forKey: Keys.sharePhotos) as? Bool ?? true
        if let cached = JSONFile.load(CachedConfig.self, from: paths.config) {
            config = cached.config
            configFetchedAt = cached.fetchedAt
            clockOffsetS = cached.clockOffsetS
        }
    }

    /// The group's server: the map's address, and where joining on it goes.
    var serverURL: URL? { ServerAddress.normalize(identity?.server ?? serverText) }

    func api() -> APIClient? {
        guard let id = identity, let url = ServerAddress.normalize(id.server) else { return nil }
        return APIClient(base: url, token: id.token, session: session)
    }

    /// The device id for joining (the map's `deviceId()`): made once and reused on every retry, so
    /// a lost reply never leaves a second copy of the rider behind.
    var joinDeviceId: String {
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

    /// A join on the map's screens worked: keep the token, then read who the rider is.
    func joined(token: String, riderId: String) async {
        guard let server = serverURL?.absoluteString else { return }
        if identity?.token == token && identity?.riderId == riderId && !needsRejoin { return }
        let id = Identity(server: server, token: token, riderId: riderId, riderName: "", riderColor: "",
                          groupId: "", groupName: "", deviceId: joinDeviceId)
        do {
            try JSONFile.save(id, to: paths.identity)
        } catch {
            log.add("join", "could not save who this phone is: \(error)")
        }
        identity = id
        needsRejoin = false
        log.add("join", "joined as \(riderId.prefix(8)) on \(server)")
        await loadMe()
        await refreshConfig(reason: "join")
    }

    /// The rider's name and group as the server has them (Setup's "You're in, Ann", the log).
    func loadMe() async {
        guard let api = api() else { return }
        do {
            let me = try await api.me()
            guard var id = identity, me.rider.id == id.riderId else { return }
            id.riderName = me.rider.name
            id.riderColor = me.rider.color
            id.groupId = me.group.id
            id.groupName = me.group.name
            id.deviceId = me.deviceId
            guard id != identity else { return }
            try? JSONFile.save(id, to: paths.identity)
            identity = id
        } catch {
            if (error as? APIClient.Failure)?.status == 401 { markUnauthorized() }
            log.add("join", "could not read the rider: \(error)")
        }
    }

    /// Sign out on this phone. The caller stops the tracker and deletes what was not sent first.
    func forgetThisPhone() {
        try? FileManager.default.removeItem(at: paths.identity)
        defaults.removeObject(forKey: Keys.pendingDeviceId)
        identity = nil
        needsRejoin = false
        trackHere = nil
        log.add("join", "signed out on this phone")
    }

    #if DEBUG
    /// Simulator test hook (`-CorduroyTestJoin CODE|Name|#color`): join without the map's screens.
    func testJoin(code: String, name: String, color: String) async throws {
        guard let url = ServerAddress.normalize(serverText) else { return }
        let api = APIClient(base: url, token: nil, session: session)
        let r = try await api.join(JoinRequest(code: code, deviceId: joinDeviceId, deviceName: DeviceInfo.model,
                                               name: name, color: color))
        await joined(token: r.token, riderId: r.rider.id)
    }
    #endif
}
