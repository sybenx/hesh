import SwiftUI

/// The map is the app; joining, You and Settings are its own screens.
struct RootView: View {
    @ObservedObject var model: AppModel

    var body: some View {
        MapScreen(app: MapApp.shared, model: model)
            .onOpenURL { url in
                // Scan to sign in: a joined phone opens the approve page in its map.
                if let path = Bridge.linkPath(url), model.identity != nil { MapApp.shared.open(path: path) }
            }
    }
}
