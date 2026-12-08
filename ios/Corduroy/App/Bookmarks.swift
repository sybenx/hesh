import Foundation

/// Bookmarks (contract 0.9.13): a `bookmark` event into the tracker's event queue (the `events`
/// table, sent with the jumps and state changes and retried until the server has it), so a tap with
/// no signal still arrives later. Android's `Bookmarks`.
@MainActor
enum Bookmarks {
    struct Mark: Equatable {
        let id: String
        let t: Int64
    }

    /// Queues a bookmark for now (or for `t`, when the map made it a moment ago). Nil when this phone
    /// isn't signed in to a rider or the write failed.
    @discardableResult
    static func add(id: String? = nil, t: Int64? = nil, from: String) -> Mark? {
        let s = AppServices.shared
        guard s.model.identity != nil, !s.model.needsRejoin, let store = s.store else { return nil }
        let now = nowMs()
        let at = BookmarkRules.time(t, now: now)
        let mark = Mark(id: id ?? UUID().uuidString.lowercased(), t: at)
        let event = BookmarkRules.event(id: mark.id, t: mark.t, resortId: BookmarkRules.resortFor(s.tracker.snapshot, now: at))
        do {
            try store.addEvent(event)
        } catch {
            s.log.add("bookmark", "from the \(from) not saved: \(error)")
            return nil
        }
        s.log.add("bookmark", "from the \(from)")
        s.uploader.flush(reason: "bookmark", force: true, batches: false)
        return mark
    }
}
