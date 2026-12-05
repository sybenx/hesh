import PhotosUI
import SwiftUI

/// You: your picture, name and color as the group sees them, the day's recording, what
/// happens to your photos, the group code to pass on, and the way out. Every change goes up at once.
struct YouView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var account: AccountService
    @ObservedObject var tracker: TrackerController
    @ObservedObject var uploader: Uploader
    @ObservedObject var media: MediaService
    @ObservedObject var notifier: Notifier
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var loaded = false
    @State private var pick: PhotosPickerItem?
    @State private var choosePicture = false
    @State private var pictureMenu = false
    @State private var pictureProblem: String?
    @State private var nameProblem: String?
    @State private var colorProblem: String?
    @State private var photosProblem: String?
    @State private var copied = false
    @State private var confirmLeave = false
    @State private var showPermissions = false
    @FocusState private var editingName: Bool

    private var s: MachineState { tracker.snapshot }
    private var active: Bool { s.state == .riding || s.state == .paused || s.state == .waiting }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    header
                    identity
                    if active { recordingBlock }
                    colors
                    switches
                    Rectangle().fill(Hesh.line).frame(height: 1)
                    rows
                    leave
                    if let p = account.loadProblem {
                        Text(p).hesh(13).foregroundStyle(Hesh.muted)
                    }
                }
                .padding(.horizontal, 18)
                .padding(.top, 8)
                .padding(.bottom, 24)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(Hesh.page.ignoresSafeArea())
            .toolbar(.hidden, for: .navigationBar)
        }
        .environment(\.colorScheme, .light)
        .preferredColorScheme(.light)
        .task {
            name = account.name
            await account.load()
            if !editingName { name = account.name }
            loaded = true
        }
        .onChange(of: pick) { item in
            guard let item else { return }
            Task {
                pictureProblem = nil
                guard let data = try? await item.loadTransferable(type: Data.self) else {
                    pictureProblem = "That picture can't be used. Pick another one."
                    return
                }
                pictureProblem = await account.setPicture(imageData: data)
                pick = nil
            }
        }
        .photosPicker(isPresented: $choosePicture, selection: $pick, matching: .images)
        .sheet(isPresented: $showPermissions) {
            SetupView(model: model, tracker: tracker, media: media, notifier: notifier, mode: .later) {
                showPermissions = false
            }
        }
        .alert("Join as someone else?", isPresented: $confirmLeave) {
            Button("Join again", role: .destructive) {
                if active { tracker.stopTapped() }  // nothing records for a phone that left
                model.forgetThisPhone()
                dismiss()
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This phone leaves \(model.identity?.groupName ?? "the group") until you join with a code. "
                 + "Your track so far stays and uploads after you join.")
        }
    }

    // MARK: - Top

    private var header: some View {
        HStack {
            Button {
                dismiss()
            } label: {
                HStack(spacing: 2) {
                    Image(systemName: "chevron.left").font(.system(size: 17, weight: .semibold))
                    Text("Back").hesh(15, .semibold)
                }
                .foregroundStyle(Hesh.link)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.leading, -6)
            .accessibilityIdentifier("done")
            .accessibilityLabel("Back")
            Spacer()
            if account.busy { ProgressView() }
        }
    }

    private var identity: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 16) {
                Button {
                    if account.avatarURL == nil { choosePicture = true } else { pictureMenu = true }
                } label: {
                    AvatarView(url: account.avatarURL, color: account.color, name: account.name, size: 64)
                        .overlay(alignment: .bottomTrailing) {
                            Image(systemName: "camera")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(Hesh.text)
                                .frame(width: 24, height: 24)
                                .background(Circle().fill(.white).shadow(color: .black.opacity(0.25), radius: 1.5, y: 1))
                                .offset(x: 2, y: 2)
                        }
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("pick-picture")
                .accessibilityLabel(account.avatarURL == nil ? "Add a picture" : "Change picture")
                .accessibilityValue(account.avatarURL == nil ? "No picture" : "Picture")
                .confirmationDialog("Your picture", isPresented: $pictureMenu, titleVisibility: .hidden) {
                    Button("Choose a picture") { choosePicture = true }
                    Button("Remove picture", role: .destructive) {
                        Task { pictureProblem = await account.removePicture() }
                    }
                    .accessibilityIdentifier("remove-picture")
                }
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 8) {
                        TextField("Your name", text: $name)
                            .hesh(22, .bold)
                            .foregroundStyle(Hesh.text)
                            .textInputAutocapitalization(.words)
                            .autocorrectionDisabled()
                            .submitLabel(.done)
                            .onSubmit(saveName)
                            .focused($editingName)
                            .accessibilityIdentifier("name")
                            .accessibilityLabel("Your name")
                        if loaded && Account.cleanName(name) != account.name {
                            Button("Save", action: saveName)
                                .buttonStyle(PillButtonStyle())
                                .accessibilityIdentifier("save-name")
                        }
                    }
                    Text(model.identity?.groupName ?? "").hesh(14).foregroundStyle(Hesh.muted)
                }
            }
            problem(pictureProblem)
            problem(nameProblem)
        }
    }

    /// Recording (or waiting) right now, with the way to end it.
    private var recordingBlock: some View {
        let waiting = s.state == .waiting
        return HStack(spacing: 12) {
            Circle().fill(Hesh.green).frame(width: 10, height: 10).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                Text(waiting ? "Waiting for the mountain" : Texts.recordingTitle(s, clock: tracker.clock))
                    .hesh(15, .bold)
                    .foregroundStyle(Hesh.green)
                Text(waiting ? Texts.waiting.body : Texts.recordingDetail(s, clock: tracker.clock))
                    .hesh(13)
                    .foregroundStyle(Hesh.bodyInk)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .accessibilityElement(children: .combine)
            Spacer(minLength: 0)
        }
        .padding(14)
        .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Hesh.greenTint))
    }

    private var colors: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Your color").hesh(13, .semibold).foregroundStyle(Hesh.muted)
            ColorGrid(palette: account.palette, selected: Binding(
                get: { account.color },
                set: { c in
                    guard let c else { return }
                    Task { colorProblem = await account.setColor(c) }
                }))
            problem(colorProblem)
        }
    }

    // MARK: - Photos

    private var switches: some View {
        VStack(alignment: .leading, spacing: 16) {
            SwitchRow(title: "Track automatically",
                      hint: tracker.authStatus == .authorizedAlways
                          ? "Recording starts by itself when you get to a mountain. Turn off to use Start instead."
                          : "Needs location set to Always. Until then, tap Start at the mountain.",
                      isOn: Binding(get: { tracker.autoTrack }, set: { tracker.autoTrack = $0 }), id: "auto-track")
            SwitchRow(title: "Share photos you take while skiing", hint: sharingHint,
                      isOn: Binding(get: { model.sharePhotos }, set: { on in
                          model.sharePhotos = on
                          if on { Task { await media.requestAccess() } }
                      }), id: "share-photos")
            if model.sharePhotos && (media.access == .denied || media.access == .restricted || media.access == .limited) {
                Button("Allow photos in Settings") { tracker.openSettings() }
                    .buttonStyle(PillButtonStyle())
            }
            SwitchRow(title: "Show them to people who are just watching", hint: "Your group always sees them.",
                      isOn: Binding(get: { account.rider?.mediaPublic ?? true },
                                    set: { on in Task { photosProblem = await account.setMediaPublic(on) } }),
                      id: "media-public")
                .disabled(account.rider == nil)
            problem(photosProblem)
            SwitchRow(title: "Use cell data for photos and videos",
                      hint: "Previews always go right away. Full size waits for wifi when this is off.",
                      isOn: $model.cellUpload, id: "cell-toggle")
        }
    }

    private var sharingHint: String {
        guard model.sharePhotos else { return "They pop up on the map where you took them." }
        switch media.access {
        case .denied, .restricted: return "Photos are off for Hesh, so none go up yet."
        case .limited: return "Hesh only sees the photos you picked, so new ones won't go up."
        default: return "They pop up on the map where you took them."
        }
    }

    // MARK: - Group, server, more

    private var rows: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let code = model.identity?.groupCode, !code.isEmpty {
                InfoRow(icon: "person.2", title: "Group code: \(code)",
                        hint: "Give it to someone skiing with you so they show up on the map") {
                    Button(copied ? "Copied" : "Copy") {
                        UIPasteboard.general.string = code
                        copied = true
                        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { copied = false }
                    }
                    .buttonStyle(PillButtonStyle())
                    .accessibilityIdentifier("copy-code")
                }
            }
            InfoRow(icon: "mappin.and.ellipse", title: "Server",
                    hint: model.identity?.server.replacingOccurrences(of: "https://", with: "") ?? model.serverText) {
                EmptyView()
            }
            .accessibilityElement(children: .combine)
            Button {
                showPermissions = true
            } label: {
                InfoRow(icon: "checkmark.shield", title: "Permissions", hint: "Location, motion, notifications and photos") {
                    chevron
                }
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("permissions")
            NavigationLink {
                SettingsView(model: model, tracker: tracker, uploader: uploader, media: media)
            } label: {
                InfoRow(icon: "waveform.path.ecg", title: "Tracking details",
                        hint: "What Hesh is doing now, and a log to send if something looks wrong") {
                    chevron
                }
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("settings")
        }
    }

    private var chevron: some View {
        Image(systemName: "chevron.right")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(Hesh.muted)
    }

    private var leave: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button {
                confirmLeave = true
            } label: {
                Text("Join as someone else")
                    .hesh(15, .semibold)
                    .foregroundStyle(Hesh.link)
                    .frame(minHeight: 36)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("leave")
        }
        .padding(.top, 4)
    }

    // MARK: - Helpers

    private func saveName() {
        Task {
            nameProblem = await account.rename(name)
            if nameProblem == nil {
                name = account.name
                editingName = false  // done: the keyboard goes away
            }
        }
    }

    @ViewBuilder
    private func problem(_ text: String?) -> some View {
        if let text {
            Text(text).hesh(13).foregroundStyle(Hesh.red)
        }
    }
}
