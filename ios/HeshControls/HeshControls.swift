import AppIntents
import SwiftUI
import WidgetKit

@main
struct HeshControls: WidgetBundle {
    var body: some Widget {
        BookmarkControlWidget()
    }
}

/// The Bookmark button for the Lock Screen and Control Center. The tap runs `BookmarkIntent` in the
/// app; this only draws the button with the label the app left for it.
struct BookmarkControlWidget: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: BookmarkControlInfo.kind, provider: Provider()) { label in
            ControlWidgetButton(action: BookmarkIntent()) {
                Label(label, systemImage: label == BookmarkControlInfo.done ? "bookmark.fill" : "bookmark")
            }
        }
        .displayName("Bookmark in Hesh")
        .description("Mark this spot on your track.")
    }

    struct Provider: ControlValueProvider {
        var previewValue: String { BookmarkControlInfo.idle }

        func currentValue() async throws -> String {
            BookmarkControlInfo.label()
        }
    }
}
