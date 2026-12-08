import Foundation

/// The web map's side of `window.CorduroyApp`, free of UIKit: every argument from the page is
/// checked here before the app acts on it, and `appInfo()` is built here. Anything malformed is
/// ignored, never thrown. The same rules as Android's `Bridge`.
enum Bridge {
    /// A resort or rider id: letters, digits, - and _, at most 64.
    static func id(_ s: String?) -> String? {
        guard let t = s?.trimmingCharacters(in: .whitespacesAndNewlines), (1...64).contains(t.count),
              t.unicodeScalars.allSatisfy({ CharacterSet.alphanumerics.contains($0) && $0.isASCII || $0 == "-" || $0 == "_" })
        else { return nil }
        return t
    }

    /// A rider token as the server hands it out; no spaces, quotes or control characters.
    static func token(_ s: String?) -> String? {
        guard let t = s?.trimmingCharacters(in: .whitespacesAndNewlines), (8...512).contains(t.count) else { return nil }
        let ok = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._~+/=-")
        return t.unicodeScalars.allSatisfy { ok.contains($0) } ? t : nil
    }

    /// "true" or "false". The page sends strings; a JS boolean arrives as the same words.
    static func flag(_ s: String?) -> Bool? {
        switch s?.trimmingCharacters(in: .whitespacesAndNewlines) {
        case "true": return true
        case "false": return false
        default: return nil
        }
    }

    /// Text for the share sheet: something to share, and not a book.
    static func text(_ s: String?, max: Int = 2000) -> String? {
        guard let t = s?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty, t.count <= max else { return nil }
        return t
    }

    /// A UUID made by the page (a bookmark's id), lowercased.
    static func uuid(_ s: String?) -> String? {
        guard let t = s?.trimmingCharacters(in: .whitespacesAndNewlines), let u = UUID(uuidString: t) else { return nil }
        return u.uuidString.lowercased()
    }

    /// Where the map opens: a path on the server ("/..."), never another site.
    static func path(_ s: String?) -> String? {
        guard let p = s?.trimmingCharacters(in: .whitespacesAndNewlines), p.hasPrefix("/"), !p.hasPrefix("//"),
              !p.contains("\\"), p.count <= 2048,
              !p.unicodeScalars.contains(where: { CharacterSet.whitespacesAndNewlines.contains($0) || CharacterSet.controlCharacters.contains($0) })
        else { return nil }
        return p
    }

    /// Scan to sign in (contract 0.9.4): `hesh://link/<code>` becomes the map page `/link/<code>`;
    /// anything else is nil.
    static func linkPath(_ url: URL?) -> String? {
        guard let url, url.scheme?.lowercased() == "hesh", url.host?.lowercased() == "link" else { return nil }
        let parts = url.path.split(separator: "/").map(String.init)
        guard parts.count == 1, let code = parts.first, (16...64).contains(code.count),
              code.unicodeScalars.allSatisfy({ CharacterSet.alphanumerics.contains($0) && $0.isASCII || $0 == "-" || $0 == "_" })
        else { return nil }
        return "/link/" + code
    }

    /// `appInfo()`: the app's own rows in the web's Settings (web/src/nativeApp.ts, `AppInfo`).
    static func appInfo(versionName: String, versionCode: Int?, updateLine: String?, photosAllowed: Bool, cellUpload: Bool,
                        autoTrack: Bool, server: String, unsentPoints: Int, setAsidePoints: Int = 0) -> [String: Any] {
        [
            "v": 1,
            "platform": "ios",
            "version_name": versionName,
            "version_code": versionCode.map { $0 as Any } ?? NSNull(),
            "update_line": updateLine.map { $0 as Any } ?? NSNull(),
            "update_needs_tap": false,
            "photos_allowed": photosAllowed,
            "cell_upload": cellUpload,
            "auto_track": autoTrack,
            "server": server,
            "unsent_points": max(0, unsentPoints),
            "set_aside_points": max(0, setAsidePoints),
        ]
    }

    /// The line after "Hesh 0.1.0" in Settings: when this install stops opening (free signing
    /// lasts 7 days). "Works until Sat, Dec 5", or a nudge to reinstall in its last two days.
    static func installLine(expires: Date?, now: Date, calendar: Calendar = .current, locale: Locale = .current) -> String? {
        guard let expires else { return nil }
        if expires <= now { return "Reinstall from the Mac" }
        if InstallInfo.needsWarning(expires: expires, now: now) {
            return "Reinstall by \(InstallInfo.dayAndTime(expires, from: now, calendar: calendar, locale: locale))"
        }
        let f = DateFormatter()
        f.calendar = calendar
        f.timeZone = calendar.timeZone
        f.locale = locale
        f.setLocalizedDateFormatFromTemplate("EEEMMMd")
        return "Works until \(f.string(from: expires))"
    }
}

/// Bookmarks (contract 0.9.13): the rider marks this moment, from the Lock Screen or Control Center
/// control or the map. A bookmark is a `bookmark` event in the same queue as jumps and state
/// changes, so one tapped with no signal goes up later. It carries no position: the server finds
/// the place from the rider's track at `t`. Android's `BookmarkRules`.
enum BookmarkRules {
    /// The contract's `EventIn` for a bookmark: `id`, `t`, `type`, and `resort_id` when known.
    static func event(id: String, t: Int64, resortId: String?) -> EventIn {
        EventIn(id: id, t: t, type: "bookmark", resortId: resortId)
    }

    /// What `CorduroyApp.bookmark()` hands the map: `{"id":"<uuid>","t":<ms>}`.
    static func reply(id: String, t: Int64) -> String {
        JSONText.object(["id": id, "t": t])
    }

    /// The session resort to send with a bookmark at `now`: the one being recorded at, or after a
    /// stop the one recorded at earlier that same day. Otherwise none, and the server goes by the
    /// rider's trip.
    static func resortFor(_ s: MachineState, now: Int64, calendar: Calendar = .current) -> String? {
        switch s.state {
        case .riding, .paused:
            return s.sessionResort?.resort.id
        case .stopped:
            guard let start = s.sessionStart, TrackerUi.sameDay(start, now, calendar) else { return nil }
            return s.sessionResort?.resort.id
        case .off, .waiting:
            return nil
        }
    }

    /// The Lock Screen control bookmarks only while recording at a resort (Android: the Recording
    /// notification has a Bookmark button only then).
    static func inControl(_ s: MachineState) -> Bool {
        s.state == .riding || s.state == .paused
    }

    /// The time a page says it bookmarked at, unless it is far off the phone's clock.
    static func time(_ fromPage: Int64?, now: Int64) -> Int64 {
        guard let t = fromPage, abs(t - now) <= 120_000 else { return now }
        return t
    }
}

/// What to ask before signing out ("Join as someone else", leaving the group). Android's
/// `LeaveRules`, word for word.
enum LeaveRules {
    /// A question before signing out: `confirm` goes ahead, `cancel` keeps things as they are.
    struct Warning: Equatable, Identifiable {
        var title: String
        var text: String
        var confirm: String
        var cancel: String
        var id: String { title + text }
    }

    /// `points` still waiting to upload, `setAside` points the server refused, `photos` still
    /// waiting. Nil when nothing is lost.
    static func unsentWarning(points: Int, photos: Int, setAside: Int = 0) -> String? {
        let track = points + setAside
        switch (track > 0, photos > 0) {
        case (false, false): return nil
        case (true, false): return "Some of your track hasn't uploaded yet. Going on deletes it from this phone."
        case (false, true): return "Some photos haven't uploaded yet. Going on stops sending them."
        case (true, true): return "Some of your track and photos haven't uploaded yet. Going on deletes them from this phone."
        }
    }

    /// Nil when nothing is recording or unsent. `waiting`: started, but not at a mountain yet.
    static func signOutWarning(running: Bool, points: Int, photos: Int, setAside: Int = 0, waiting: Bool = false) -> Warning? {
        let unsent = unsentWarning(points: points, photos: photos, setAside: setAside)
        if running {
            return Warning(title: "Stop recording?",
                           text: (waiting ? "Hesh starts recording when you reach a mountain." : "Hesh is recording right now.")
                               + " Going on stops it." + (unsent.map { " \($0)" } ?? ""),
                           confirm: "Stop and go on", cancel: "Keep recording")
        }
        if let unsent {
            return Warning(title: "Delete what hasn't uploaded?", text: "\(unsent) Connect to the internet first to keep it.",
                           confirm: "Delete and go on", cancel: "Keep it")
        }
        return nil
    }
}
