import Foundation
import SQLite3

/// Local store for every recorded fix and every state event, in SQLite. Rows are deleted only
/// after the server answers 200 for the batch (or event list) that carried them.
final class TrackStore {
    struct StoreError: Error, CustomStringConvertible {
        let description: String
    }

    struct BatchInfo: Equatable {
        var id: String
        var created: Int64
        var count: Int
        var firstT: Int64?
        var lastT: Int64?
        var attempts: Int
        var background: Bool
        var lastError: String?
        /// The server could not read it (422): skipped so later batches still go; retried next launch.
        var quarantined: Bool = false
    }

    private var db: OpaquePointer?
    private var insertStmt: OpaquePointer?
    let path: String

    private static let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

    init(path: String) throws {
        self.path = path
        var handle: OpaquePointer?
        let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX
        guard sqlite3_open_v2(path, &handle, flags, nil) == SQLITE_OK, let handle else {
            let msg = handle.map { String(cString: sqlite3_errmsg($0)) } ?? "open failed"
            sqlite3_close(handle)
            throw StoreError(description: msg)
        }
        db = handle
        sqlite3_busy_timeout(handle, 2000)
        try exec("PRAGMA journal_mode=WAL;")
        try exec("PRAGMA synchronous=NORMAL;")
        try exec("""
            CREATE TABLE IF NOT EXISTS points(
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              t INTEGER NOT NULL,
              lat REAL NOT NULL,
              lon REAL NOT NULL,
              alt REAL, p REAL, spd REAL, acc REAL,
              batch TEXT);
            CREATE INDEX IF NOT EXISTS points_batch ON points(batch);
            CREATE TABLE IF NOT EXISTS batches(
              id TEXT PRIMARY KEY,
              created INTEGER NOT NULL,
              count INTEGER NOT NULL,
              first_t INTEGER,
              last_t INTEGER,
              attempts INTEGER NOT NULL DEFAULT 0,
              background INTEGER NOT NULL DEFAULT 0,
              last_error TEXT);
            CREATE TABLE IF NOT EXISTS events(
              id TEXT PRIMARY KEY,
              t INTEGER NOT NULL,
              body TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS media(
              id TEXT PRIMARY KEY,
              asset TEXT NOT NULL UNIQUE,
              added INTEGER NOT NULL,
              body TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS media_windows(
              start INTEGER PRIMARY KEY,
              end INTEGER);
            """)
        try migrate()
        insertStmt = try prepare("INSERT INTO points(t,lat,lon,alt,p,spd,acc) VALUES(?,?,?,?,?,?,?)")
    }

    /// Columns added after the first release, so an installed copy keeps its data.
    private func migrate() throws {
        if !columns(of: "batches").contains("quarantined") {
            try exec("ALTER TABLE batches ADD COLUMN quarantined INTEGER NOT NULL DEFAULT 0;")
        }
    }

    private func columns(of table: String) -> Set<String> {
        guard let st = try? prepare("PRAGMA table_info(\(table))") else { return [] }
        defer { sqlite3_finalize(st) }
        var out: Set<String> = []
        while sqlite3_step(st) == SQLITE_ROW { if let n = text(st, 1) { out.insert(n) } }
        return out
    }

    deinit {
        sqlite3_finalize(insertStmt)
        sqlite3_close(db)
    }

    // MARK: - Points

    func insert(_ f: Fix) throws {
        guard let st = insertStmt else { throw StoreError(description: "no statement") }
        sqlite3_reset(st)
        sqlite3_clear_bindings(st)
        sqlite3_bind_int64(st, 1, f.t)
        sqlite3_bind_double(st, 2, f.lat)
        sqlite3_bind_double(st, 3, f.lon)
        let p = f.point
        bind(st, 4, p.alt)
        bind(st, 5, p.p)
        bind(st, 6, p.spd)
        bind(st, 7, p.acc)
        guard sqlite3_step(st) == SQLITE_DONE else { throw lastError() }
    }

    /// Points not yet assigned to a batch.
    func unbatchedCount() -> Int { scalarInt("SELECT COUNT(*) FROM points WHERE batch IS NULL") }

    /// Every point still waiting for the server's 200.
    func pendingPointCount() -> Int { scalarInt("SELECT COUNT(*) FROM points") }

    /// Assigns the oldest unbatched points (up to `maxPoints`) to a new batch.
    func makeBatch(id: String, maxPoints: Int, now: Int64) throws -> BatchInfo? {
        try exec("BEGIN IMMEDIATE;")
        do {
            let st = try prepare("""
                UPDATE points SET batch = ?1 WHERE id IN
                  (SELECT id FROM points WHERE batch IS NULL ORDER BY id LIMIT ?2)
                """)
            defer { sqlite3_finalize(st) }
            sqlite3_bind_text(st, 1, id, -1, TrackStore.transient)
            sqlite3_bind_int64(st, 2, Int64(max(1, maxPoints)))
            guard sqlite3_step(st) == SQLITE_DONE else { throw lastError() }
            let n = Int(sqlite3_changes(db))
            if n == 0 {
                try exec("ROLLBACK;")
                return nil
            }
            let range = try queryRow("SELECT MIN(t), MAX(t) FROM points WHERE batch = ?1", [id]) { st in
                (sqlite3_column_int64(st, 0), sqlite3_column_int64(st, 1))
            }
            let ins = try prepare("INSERT INTO batches(id, created, count, first_t, last_t) VALUES(?1, ?2, ?3, ?4, ?5)")
            defer { sqlite3_finalize(ins) }
            sqlite3_bind_text(ins, 1, id, -1, TrackStore.transient)
            sqlite3_bind_int64(ins, 2, now)
            sqlite3_bind_int64(ins, 3, Int64(n))
            sqlite3_bind_int64(ins, 4, range?.0 ?? 0)
            sqlite3_bind_int64(ins, 5, range?.1 ?? 0)
            guard sqlite3_step(ins) == SQLITE_DONE else { throw lastError() }
            try exec("COMMIT;")
            return BatchInfo(id: id, created: now, count: n, firstT: range?.0, lastT: range?.1,
                             attempts: 0, background: false, lastError: nil)
        } catch {
            try? exec("ROLLBACK;")
            throw error
        }
    }

    func points(inBatch id: String) throws -> [Fix] {
        let st = try prepare("SELECT t,lat,lon,alt,p,spd,acc FROM points WHERE batch = ?1 ORDER BY t, id")
        defer { sqlite3_finalize(st) }
        sqlite3_bind_text(st, 1, id, -1, TrackStore.transient)
        var out: [Fix] = []
        while sqlite3_step(st) == SQLITE_ROW {
            out.append(Fix(t: sqlite3_column_int64(st, 0),
                           lat: sqlite3_column_double(st, 1),
                           lon: sqlite3_column_double(st, 2),
                           alt: double(st, 3), p: double(st, 4), spd: double(st, 5), acc: double(st, 6)))
        }
        return out
    }

    func openBatches() -> [BatchInfo] {
        guard let st = try? prepare("""
            SELECT id, created, count, first_t, last_t, attempts, background, last_error, quarantined
            FROM batches ORDER BY created, id
            """) else { return [] }
        defer { sqlite3_finalize(st) }
        var out: [BatchInfo] = []
        while sqlite3_step(st) == SQLITE_ROW {
            out.append(BatchInfo(id: text(st, 0) ?? "",
                                 created: sqlite3_column_int64(st, 1),
                                 count: Int(sqlite3_column_int64(st, 2)),
                                 firstT: sqlite3_column_type(st, 3) == SQLITE_NULL ? nil : sqlite3_column_int64(st, 3),
                                 lastT: sqlite3_column_type(st, 4) == SQLITE_NULL ? nil : sqlite3_column_int64(st, 4),
                                 attempts: Int(sqlite3_column_int64(st, 5)),
                                 background: sqlite3_column_int64(st, 6) != 0,
                                 lastError: text(st, 7),
                                 quarantined: sqlite3_column_int64(st, 8) != 0))
        }
        return out
    }

    /// The server stored the batch: the points go.
    func confirmBatch(_ id: String) throws {
        try exec("BEGIN IMMEDIATE;")
        do {
            try run("DELETE FROM points WHERE batch = ?1", [id])
            try run("DELETE FROM batches WHERE id = ?1", [id])
            try exec("COMMIT;")
        } catch {
            try? exec("ROLLBACK;")
            throw error
        }
    }

    /// Give the points back so they go out in a later (smaller) batch.
    func releaseBatch(_ id: String) throws {
        try exec("BEGIN IMMEDIATE;")
        do {
            try run("UPDATE points SET batch = NULL WHERE batch = ?1", [id])
            try run("DELETE FROM batches WHERE id = ?1", [id])
            try exec("COMMIT;")
        } catch {
            try? exec("ROLLBACK;")
            throw error
        }
    }

    func setBatchBackground(_ id: String, _ on: Bool) {
        try? run("UPDATE batches SET background = ?2 WHERE id = ?1", [id, on ? "1" : "0"])
    }

    func clearAllBackgroundFlags() {
        try? exec("UPDATE batches SET background = 0;")
    }

    func setBatchQuarantined(_ id: String, _ on: Bool) {
        try? run("UPDATE batches SET quarantined = ?2 WHERE id = ?1", [id, on ? "1" : "0"])
    }

    /// Give quarantined batches another try (once per launch).
    func clearQuarantine() {
        try? exec("UPDATE batches SET quarantined = 0;")
    }

    func noteBatchFailure(_ id: String, _ message: String) {
        try? run("UPDATE batches SET attempts = attempts + 1, last_error = ?2 WHERE id = ?1", [id, message])
    }

    // MARK: - Events

    func addEvent(_ e: EventIn) throws {
        let body = String(data: try JSONEncoder().encode(e), encoding: .utf8) ?? "{}"
        try run("INSERT OR IGNORE INTO events(id, t, body) VALUES(?1, ?2, ?3)", [e.id, String(e.t), body])
    }

    func pendingEvents(limit: Int) -> [EventIn] {
        guard let st = try? prepare("SELECT body FROM events ORDER BY t, id LIMIT ?1") else { return [] }
        defer { sqlite3_finalize(st) }
        sqlite3_bind_int64(st, 1, Int64(limit))
        var out: [EventIn] = []
        let dec = JSONDecoder()
        while sqlite3_step(st) == SQLITE_ROW {
            if let s = text(st, 0), let e = try? dec.decode(EventIn.self, from: Data(s.utf8)) { out.append(e) }
        }
        return out
    }

    func eventCount() -> Int { scalarInt("SELECT COUNT(*) FROM events") }

    func deleteEvents(_ ids: [String]) throws {
        guard !ids.isEmpty else { return }
        try exec("BEGIN IMMEDIATE;")
        do {
            for id in ids { try run("DELETE FROM events WHERE id = ?1", [id]) }
            try exec("COMMIT;")
        } catch {
            try? exec("ROLLBACK;")
            throw error
        }
    }

    /// Signing out ("Join as someone else"): everything this phone still holds for the rider goes,
    /// so none of it is sent later under whoever joins next.
    func deleteAll() throws {
        try exec("BEGIN IMMEDIATE;")
        do {
            try exec("DELETE FROM points; DELETE FROM batches; DELETE FROM events; DELETE FROM media; DELETE FROM media_windows;")
            try exec("COMMIT;")
        } catch {
            try? exec("ROLLBACK;")
            throw error
        }
    }

    // MARK: - Media

    /// Adds a job unless its photo is already known. Returns whether it was new.
    @discardableResult
    func addMediaJob(_ j: MediaJob) throws -> Bool {
        let body = String(data: try JSONEncoder().encode(j), encoding: .utf8) ?? "{}"
        try run("INSERT OR IGNORE INTO media(id, asset, added, body) VALUES(?1, ?2, ?3, ?4)",
                [j.id, j.asset, String(j.added), body])
        return sqlite3_changes(db) > 0
    }

    func updateMediaJob(_ j: MediaJob) throws {
        let body = String(data: try JSONEncoder().encode(j), encoding: .utf8) ?? "{}"
        try run("UPDATE media SET body = ?2 WHERE id = ?1", [j.id, body])
    }

    func deleteMediaJob(_ id: String) throws {
        try run("DELETE FROM media WHERE id = ?1", [id])
    }

    func mediaJobs() -> [MediaJob] {
        guard let st = try? prepare("SELECT body FROM media ORDER BY added, id") else { return [] }
        defer { sqlite3_finalize(st) }
        var out: [MediaJob] = []
        let dec = JSONDecoder()
        while sqlite3_step(st) == SQLITE_ROW {
            if let s = text(st, 0), let j = try? dec.decode(MediaJob.self, from: Data(s.utf8)) { out.append(j) }
        }
        return out
    }

    func knownAssets() -> Set<String> {
        guard let st = try? prepare("SELECT asset FROM media") else { return [] }
        defer { sqlite3_finalize(st) }
        var out: Set<String> = []
        while sqlite3_step(st) == SQLITE_ROW { if let a = text(st, 0) { out.insert(a) } }
        return out
    }

    /// Forgets finished jobs added before `before` (the photo windows they belong to are gone by then).
    func pruneMediaJobs(before: Int64) {
        let old = mediaJobs().filter { $0.finished && $0.added < before }
        for j in old { try? run("DELETE FROM media WHERE id = ?1", [j.id]) }
    }

    /// Tracking started: photos from now on are the rider's to share.
    func openMediaWindow(at t: Int64) throws {
        guard scalarInt("SELECT COUNT(*) FROM media_windows WHERE end IS NULL") == 0 else { return }
        try run("INSERT OR IGNORE INTO media_windows(start, end) VALUES(?1, NULL)", [String(t)])
    }

    /// Tracking stopped: photos after this are not.
    func closeMediaWindow(at t: Int64) throws {
        try run("UPDATE media_windows SET end = MAX(start, ?1) WHERE end IS NULL", [String(t)])
    }

    /// Windows that end after `since` (or are still open), oldest first.
    func mediaWindows(since: Int64) -> [(start: Int64, end: Int64?)] {
        guard let st = try? prepare("SELECT start, end FROM media_windows WHERE end IS NULL OR end >= ?1 ORDER BY start") else { return [] }
        defer { sqlite3_finalize(st) }
        sqlite3_bind_int64(st, 1, since)
        var out: [(start: Int64, end: Int64?)] = []
        while sqlite3_step(st) == SQLITE_ROW {
            let end = sqlite3_column_type(st, 1) == SQLITE_NULL ? nil : sqlite3_column_int64(st, 1)
            out.append((sqlite3_column_int64(st, 0), end))
        }
        return out
    }

    func pruneMediaWindows(before: Int64) {
        try? run("DELETE FROM media_windows WHERE end IS NOT NULL AND end < ?1", [String(before)])
    }

    // MARK: - SQLite plumbing

    private func exec(_ sql: String) throws {
        var err: UnsafeMutablePointer<CChar>?
        guard sqlite3_exec(db, sql, nil, nil, &err) == SQLITE_OK else {
            let msg = err.map { String(cString: $0) } ?? "exec failed"
            sqlite3_free(err)
            throw StoreError(description: msg)
        }
    }

    private func prepare(_ sql: String) throws -> OpaquePointer {
        var st: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &st, nil) == SQLITE_OK, let st else { throw lastError() }
        return st
    }

    private func run(_ sql: String, _ args: [String]) throws {
        let st = try prepare(sql)
        defer { sqlite3_finalize(st) }
        for (i, a) in args.enumerated() { sqlite3_bind_text(st, Int32(i + 1), a, -1, TrackStore.transient) }
        guard sqlite3_step(st) == SQLITE_DONE else { throw lastError() }
    }

    private func queryRow<T>(_ sql: String, _ args: [String], _ read: (OpaquePointer) -> T) throws -> T? {
        let st = try prepare(sql)
        defer { sqlite3_finalize(st) }
        for (i, a) in args.enumerated() { sqlite3_bind_text(st, Int32(i + 1), a, -1, TrackStore.transient) }
        guard sqlite3_step(st) == SQLITE_ROW else { return nil }
        return read(st)
    }

    private func scalarInt(_ sql: String) -> Int {
        guard let st = try? prepare(sql) else { return 0 }
        defer { sqlite3_finalize(st) }
        return sqlite3_step(st) == SQLITE_ROW ? Int(sqlite3_column_int64(st, 0)) : 0
    }

    private func bind(_ st: OpaquePointer, _ i: Int32, _ v: Double?) {
        if let v { sqlite3_bind_double(st, i, v) } else { sqlite3_bind_null(st, i) }
    }

    private func double(_ st: OpaquePointer, _ i: Int32) -> Double? {
        sqlite3_column_type(st, i) == SQLITE_NULL ? nil : sqlite3_column_double(st, i)
    }

    private func text(_ st: OpaquePointer, _ i: Int32) -> String? {
        guard let c = sqlite3_column_text(st, i) else { return nil }
        return String(cString: c)
    }

    private func lastError() -> StoreError {
        StoreError(description: db.map { String(cString: sqlite3_errmsg($0)) } ?? "sqlite error")
    }
}
