import UIKit
import WidgetKit

/// A tap on the Bookmark control (or the Shortcuts action), in the app's process. Android's
/// notification Bookmark button: a bookmark only while recording at a resort, a light buzz, and
/// the label says "Bookmarked" for a moment. A control can't hide when nothing is recording, so
/// then it says "Not recording" instead.
@MainActor
enum BookmarkControl {
    static func tapped() async {
        let s = AppServices.shared
        let saved = BookmarkRules.inControl(s.tracker.snapshot) && Bookmarks.add(from: "control") != nil
        if saved {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
        } else {
            s.log.add("bookmark", "control tapped while not recording")
        }
        BookmarkControlInfo.show(saved ? BookmarkControlInfo.done : BookmarkControlInfo.notRecording)
        reload()
        // Put the usual label back once it runs out.
        try? await Task.sleep(nanoseconds: UInt64((BookmarkControlInfo.showFor + 0.2) * 1_000_000_000))
        reload()
    }

    private static func reload() {
        if #available(iOS 18.0, *) {
            ControlCenter.shared.reloadControls(ofKind: BookmarkControlInfo.kind)
        }
    }
}
