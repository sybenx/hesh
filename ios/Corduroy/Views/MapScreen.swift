import SwiftUI
import WebKit

/// The whole app: the web map, full screen, with Setup and "Runs and lifts" over it when asked
/// for, the share sheet, the sign-out question, and a short line at the bottom now and then.
struct MapScreen: View {
    @ObservedObject var app: MapApp
    @ObservedObject var model: AppModel

    var body: some View {
        ZStack(alignment: .bottom) {
            Hesh.page.ignoresSafeArea()
            WebViewHost(webView: app.webView)
                .ignoresSafeArea()
                .accessibilityIdentifier("map")
            if let note = app.note {
                Text(note)
                    .hesh(14.5, .semibold)
                    .foregroundStyle(.white)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 11)
                    .background(Capsule().fill(Hesh.text).shadow(color: .black.opacity(0.25), radius: 10, y: 6))
                    .padding(.horizontal, 24)
                    .padding(.bottom, 110)
                    .transition(.opacity)
                    .allowsHitTesting(false)
                    .accessibilityIdentifier("note")
            }
        }
        .animation(.easeInOut(duration: 0.2), value: app.note)
        .environment(\.colorScheme, .light)
        .preferredColorScheme(.light)
        .onAppear { app.start() }
        .fullScreenCover(item: $app.setup) { req in
            SetupView(request: req, name: model.identity?.riderName) {
                app.startNow(anyway: req.anyway)
            } onDone: {
                app.setup = nil
            }
        }
        .sheet(item: $app.status) { page in
            RunsAndLiftsView(target: page) { status in
                await model.shareResortStatus(resortId: page.resort.id, status)
            }
            .tint(Hesh.link)
            .environment(\.colorScheme, .light)
            .preferredColorScheme(.light)
        }
        .sheet(item: $app.share) { content in
            ActivityView(items: content.items)
        }
        .alert(app.signOutAsk?.title ?? "", isPresented: Binding(get: { app.signOutAsk != nil },
                                                                  set: { if !$0 { app.signOutAsk = nil } }),
               presenting: app.signOutAsk) { w in
            Button(w.confirm, role: .destructive) {
                app.signOutAsk = nil
                app.signOutNow()
            }
            Button(w.cancel, role: .cancel) { app.signOutAsk = nil }
        } message: { w in
            Text(w.text)
        }
    }
}

/// The system share sheet.
struct ActivityView: UIViewControllerRepresentable {
    let items: [Any]

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: items, applicationActivities: nil)
    }

    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
