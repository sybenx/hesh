import CoreLocation
import CoreMotion
import Photos
import SwiftUI
import UserNotifications

/// The one native screen over the map: the one-time permissions, one Allow per row. Shown after
/// joining and whenever the map asks (Finish setting up, or Start without location access). The
/// words are Android's wherever the row is the same.
struct SetupView: View {
    private enum Row: Hashable { case location, motion, notifications, keepRunning, photos }
    private enum RowState { case done, ask, settings }

    let request: SetupRequest
    /// The rider's name, for "You're in, Ann" (it arrives a moment after joining).
    let name: String?
    /// Start skiing was waiting on location access: start now.
    var onStart: () -> Void
    var onDone: () -> Void
    @ObservedObject private var tracker = AppServices.shared.tracker
    @ObservedObject private var media = AppServices.shared.media
    @ObservedObject private var notifier = AppServices.shared.notifier
    @State private var asking: Row?
    @State private var startPending = false

    private var rows: [Row] {
        var r: [Row] = [.location]
        if tracker.motionAvailable { r.append(.motion) }
        r.append(.notifications)
        // Background App Refresh is on for almost everyone: a row only when it is off.
        if !SetupChecks.keepRunning(tracker) { r.append(.keepRunning) }
        r.append(.photos)
        return r
    }

    /// Rows recording all day depends on that are still missing.
    private var required: Int { rows.filter { $0 != .photos && state($0) != .done }.count }
    private var missing: Int { rows.filter { state($0) != .done }.count }

    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    Text(title)
                        .hesh(26, .bold)
                        .foregroundStyle(Hesh.text)
                        .padding(.top, 28)
                        .accessibilityAddTraits(.isHeader)
                    Text(lead)
                        .hesh(16)
                        .foregroundStyle(Hesh.bodyInk)
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.top, 8)
                    VStack(spacing: 0) {
                        ForEach(rows, id: \.self) { r in
                            row(r)
                            Rectangle().fill(Hesh.line).frame(height: 1)
                        }
                    }
                    .padding(.top, 18)
                }
                .padding(.horizontal, 24)
            }
            VStack(spacing: 12) {
                Button("Open the map", action: close)
                    .buttonStyle(HeshButtonStyle(kind: .primary, height: 54))
                    .accessibilityIdentifier("setup-done")
                if required > 0 {
                    // The map's "Finish setting up" row is in You > Settings, and only while one of these is missing.
                    Text("You can finish this later in Settings (tap your picture on the map).")
                        .hesh(13.5).foregroundStyle(Hesh.muted).multilineTextAlignment(.center)
                }
            }
            .padding(.horizontal, 24)
            .padding(.top, 18)
            .padding(.bottom, 16)
        }
        .background(Hesh.page.ignoresSafeArea())
        .environment(\.colorScheme, .light)
        .preferredColorScheme(.light)
        .onAppear { startPending = request.pendingStart }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.willEnterForegroundNotification)) { _ in
            // Back from Settings: show what changed there.
            Task { await notifier.refreshStatus() }
            media.refreshAccess()
        }
        .onChange(of: tracker.authStatus) { _ in startIfAllowed() }
    }

    private var title: String {
        guard request.welcome else { return "Finish setting up" }
        let n = (name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return n.isEmpty ? "You're in" : "You're in, \(n)"
    }

    /// "Three taps now, and Hesh runs all day on its own..." with the real count: one per Allow on
    /// screen, so the number matches the buttons.
    private var lead: String {
        let rest = "Hesh runs all day on its own. It starts by itself when you reach the mountain."
        let n = missing
        guard n > 0 else { return rest }
        let words = [1: "One", 2: "Two", 3: "Three", 4: "Four"]
        return "\(words[n] ?? "\(n)") \(n == 1 ? "tap" : "taps") now, and \(rest)"
    }

    /// Start skiing was waiting for location access: go now, while Hesh is on screen.
    private func startIfAllowed() {
        guard startPending, SetupChecks.canStart(tracker) else { return }
        startPending = false
        onStart()
    }

    private func close() {
        if startPending && !SetupChecks.canStart(tracker) {
            MapApp.shared.show("Hesh needs your location to record your runs.")
        }
        onDone()
    }

    // MARK: - Rows

    private func row(_ r: Row) -> some View {
        let st = state(r)
        return HStack(spacing: 14) {
            VStack(alignment: .leading, spacing: 2) {
                Text(rowTitle(r)).hesh(16, .semibold).foregroundStyle(Hesh.text)
                Text(hint(r, st)).hesh(13.5).foregroundStyle(Hesh.muted)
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
                        .accessibilityLabel("Allow \(rowTitle(r))")
                        .accessibilityIdentifier("allow-\(id(r))")
                case .settings:
                    Button("Settings") { tracker.openSettings() }
                        .buttonStyle(AllowStyle(primary: false))
                        .accessibilityIdentifier("settings-\(id(r))")
                }
            }
        }
        .padding(.vertical, 14)
    }

    private func id(_ r: Row) -> String {
        switch r {
        case .location: return "location"
        case .motion: return "motion"
        case .notifications: return "notifications"
        case .keepRunning: return "keep-running"
        case .photos: return "photos"
        }
    }

    private func rowTitle(_ r: Row) -> String {
        switch r {
        case .location: return "Location, all the time"
        case .motion: return "Motion"
        case .notifications: return "Notifications"
        case .keepRunning: return "Keep running in the background"
        case .photos: return "Photos you take while skiing"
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
        case .keepRunning:
            return "Turn on Background App Refresh so Hesh can start again if the phone closes it."
        case .photos:
            if media.access == .limited { return "Choose Full Access so new photos show up on the map." }
            return "They show up on the map where you took them."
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
        case .keepRunning:
            return SetupChecks.keepRunning(tracker) ? .done : .settings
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
            case .keepRunning: break
            case .photos:
                AppServices.shared.model.sharePhotos = true
                await media.requestAccess()
            }
            asking = nil
            startIfAllowed()
        }
    }
}

/// The small round "Allow" button on a setup row.
struct AllowStyle: ButtonStyle {
    var primary = true

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .hesh(14, .bold)
            .foregroundStyle(primary ? Color.white : Hesh.text)
            .padding(.horizontal, 14)
            .frame(minHeight: 34)
            .background(Capsule().fill(primary ? Hesh.text : Hesh.press))
            .contentShape(Capsule())
            .opacity(configuration.isPressed ? 0.8 : 1)
    }
}
