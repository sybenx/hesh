import Foundation

/// What the app and the Bookmark control (HeshControls) share: the control's kind and the label it
/// shows. The app writes the label after a tap; the control reads it. Both sides see the same
/// values through the App Group. Without one (a signing that can't add it) the control just keeps
/// saying Bookmark.
enum BookmarkControlInfo {
    static let kind = "cc.aaro.corduroy.bookmark"
    static let appGroup = "group.cc.aaro.corduroy"

    static let idle = "Bookmark"
    static let done = "Bookmarked"
    static let notRecording = "Not recording"

    /// How long "Bookmarked" or "Not recording" stays up after a tap. Android's notification title
    /// says "Bookmarked" for the same 3 s.
    static let showFor: TimeInterval = 3

    private static let labelKey = "bookmarkControl.label"
    private static let untilKey = "bookmarkControl.until"

    private static var shared: UserDefaults? { UserDefaults(suiteName: appGroup) }

    /// The control's label now: the one a tap set, until it runs out.
    static func label(now: Date = Date()) -> String {
        guard let d = shared, let text = d.string(forKey: labelKey),
              d.double(forKey: untilKey) > now.timeIntervalSince1970 else { return idle }
        return text
    }

    /// Shows `text` on the control for `showFor` seconds.
    static func show(_ text: String, now: Date = Date()) {
        guard let d = shared else { return }
        d.set(text, forKey: labelKey)
        d.set(now.timeIntervalSince1970 + showFor, forKey: untilKey)
    }
}
