import AppIntents

/// "Bookmark in Hesh": the Lock Screen and Control Center control's action, also in Shortcuts and
/// on the Action button. A `LiveActivityIntent` so it runs in the app's own process, where the
/// tracker and its event queue live, without opening the app. The control's copy of this type
/// (HESH_WIDGET) only describes it; the app's copy does the work.
@available(iOS 17.0, *)
struct BookmarkIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Bookmark in Hesh"
    static let description = IntentDescription("Mark this spot on your track.")
    static let openAppWhenRun = false
    static let authenticationPolicy: IntentAuthenticationPolicy = .alwaysAllowed

    @MainActor
    func perform() async throws -> some IntentResult {
        #if !HESH_WIDGET
        await BookmarkControl.tapped()
        #endif
        return .result()
    }
}
