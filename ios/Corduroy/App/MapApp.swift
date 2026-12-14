import Combine
import CoreLocation
import Photos
import SwiftUI
import UIKit
import UserNotifications
import WebKit

/// Why Setup is showing. `welcome`: right after joining ("You're in"). `pendingStart`: Start skiing
/// (or Start anyway, `anyway`) was tapped without location access; recording starts the moment it
/// is allowed. Android's `SetupRequest`.
struct SetupRequest: Identifiable, Equatable {
    var welcome: Bool
    var pendingStart = false
    var anyway = false
    let id = UUID()
}

/// The one-time setup's rows, read from the phone.
@MainActor
enum SetupChecks {
    /// "Location, all the time": Always, with Precise Location.
    static func location(_ t: TrackerController) -> Bool { t.authStatus == .authorizedAlways && t.preciseLocation }
    static func motion(_ t: TrackerController) -> Bool { !t.motionAvailable || t.motionStatus == .authorized }
    static func notifications(_ n: Notifier) -> Bool {
        n.status == .authorized || n.status == .provisional || n.status == .ephemeral
    }
    /// Background App Refresh, so iOS can start Hesh again after closing it. Low Power Mode turns
    /// it off for every app; that is not something to set up.
    static func keepRunning(_ t: TrackerController) -> Bool { t.backgroundRefresh == .available || t.lowPowerMode }
    static func photos(_ m: MediaService) -> Bool { m.access == .authorized }

    /// The bridge's `setup_needed`: a row recording all day depends on is missing. Photos are extra.
    static func needed(_ s: AppServices) -> Bool {
        !location(s.tracker) || !motion(s.tracker) || !notifications(s.notifier) || !keepRunning(s.tracker)
    }

    /// Rows still to allow, photos included.
    static func missing(_ s: AppServices) -> Int {
        [location(s.tracker), motion(s.tracker), notifications(s.notifier), keepRunning(s.tracker), photos(s.media)]
            .filter { !$0 }.count
    }

    /// Hesh may use location at all (Start can go ahead; the tracker asks for Precise itself).
    static func canStart(_ t: TrackerController) -> Bool {
        t.authStatus == .authorizedAlways || t.authStatus == .authorizedWhenInUse
    }
}

/// The app's screen: the server's web map, full screen, at the site root. It draws everything
/// (joining, the map, recording states, You and Settings); the app adds `window.CorduroyApp`
/// (the same names Android implements, web/src/nativeApp.ts) and keeps the page told about the
/// rider's token and the recording state. Native screens only for what the page can't do: Setup
/// (permissions), "Runs and lifts", the share sheet.
///
/// A WKWebView can't answer a page synchronously, so the reads (`trackerState()`, `appInfo()`,
/// `deviceId()`) come from values this side keeps the page told; the actions are posted here.
@MainActor
final class MapApp: NSObject, ObservableObject {
    static let shared = MapApp()

    @Published var setup: SetupRequest?
    @Published var status: StatusPage.Target?
    @Published var signOutAsk: LeaveRules.Warning?
    @Published var share: ShareContent?
    @Published private(set) var note: String?

    private var services: AppServices { AppServices.shared }
    private var model: AppModel { services.model }
    private var tracker: TrackerController { services.tracker }

    private(set) lazy var webView: WKWebView = makeWebView()
    /// The page on screen is ours and has loaded.
    private var ready = false
    private var tokenSent = false
    private var toldToken: String?
    private var toldState: String?
    private var toldInfo: String?
    private var toldFlags: String?
    /// The server the map was loaded from (signing out may change what the model says).
    private var base: URL?
    /// Where a link (Scan to sign in) wants the map to open, before the map is up.
    private var pendingPath: String?
    private var startingSince: Int64 = 0
    private var refusal: TrackerUi.Refusal?
    private var signingOut = false
    private var bag = Set<AnyCancellable>()
    private var timer: Timer?
    private var noteTask: Task<Void, Never>?
    private var downloads: [WKDownload: URL] = [:]

    // MARK: - Starting up

    private func makeWebView() -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.allowsInlineMediaPlayback = true
        config.userContentController.add(WeakHandler(self), name: "hesh")
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = self
        view.uiDelegate = self
        view.isOpaque = false
        view.backgroundColor = UIColor(Hesh.page)
        view.scrollView.backgroundColor = UIColor(Hesh.page)
        // The page lays itself out around the notch and the home bar (viewport-fit=cover).
        view.scrollView.contentInsetAdjustmentBehavior = .never
        view.scrollView.bounces = false
        #if DEBUG
        if #available(iOS 16.4, *) { view.isInspectable = true }
        #endif
        return view
    }

    /// The map's first load, and keeping the page told from then on. Call once the screen is up.
    func start() {
        guard base == nil else { return }
        follow()
        load(pendingPath ?? "/")
        pendingPath = nil
        onAppear()
        #if DEBUG
        // `-CorduroyTestShowStatus YES`: open Runs and lifts as soon as there is a page (simulator tests).
        if UserDefaults.standard.bool(forKey: "CorduroyTestShowStatus") {
            Task {
                for _ in 0..<60 {
                    if let page = StatusPage.pick(resorts: model.config?.resorts ?? [], session: tracker.snapshot.sessionResort,
                                                  tracking: tracker.isTracking, near: tracker.lastKnownFix) {
                        status = page
                        return
                    }
                    try? await Task.sleep(nanoseconds: 500_000_000)
                }
            }
        }
        #endif
    }

    /// Every change the page cares about: tell it at once, and every 2 s for what the phone changes
    /// on its own (battery, permissions, the location switch).
    private func follow() {
        let s = services
        let changes: [AnyPublisher<Void, Never>] = [
            s.tracker.objectWillChange.map { _ in () }.eraseToAnyPublisher(),
            s.model.objectWillChange.map { _ in () }.eraseToAnyPublisher(),
            s.media.objectWillChange.map { _ in () }.eraseToAnyPublisher(),
            s.notifier.objectWillChange.map { _ in () }.eraseToAnyPublisher(),
            s.uploader.objectWillChange.map { _ in () }.eraseToAnyPublisher(),
        ]
        Publishers.MergeMany(changes)
            .debounce(for: .milliseconds(120), scheduler: RunLoop.main)
            .sink { [weak self] in self?.changed() }
            .store(in: &bag)
        s.tracker.$starting.removeDuplicates().sink { [weak self] on in
            guard let self else { return }
            if on { self.startingSince = nowMs(); self.refusal = nil }
        }.store(in: &bag)
        s.tracker.$problem.sink { [weak self] p in
            // After the tracker has published: read the rest of its state on the next turn.
            DispatchQueue.main.async { self?.took(p) }
        }.store(in: &bag)
        NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)
            .sink { [weak self] _ in self?.onAppear() }
            .store(in: &bag)
        NotificationCenter.default.publisher(for: UIApplication.willEnterForegroundNotification)
            .sink { _ in
                Task { await AppServices.shared.notifier.refreshStatus() }
                AppServices.shared.media.refreshAccess()
            }
            .store(in: &bag)
        timer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
            onMain {
                guard let self, UIApplication.shared.applicationState == .active else { return }
                self.tell()
            }
        }
    }

    /// Back on screen: the state again even when nothing in it changed (so the page reads
    /// `appInfo()` afresh), and "At <ski area>?" when the phone is at one with no resort yet.
    private func onAppear() {
        toldState = nil
        tell()
        lookForSkiArea()
        if model.identity != nil { Task { await model.loadMe() } }
    }

    private func changed() {
        if tracker.isActive { refusal = nil }
        tell()
    }

    /// A START that didn't go ahead: battery and lifts closed are cards on the map; anything else
    /// is a short note, or Setup when location is what's missing.
    private func took(_ p: TrackerController.StartProblem?) {
        guard let p else { return }
        switch p {
        case .refused(.batteryLow):
            refusal = .init(reason: .lowBattery, at: nowMs())
        case .refused(.dayOver):
            refusal = .init(reason: .dayOver, at: nowMs())
        case .refused(.alreadyTracking):
            tracker.clearProblem()
        case .refused(let r):
            show(Texts.refusal(r))
            tracker.clearProblem()
        case .locationOff where !tracker.locationServicesEnabled:
            show(Texts.startNeedsLocation(phoneWide: true).body)
            tracker.clearProblem()
        case .locationOff, .approximate:
            tracker.clearProblem()
            openSetup(SetupRequest(welcome: false))
        }
        tell()
    }

    // MARK: - Loading

    /// The server's address for the map, `identity`'s once joined.
    private var server: URL? { model.serverURL }

    /// The token the page should hold: the rider's, unless the server stopped taking it.
    private var pageToken: String? { model.needsRejoin ? nil : model.identity?.token }

    private func load(_ path: String) {
        guard let server else { return }
        base = server
        refreshScript()
        var text = server.absoluteString + path
        if let token = pageToken, !path.contains("#") {
            let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~")
            text += "#token=" + (token.addingPercentEncoding(withAllowedCharacters: allowed) ?? token)
        }
        guard let url = URL(string: text) else { return }
        ready = false
        webView.load(URLRequest(url: url))
    }

    /// Opens the map at `path` (a link from Scan to sign in), now or once it is up.
    func open(path: String) {
        guard base != nil else { pendingPath = path; return }
        load(path)
    }

    /// A page on the group's server (the map, never another site).
    private func isOurs(_ url: URL?) -> Bool {
        guard let url, let base, let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return false }
        return url.host?.lowercased() == base.host?.lowercased() && url.port == base.port
    }

    private func isOurs(_ origin: WKSecurityOrigin) -> Bool {
        guard let base else { return false }
        let port = origin.port == 0 ? nil : origin.port
        return origin.host.lowercased() == base.host?.lowercased() && port == base.port
    }

    // MARK: - Telling the page

    private var trackerJSON: String {
        let t = tracker
        let s = t.snapshot
        let area = model.trackHere.map { (id: $0.id, name: $0.name) }
        let input = TrackerUi.Input(
            state: s, now: nowMs(), calendar: .current,
            starting: t.starting, startingSince: startingSince, refusal: refusal, battery: t.battery,
            locationOn: t.locationServicesEnabled,
            locationAllowed: SetupChecks.canStart(t) && t.preciseLocation,
            setupNeeded: SetupChecks.needed(services), skiArea: area, autoTrack: t.autoStarts,
            alertsOff: !SetupChecks.notifications(services.notifier), limited: !SetupChecks.keepRunning(t),
            onlyOpen: t.authStatus == .authorizedWhenInUse)
        return TrackerUi.string(input)
    }

    private var infoJSON: String {
        let s = services
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?"
        let build = (Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String).flatMap(Int.init)
        let server = model.serverURL?.absoluteString ?? model.serverText
        return JSONText.object(Bridge.appInfo(
            versionName: version, versionCode: build,
            updateLine: Bridge.installLine(expires: s.installExpires, now: Date()),
            photosAllowed: SetupChecks.photos(s.media) && model.sharePhotos, cellUpload: model.cellUpload,
            autoTrack: tracker.autoTrack, server: server, unsentPoints: s.uploader.pendingPoints))
    }

    /// What the page's own reads answer besides the state and the info.
    private var flagsJSON: String {
        JSONText.object([
            "deviceId": model.joinDeviceId,
            "deviceName": DeviceInfo.model,
            "canBookmark": model.identity != nil && !model.needsRejoin && services.store != nil,
        ])
    }

    /// Tells the page what changed: the token first (it may decide what shows), then the values
    /// its reads answer, then the recording state.
    func tell() {
        guard ready, !signingOut else { return }
        let token = pageToken
        if !tokenSent || toldToken != token {
            toldToken = token
            tokenSent = true
            let js = token.map { "c.setToken && c.setToken(\(JSONText.quote($0)))" } ?? "c.clearToken && c.clearToken()"
            run("(function(){var c=window.Corduroy;if(c){\(js);}})()")
        }
        let state = trackerJSON, info = infoJSON, flags = flagsJSON
        guard state != toldState || info != toldInfo || flags != toldFlags else { return }
        toldState = state
        toldInfo = info
        toldFlags = flags
        // A new state also has the page read appInfo() again (Settings does on every state).
        run("""
            (function(){var h=window.__hesh;if(h){h.trackerState=\(JSONText.quote(state));h.appInfo=\(JSONText.quote(info));\
            var f=\(flags);for(var k in f)h[k]=f[k];}\
            var c=window.Corduroy;if(c&&c.onTrackerState)c.onTrackerState(\(JSONText.quote(state)));})()
            """)
    }

    private func run(_ js: String) {
        webView.evaluateJavaScript(js) { _, error in
            if let error { AppServices.shared.log.add("map", "page didn't take an update: \(error.localizedDescription)") }
        }
    }

    /// `window.CorduroyApp` for the next page load, with what its reads answer right now.
    private func refreshScript() {
        let c = webView.configuration.userContentController
        c.removeAllUserScripts()
        let initial = "{trackerState:\(JSONText.quote(trackerJSON)),appInfo:\(JSONText.quote(infoJSON)),f:\(flagsJSON)}"
        let source = MapApp.bridgeScript.replacingOccurrences(of: "__INITIAL__", with: initial)
        c.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }

    /// The page's side of the bridge: the reads answer from `window.__hesh`, the actions post to
    /// the app. Every argument goes as a string, as on Android.
    private static let bridgeScript = """
    (function(){
      if (window.CorduroyApp) return;
      var mh = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.hesh;
      if (!mh) return;
      var init = __INITIAL__;
      var h = window.__hesh = { trackerState: init.trackerState, appInfo: init.appInfo };
      for (var k in init.f) h[k] = init.f[k];
      function send(name, args) { try { mh.postMessage({ name: name, args: args || [] }); } catch (e) {} }
      function s(x) { return x == null ? '' : String(x); }
      function uuid() {
        if (window.crypto && crypto.randomUUID) { try { return crypto.randomUUID(); } catch (e) {} }
        var b = new Uint8Array(16); crypto.getRandomValues(b);
        b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
        var x = Array.prototype.map.call(b, function (n) { return (n + 256).toString(16).slice(1); }).join('');
        return x.slice(0, 8) + '-' + x.slice(8, 12) + '-' + x.slice(12, 16) + '-' + x.slice(16, 20) + '-' + x.slice(20);
      }
      function act(name) { return function () { send(name, Array.prototype.map.call(arguments, s)); }; }
      window.CorduroyApp = {
        trackerState: function () { return h.trackerState || ''; },
        appInfo: function () { return h.appInfo || ''; },
        deviceId: function () { return h.deviceId || ''; },
        deviceName: function () { return h.deviceName || ''; },
        start: act('start'), stop: act('stop'), startAnyway: act('startAnyway'),
        openLocationSettings: act('openLocationSettings'), openSetup: act('openSetup'), openStatus: act('openStatus'),
        joined: function (token, rider) { send('joined', [s(token), s(rider)]); h.canBookmark = true; },
        signOut: act('signOut'), setCellUpload: act('setCellUpload'), setAutoTrack: act('setAutoTrack'),
        addSkiArea: act('addSkiArea'), skipSkiArea: act('skipSkiArea'), allowPhotos: act('allowPhotos'),
        shareLog: act('shareLog'), share: act('share'), keepScreenOn: act('keepScreenOn'),
        bookmark: function () {
          if (!h.canBookmark) return '';
          var id = uuid(), t = Date.now();
          send('bookmark', [id, String(t)]);
          return JSON.stringify({ id: id, t: t });
        }
      };
    })();
    """

    // MARK: - What the page asks for

    fileprivate func received(_ message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, isOurs(message.frameInfo.securityOrigin),
              let body = message.body as? [String: Any], let name = body["name"] as? String else { return }
        let args = (body["args"] as? [Any])?.map { "\($0)" } ?? []
        func arg(_ i: Int) -> String? { i < args.count ? args[i] : nil }
        switch name {
        case "start": start(anyway: false)
        case "startAnyway": start(anyway: true)
        case "stop": stop()
        case "openLocationSettings": openLocationSettings()
        case "openSetup": openSetup(SetupRequest(welcome: false))
        case "openStatus": if let id = Bridge.id(arg(0)) { openStatus(id) }
        case "joined":
            if let token = Bridge.token(arg(0)), let rider = Bridge.id(arg(1)) { joined(token: token, riderId: rider) }
        case "signOut": signOut()
        case "setCellUpload": if let on = Bridge.flag(arg(0)), model.cellUpload != on { model.cellUpload = on }
        case "setAutoTrack": if let on = Bridge.flag(arg(0)), tracker.autoTrack != on { tracker.autoTrack = on }
        case "addSkiArea": if let id = Bridge.id(arg(0)) { addSkiArea(id) }
        case "skipSkiArea": if let id = Bridge.id(arg(0)), model.trackHere?.id == id { model.declineTrackHere() }
        case "allowPhotos": allowPhotos()
        case "shareLog": if let url = AppLog.file() { share = ShareContent(items: [url]) }
        case "share": if let text = Bridge.text(arg(0)) { share = ShareContent(items: [text]) }
        // While a replay, the highlights or the TV view plays: the screen stays on, like a video.
        case "keepScreenOn": if let on = Bridge.flag(arg(0)) { UIApplication.shared.isIdleTimerDisabled = on }
        case "bookmark":
            if let id = Bridge.uuid(arg(0)) { _ = Bookmarks.add(id: id, t: Int64(arg(1) ?? ""), from: "map") }
        default: break
        }
        tell()
    }

    /// Start skiing (or Start anyway): Setup first when Hesh may not use location yet.
    private func start(anyway: Bool) {
        guard SetupChecks.canStart(tracker) else {
            openSetup(SetupRequest(welcome: false, pendingStart: true, anyway: anyway))
            return
        }
        startNow(anyway: anyway)
    }

    func startNow(anyway: Bool) {
        refusal = nil
        if anyway { tracker.startAnywayTapped() } else { tracker.startTapped() }
    }

    private func stop() {
        if tracker.isActive {
            tracker.stopTapped()  // by hand: no auto start again today
        } else {
            refusal = nil  // a refused Start's card, put away
            tracker.clearProblem()
        }
    }

    private func openLocationSettings() {
        // Location is on for the phone; Hesh may not use it: Setup says what to change.
        if tracker.locationServicesEnabled && !(SetupChecks.canStart(tracker) && tracker.preciseLocation) {
            openSetup(SetupRequest(welcome: false))
        } else {
            tracker.openSettings()
        }
    }

    func openSetup(_ r: SetupRequest) {
        status = nil
        // A Start waiting on Setup stays waiting when Setup is asked for again.
        if let s = setup, s.pendingStart, !r.pendingStart { return }
        setup = r
    }

    private func openStatus(_ resortId: String) {
        let resorts = model.config?.resorts ?? []
        guard let r = resorts.first(where: { $0.resort.id == resortId })?.resort, let url = StatusPage.url(r.statusUrl) else {
            show("There's no run and lift page for this resort yet.")
            return
        }
        status = StatusPage.Target(resort: r, url: url)
    }

    private func joined(token: String, riderId: String) {
        Task {
            await model.joined(token: token, riderId: riderId)
            services.uploader.flush(reason: "joined", force: true)
            tell()
            if SetupChecks.missing(services) > 0 { openSetup(SetupRequest(welcome: true)) }
        }
    }

    private func addSkiArea(_ id: String) {
        guard model.trackHere?.id == id else { return }
        Task {
            if await model.acceptTrackHere() {
                start(anyway: false)
            } else if model.trackHereFailed {
                show(Texts.skiAreaFailed)
            }
        }
    }

    private func allowPhotos() {
        model.sharePhotos = true
        switch services.media.access {
        case .notDetermined: Task { await services.media.requestAccess(); tell() }
        case .authorized: break
        default: tracker.openSettings()  // only Settings can turn it back on (or give full access)
        }
    }

    /// Outside every resort and not tracking: ask the server whether this is a ski area with no resort yet.
    private func lookForSkiArea() {
        guard model.identity != nil, !tracker.isActive, !tracker.starting, let fix = tracker.lastKnownFix,
              Double(nowMs() - fix.t) < 30 * 60 * 1000 else { return }
        let resorts = model.config?.resorts ?? []
        if resorts.contains(where: { (Boundary(geoJSON: $0.boundary, bufferM: $0.resort.bufferM)?.contains(fix)) ?? false }) { return }
        Task { await model.checkTrackHere(at: fix) }
    }

    // MARK: - Signing out

    /// "Join as someone else" or leaving: asks about anything recording or unsent first.
    private func signOut() {
        guard !signingOut, signOutAsk == nil else { return }
        let s = services
        let state = tracker.snapshot.state
        let photos = s.media.waitingPreviews + s.media.waitingOriginals
        let warning = LeaveRules.signOutWarning(running: tracker.isActive || tracker.starting,
                                                points: s.store?.pendingPointCount() ?? 0, photos: photos,
                                                waiting: state == .waiting)
        if let warning { signOutAsk = warning } else { signOutNow() }
    }

    func signOutNow() {
        guard !signingOut else { return }
        signingOut = true
        let s = services
        Task {
            if tracker.isActive {
                tracker.stopTapped()
                // The stop goes up while the rider is still signed in, if it can.
                for _ in 0..<30 where (s.store?.eventCount() ?? 0) > 0 && s.network.isOnline {
                    try? await Task.sleep(nanoseconds: 100_000_000)
                }
            }
            do { try s.store?.deleteAll() } catch { s.log.add("join", "could not delete what was left: \(error)") }
            if let files = try? FileManager.default.contentsOfDirectory(at: s.paths.batches, includingPropertiesForKeys: nil) {
                for f in files { try? FileManager.default.removeItem(at: f) }
            }
            s.uploader.refreshCounts()
            s.media.refreshCounts()
            model.forgetThisPhone()
            tracker.signedOut()
            refusal = nil
            signingOut = false
            tokenSent = false
            tell()  // clearToken
            load("/")
        }
    }

    // MARK: - Small things

    /// A short line over the map for a few seconds (Android's toast).
    func show(_ text: String) {
        noteTask?.cancel()
        note = text
        noteTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 4_000_000_000)
            guard !Task.isCancelled else { return }
            self?.note = nil
        }
    }
}

// MARK: - Web view delegates

extension MapApp: WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        let url = navigationAction.request.url
        let scheme = url?.scheme?.lowercased() ?? ""
        if navigationAction.shouldPerformDownload { decisionHandler(.download); return }
        if ["about", "blob", "data"].contains(scheme) || isOurs(url) {
            if navigationAction.targetFrame?.isMainFrame == true { refreshScript() }
            decisionHandler(.allow)
            return
        }
        // Another site, a phone number, a map link: the phone opens it.
        if let url { UIApplication.shared.open(url) }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse,
                 decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void) {
        let attachment = ((navigationResponse.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition") ?? "")
            .lowercased().hasPrefix("attachment")
        decisionHandler(attachment || !navigationResponse.canShowMIMEType ? .download : .allow)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        ready = false
        UIApplication.shared.isIdleTimerDisabled = false  // a new page asks again if it plays
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard isOurs(webView.url) else { return }
        // Every load: the token (or none), then the recording state.
        ready = true
        tokenSent = false
        toldState = nil
        toldInfo = nil
        toldFlags = nil
        tell()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let e = error as NSError
        guard e.code != NSURLErrorCancelled, e.domain != "WebKitErrorDomain" || e.code != 102 else { return }
        services.log.add("map", "the map didn't load: \(error.localizedDescription)")
        // No signal on the way up: try again in a moment, the page keeps what it had.
        Task { [weak self] in
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            guard let self, !self.ready else { return }
            self.load("/")
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        ready = false
        load("/")
    }

    /// Links that open a new window: ours in the map, others in the phone's browser.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url {
            if isOurs(url) { webView.load(navigationAction.request) } else { UIApplication.shared.open(url) }
        }
        return nil
    }

    // Save buttons (photos, videos, a day's zip): downloaded, then the share sheet to keep them.
    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                  completionHandler: @escaping @MainActor (URL?) -> Void) {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("saved", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let name = suggestedFilename.isEmpty ? "Hesh" : suggestedFilename
        let url = dir.appendingPathComponent(name)
        try? FileManager.default.removeItem(at: url)
        downloads[download] = url
        show("Saving…")
        completionHandler(url)
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let url = downloads.removeValue(forKey: download) else { return }
        note = nil
        share = ShareContent(items: [url])
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloads.removeValue(forKey: download)
        services.log.add("map", "save failed: \(error.localizedDescription)")
        show("Couldn't save that one. Check your signal and try again.")
    }
}

/// The message handler holds the app weakly (WKUserContentController keeps its handlers).
private final class WeakHandler: NSObject, WKScriptMessageHandler {
    weak var target: MapApp?
    init(_ target: MapApp) { self.target = target }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        onMain { self.target?.received(message) }
    }
}

/// What goes to the share sheet: text, a saved photo, the log.
struct ShareContent: Identifiable {
    let items: [Any]
    let id = UUID()
}

/// Share log: the rolling log with a short summary of the phone and settings on top.
@MainActor
enum AppLog {
    /// A short summary of the phone and settings.
    static func header() -> String {
        let services = AppServices.shared
        let tracker = services.tracker
        let model = services.model
        let s = tracker.snapshot
        let iso = ISO8601DateFormatter()
        var header = "Hesh log\n"
        header += "\(DeviceInfo.summary)\n"
        header += "Exported \(iso.string(from: Date())) (phone zone \(TimeZone.current.identifier))\n"
        header += "Install works until \(services.installExpires.map { iso.string(from: $0) } ?? "no end date (no provisioning profile)")\n"
        header += "State \(s.state.rawValue)\(s.stopReason.map { " (\($0.rawValue))" } ?? ""), GPS \(tracker.gpsMode.rawValue), "
        header += "low power \(s.lowPower), location \(Texts.authName(tracker.authStatus)), precise \(tracker.preciseLocation), "
        header += "motion \(Texts.motionName(tracker.motionStatus)), refresh \(Texts.refreshName(tracker.backgroundRefresh)), "
        header += "Low Power Mode \(tracker.lowPowerMode), battery \(tracker.battery?.level.map { "\($0)%" } ?? "?"), "
        header += "auto start \(tracker.autoTrack) (armed \(tracker.autoStarts))\n"
        header += "Server \(model.identity?.server ?? model.serverText), resorts \(model.config?.resorts.map(\.resort.name).joined(separator: " / ") ?? "none"), "
        header += "session \(s.sessionResort?.resort.name ?? "none"), "
        header += "config fetched \(model.configFetchedAt.map { iso.string(from: $0) } ?? "never"), "
        header += "clock offset \(model.clockOffsetS.map { "\(Int($0)) s" } ?? "?"), "
        header += "sharing photos \(model.sharePhotos ? "on" : "off") (\(MediaService.accessName(services.media.access))), "
        header += "cell uploads \(model.cellUpload)\n"
        header += "Points waiting \(services.uploader.pendingPoints), events waiting \(services.store?.eventCount() ?? 0), "
        header += "last problem \(services.uploader.lastProblem ?? "none")\n"
        if let t = model.config?.tunables, let data = try? JSONEncoder().encode(t) {
            header += "Tunables \(String(decoding: data, as: UTF8.self))\n"
        }
        header += "----\n"
        return header
    }

    static func file() -> URL? {
        let services = AppServices.shared
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("hesh-log.txt")
        do {
            try Data((header() + services.log.fullText()).utf8).write(to: url, options: .atomic)
            return url
        } catch {
            return nil
        }
    }
}
