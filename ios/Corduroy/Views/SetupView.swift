import CoreLocation
import CoreMotion
import Photos
import SwiftUI
import UserNotifications

/// The one-time setup after joining (and again from You): what Hesh needs from the phone, one
/// Allow each, asked at home instead of in a lift line.
struct SetupView: View {
    enum Mode { case first, later }
    private enum Row: Hashable { case location, motion, notifications, photos }
    private enum RowState { case done, ask, settings }

    @ObservedObject var model: AppModel
    @ObservedObject var tracker: TrackerController
    @ObservedObject var media: MediaService
    @ObservedObject var notifier: Notifier
    var mode: Mode = .first
    var onDone: () -> Void
    @State private var asking: Row?

    private var rows: [Row] {
        tracker.motionAvailable ? [.location, .motion, .notifications, .photos] : [.location, .notifications, .photos]
    }

    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    Text(title)
                        .hesh(26, .bold)
                        .foregroundStyle(Hesh.text)
                        .padding(.top, mode == .first ? 40 : 28)
                    Text(lede)
                        .hesh(16)
                        .foregroundStyle(Hesh.bodyInk)
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.top, 10)
                    VStack(spacing: 0) {
                        ForEach(rows, id: \.self) { r in
                            row(r)
                            Rectangle().fill(Hesh.line).frame(height: 1)
                        }
                    }
                    .padding(.top, 22)
                }
                .padding(.horizontal, 24)
            }
            VStack(spacing: 12) {
                Button(mode == .first ? "Continue" : "Done", action: onDone)
                    .buttonStyle(HeshButtonStyle(kind: .primary, height: 54))
                    .accessibilityIdentifier("setup-done")
                if mode == .first {
                    Text("You can do this later from You.").hesh(13).foregroundStyle(Hesh.muted)
                }
            }
            .padding(.horizontal, 24)
            .padding(.top, 8)
            .padding(.bottom, 16)
        }
        .background(Hesh.page.ignoresSafeArea())
        .environment(\.colorScheme, .light)
        .preferredColorScheme(.light)
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.willEnterForegroundNotification)) { _ in
            // Back from Settings: show what changed there.
            Task { await notifier.refreshStatus() }
            media.refreshAccess()
        }
    }

    private var title: String {
        guard mode == .first else { return "Permissions" }
        let first = (model.identity?.riderName ?? "").split(separator: " ").first.map(String.init) ?? ""
        return first.isEmpty ? "You're in" : "You're in, \(first)"
    }

    private var lede: String {
        guard mode == .first else { return "Hesh asks once for each. Anything you skipped can be turned on here." }
        return "\(Texts.taps(rows.count)) now, and Hesh runs all day on its own. It starts by itself when you reach the mountain."
    }

    // MARK: - Rows

    private func row(_ r: Row) -> some View {
        let st = state(r)
        return HStack(spacing: 14) {
            VStack(alignment: .leading, spacing: 3) {
                Text(rowTitle(r)).hesh(16, .semibold).foregroundStyle(Hesh.text)
                Text(hint(r, st)).hesh(14).foregroundStyle(Hesh.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .accessibilityElement(children: .combine)
            Spacer(minLength: 8)
            if asking == r {
                ProgressView().frame(width: 64, height: 32)
            } else {
                switch st {
                case .done:
                    Image(systemName: "checkmark")
                        .font(.system(size: 14, weight: .bold))
                        .foregroundStyle(Hesh.green)
                        .frame(width: 28, height: 28)
                        .background(Circle().fill(Hesh.greenTint))
                        .accessibilityLabel("Allowed")
                case .ask:
                    Button("Allow") { ask(r) }
                        .buttonStyle(AllowStyle())
                        .disabled(asking != nil)
                        .accessibilityIdentifier("allow-\(id(r))")
                case .settings:
                    Button("Settings") { tracker.openSettings() }
                        .buttonStyle(AllowStyle(primary: false))
                        .accessibilityIdentifier("settings-\(id(r))")
                }
            }
        }
        .padding(.vertical, 16)
    }

    private func id(_ r: Row) -> String {
        switch r {
        case .location: return "location"
        case .motion: return "motion"
        case .notifications: return "notifications"
        case .photos: return "photos"
        }
    }

    private func rowTitle(_ r: Row) -> String {
        switch r {
        case .location: return "Location, all the time"
        case .motion: return "Motion"
        case .notifications: return "Notifications"
        case .photos: return "Photos"
        }
    }

    private func hint(_ r: Row, _ st: RowState) -> String {
        switch r {
        case .location:
            if st == .settings && tracker.authStatus == .authorizedAlways && !tracker.preciseLocation {
                return "Turn on Precise Location so your runs show up."
            }
            if st == .settings && tracker.authStatus == .authorizedWhenInUse {
                return "Set Location to Always so your dot keeps moving with the phone in your pocket."
            }
            return "So your dot keeps moving with the phone in your pocket."
        case .motion:
            return "So Hesh pauses while you're at lunch and saves battery."
        case .notifications:
            return "So you know when Hesh stops on its own."
        case .photos:
            if media.access == .limited { return "Choose Full Access so new photos you take while skiing show up." }
            return "So photos you take while skiing pop up on the map."
        }
    }

    private func state(_ r: Row) -> RowState {
        switch r {
        case .location:
            switch tracker.authStatus {
            case .authorizedAlways: return tracker.preciseLocation ? .done : .settings
            case .notDetermined: return .ask
            case .authorizedWhenInUse: return tracker.canAskAlways ? .ask : .settings
            default: return .settings
            }
        case .motion:
            switch tracker.motionStatus {
            case .authorized: return .done
            case .notDetermined: return .ask
            default: return .settings
            }
        case .notifications:
            switch notifier.status {
            case .authorized, .provisional, .ephemeral: return .done
            case .notDetermined: return .ask
            default: return .settings
            }
        case .photos:
            switch media.access {
            case .authorized: return .done
            case .notDetermined: return .ask
            default: return .settings
            }
        }
    }

    private func ask(_ r: Row) {
        asking = r
        Task {
            switch r {
            case .location: await tracker.askLocation()
            case .motion: await tracker.askMotion()
            case .notifications: await notifier.requestIfUndetermined()
            case .photos: await media.requestAccess()
            }
            asking = nil
        }
    }
}

/// The small round "Allow" button on a setup row.
struct AllowStyle: ButtonStyle {
    var primary = true

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .hesh(14.5, .bold)
            .foregroundStyle(primary ? Color.white : Hesh.text)
            .padding(.horizontal, 15)
            .frame(minHeight: 32)
            .background(Capsule().fill(primary ? Hesh.text : Hesh.press))
            .contentShape(Capsule())
            .opacity(configuration.isPressed ? 0.8 : 1)
    }
}
