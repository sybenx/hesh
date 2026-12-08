import Foundation

/// The few calls the tracker makes, per schema/openapi.yaml.
struct APIClient {
    enum Failure: Error, Equatable, CustomStringConvertible {
        /// No answer at all (offline, timeout, TLS, DNS).
        case network(String)
        /// The server answered with an error status.
        case http(status: Int, code: String?, retryAfter: Int?)
        /// The server answered 2xx but the body was not what the contract says.
        case badBody(String)

        var description: String {
            switch self {
            case .network(let m): return "network: \(m)"
            case .http(let s, let c, _): return "HTTP \(s)\(c.map { " \($0)" } ?? "")"
            case .badBody(let m): return "bad body: \(m)"
            }
        }

        var status: Int? {
            if case .http(let s, _, _) = self { return s }
            return nil
        }
    }

    let base: URL
    let token: String?
    let session: URLSession

    init(base: URL, token: String?, session: URLSession = .shared) {
        self.base = base
        self.token = token
        self.session = session
    }

    static func encoder() -> JSONEncoder {
        let e = JSONEncoder()
        e.outputFormatting = [.withoutEscapingSlashes]
        return e
    }

    func url(_ path: String, query: [URLQueryItem] = []) -> URL {
        var u = base
        for part in path.split(separator: "/") { u.appendPathComponent(String(part)) }
        guard !query.isEmpty, var c = URLComponents(url: u, resolvingAgainstBaseURL: false) else { return u }
        c.queryItems = query
        return c.url ?? u
    }

    func request(_ path: String, method: String = "GET", query: [URLQueryItem] = [],
                 json: Data? = nil, timeout: TimeInterval = 20) -> URLRequest {
        var r = URLRequest(url: url(path, query: query))
        r.httpMethod = method
        r.timeoutInterval = timeout
        r.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token { r.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let json {
            r.httpBody = json
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return r
    }

    /// The request for one gzipped NDJSON batch. Also used to build background upload tasks. Any
    /// network will do (contract 0.5.2: the track uploads as it goes; a day is a megabyte or two).
    func batchRequest(id: String) -> URLRequest {
        var r = request("api/points/batch", method: "POST", timeout: 60)
        r.setValue(id, forHTTPHeaderField: "X-Batch-Id")
        r.setValue("gzip", forHTTPHeaderField: "Content-Encoding")
        r.setValue("application/x-ndjson", forHTTPHeaderField: "Content-Type")
        r.allowsCellularAccess = UploadRules.mayUseCell(.track, cellToggle: false)
        r.allowsExpensiveNetworkAccess = UploadRules.mayUseCell(.track, cellToggle: false)
        return r
    }

    // MARK: - Calls

    func groupForJoin(code: String) async throws -> JoinScreen {
        let r = request("api/group/riders", query: [URLQueryItem(name: "code", value: code)])
        return try await decode(JoinScreen.self, send(r))
    }

    func join(_ body: JoinRequest) async throws -> JoinResponse {
        let r = request("api/join", method: "POST", json: try APIClient.encoder().encode(body))
        return try await decode(JoinResponse.self, send(r))
    }

    /// Returns the config plus the raw body (cached as-is) and the measured round trip.
    func trackerConfig() async throws -> (config: TrackerConfig, raw: Data, sentAt: Date, receivedAt: Date) {
        let sent = Date()
        let data = try await send(request("api/tracker/config", timeout: 15))
        return (try decode(TrackerConfig.self, data), data, sent, Date())
    }

    func postLive(_ ping: LivePing) async throws {
        let r = request("api/live", method: "POST", json: try APIClient.encoder().encode(ping), timeout: 15)
        _ = try await send(r)
    }

    struct EventsBody: Codable { var events: [EventIn] }

    func postEvents(_ events: [EventIn]) async throws -> BatchResult {
        let body = try APIClient.encoder().encode(EventsBody(events: events))
        return try await decode(BatchResult.self, send(request("api/events", method: "POST", json: body)))
    }

    func postBatch(id: String, file: URL) async throws -> BatchResult {
        let r = batchRequest(id: id)
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.upload(for: r, fromFile: file)
        } catch {
            throw Failure.network(error.localizedDescription)
        }
        try APIClient.check(response, data)
        return try decode(BatchResult.self, data)
    }

    // MARK: - You

    func me() async throws -> Me {
        try await decode(Me.self, send(request("api/me", timeout: 15)))
    }

    func updateMe(_ u: RiderUpdate) async throws -> Rider {
        let r = request("api/me", method: "PATCH", json: try APIClient.encoder().encode(u), timeout: 15)
        return try await decode(Rider.self, send(r))
    }

    func avatarRequest(jpeg: Data) -> URLRequest {
        var r = request("api/me/avatar", method: "PUT", timeout: 60)
        r.httpBody = jpeg
        r.setValue("image/jpeg", forHTTPHeaderField: "Content-Type")
        return r
    }

    func putAvatar(jpeg: Data) async throws -> Rider {
        try await decode(Rider.self, send(avatarRequest(jpeg: jpeg)))
    }

    func deleteAvatar() async throws {
        _ = try await send(request("api/me/avatar", method: "DELETE", timeout: 15))
    }

    /// A URL the server returned (`avatar_url` and the like), made absolute against the server.
    func resolve(_ reference: String?) -> URL? {
        guard let reference, !reference.isEmpty else { return nil }
        return URL(string: reference, relativeTo: base.hasDirectoryPath ? base : base.appendingPathComponent(""))?.absoluteURL
    }

    // MARK: - Runs and lifts

    /// Shares what the resort's status page says (0.7.0). The server keeps the newest by
    /// `source_time`; an older report is accepted and ignored.
    func shareResortStatus(resortId: String, _ status: ResortStatusIn) async throws {
        let r = request("api/resorts/\(resortId)/status", method: "POST",
                        json: try APIClient.encoder().encode(status), timeout: 20)
        _ = try await send(r)
    }

    // MARK: - At <ski area>? (0.9.0)

    struct SkiArea: Codable, Equatable { var id: String; var name: String }
    struct SkiAreaHere: Codable {
        var skiArea: SkiArea?
        var resortId: String?
        enum CodingKeys: String, CodingKey { case skiArea = "ski_area", resortId = "resort_id" }
    }

    /// The ski area at a spot, and a resort of this server already there.
    func skiAreaHere(lat: Double, lon: Double) async throws -> SkiAreaHere {
        let q = [URLQueryItem(name: "lat", value: String(lat)), URLQueryItem(name: "lon", value: String(lon))]
        return try await decode(SkiAreaHere.self, send(request("api/ski-areas/here", query: q, timeout: 10)))
    }

    /// Makes a resort from a ski area, for everyone (it tracks at once; the full map follows).
    func addSkiAreaResort(id: String) async throws -> TrackerResort {
        try await decode(TrackerResort.self, send(request("api/ski-areas/\(id)/resort", method: "POST", json: Data("{}".utf8), timeout: 20)))
    }

    // MARK: - Media

    func createMedia(_ body: MediaCreate) async throws -> MediaUpload {
        let r = request("api/media", method: "POST", json: try APIClient.encoder().encode(body), timeout: 30)
        return try await decode(MediaUpload.self, send(r))
    }

    /// What `PATCH /api/media/{id}/{variant}` said about one chunk.
    enum ChunkResult: Equatable {
        /// Stored; the server now holds `offset` bytes.
        case stored(offset: Int64, upload: MediaUpload?)
        /// 409: the server holds a different number of bytes; go on from there.
        case offsetMismatch(Int64)
        /// 422 checksum_mismatch: the server threw the variant away; start again from 0.
        case checksumMismatch
        /// 404: the item or this variant is not declared (or was cleared): register again.
        case notDeclared
        /// 413: the chunk is too big for the server.
        case tooLarge
    }

    func mediaChunkRequest(id: String, variant: MediaVariant, offset: Int64, allowCell: Bool) -> URLRequest {
        var r = request("api/media/\(id)/\(variant.rawValue)", method: "PATCH", timeout: 120)
        r.setValue(String(offset), forHTTPHeaderField: "Upload-Offset")
        r.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        r.allowsCellularAccess = allowCell
        r.allowsExpensiveNetworkAccess = allowCell
        return r
    }

    func uploadChunk(id: String, variant: MediaVariant, offset: Int64, data: Data, allowCell: Bool) async throws -> ChunkResult {
        let r = mediaChunkRequest(id: id, variant: variant, offset: offset, allowCell: allowCell)
        let body: Data
        let response: URLResponse
        do {
            (body, response) = try await session.upload(for: r, from: data)
        } catch {
            throw Failure.network(error.localizedDescription)
        }
        guard let http = response as? HTTPURLResponse else { throw Failure.network("no HTTP response") }
        return try APIClient.chunkResult(http, body, variant: variant)
    }

    /// Reads a chunk answer (also used for the background session's answers).
    static func chunkResult(_ http: HTTPURLResponse, _ body: Data, variant: MediaVariant) throws -> ChunkResult {
        let header = http.value(forHTTPHeaderField: "Upload-Offset").flatMap { Int64($0) }
        switch http.statusCode {
        case 200...299:
            let upload = try? JSONDecoder().decode(MediaUpload.self, from: body)
            let status = variant == .preview ? upload?.preview : upload?.original
            guard let offset = header ?? status?.offset else { throw Failure.badBody("no Upload-Offset") }
            return .stored(offset: offset, upload: upload)
        case 409:
            guard let header else { throw Failure.badBody("409 without Upload-Offset") }
            return .offsetMismatch(header)
        case 404:
            return .notDeclared
        case 413:
            return .tooLarge
        default:
            let err = try? JSONDecoder().decode(APIErrorBody.self, from: body)
            if http.statusCode == 422, err?.error == "checksum_mismatch" { return .checksumMismatch }
            try check(http, body)
            throw Failure.http(status: http.statusCode, code: err?.error, retryAfter: nil)
        }
    }

    // MARK: - Raw motion (0.9.16)

    /// `POST /api/motion`: the status and body as they came, so the caller can tell a file refused
    /// for good from one to keep for later (`MotionRules.onDeclare`).
    func createMotion(_ body: MotionFileCreate) async throws -> (status: Int, body: Data) {
        let r = request("api/motion", method: "POST", json: try APIClient.encoder().encode(body), timeout: 30)
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: r)
        } catch {
            throw Failure.network(error.localizedDescription)
        }
        guard let http = response as? HTTPURLResponse else { throw Failure.network("no HTTP response") }
        return (http.statusCode, data)
    }

    /// `PATCH /api/motion/{id}`: one chunk at `offset`. Follows the cell rule of full-size photos.
    func motionChunk(id: String, offset: Int64, data: Data, allowCell: Bool) async throws -> (status: Int, offset: Int64?, body: Data) {
        var r = request("api/motion/\(id)", method: "PATCH", timeout: 120)
        r.setValue(String(offset), forHTTPHeaderField: "Upload-Offset")
        r.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        r.allowsCellularAccess = allowCell
        r.allowsExpensiveNetworkAccess = allowCell
        let body: Data
        let response: URLResponse
        do {
            (body, response) = try await session.upload(for: r, from: data)
        } catch {
            throw Failure.network(error.localizedDescription)
        }
        guard let http = response as? HTTPURLResponse else { throw Failure.network("no HTTP response") }
        return (http.statusCode, http.value(forHTTPHeaderField: "Upload-Offset").flatMap { Int64($0) }, body)
    }

    // MARK: - Plumbing

    func send(_ r: URLRequest) async throws -> Data {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: r)
        } catch {
            throw Failure.network(error.localizedDescription)
        }
        try APIClient.check(response, data)
        return data
    }

    static func check(_ response: URLResponse?, _ data: Data) throws {
        guard let http = response as? HTTPURLResponse else { throw Failure.network("no HTTP response") }
        guard (200...299).contains(http.statusCode) else {
            let body = try? JSONDecoder().decode(APIErrorBody.self, from: data)
            let retry = (http.value(forHTTPHeaderField: "Retry-After")).flatMap { Int($0) }
            throw Failure.http(status: http.statusCode, code: body?.error, retryAfter: retry)
        }
    }

    func decode<T: Decodable>(_ type: T.Type, _ data: Data) throws -> T {
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw Failure.badBody(String(describing: error))
        }
    }
}
