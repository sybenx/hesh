import CoreLocation
import CoreMotion
import UIKit

/// Runs the tracker on the phone: feeds TrackerMachine from CoreLocation, CoreMotion, the barometer,
/// the battery and a timer, and puts the hardware where the machine says.
///
/// Staying alive in a pocket all day:
/// - Riding: best-accuracy location, background updates on, automatic pausing off, blue indicator on.
/// - Paused: location stays on at about 100 m accuracy (Wi-Fi and cell, GPS only now and then), which
///   keeps iOS from suspending the app; the motion chip, a timer and short best-accuracy checks decide
///   when to ride. (Not 3 km accuracy: since iOS 16.4 an app at that accuracy with significant-change
///   monitoring on may be suspended.)
/// - Waiting (on the way to the mountain): the same 100 m keep-alive as Paused, so the app stays
///   alive for a best-accuracy check every `waiting_check_s`. Between checks the coarse fixes work
///   like a geofence (one near a resort brings the check forward, a good one inside is an arrival),
///   and with Always, iOS geofences around the nearest resorts relaunch the app if it was ended.
///   Region monitoring or significant-change alone would let iOS suspend the app between events,
///   so the checks (and the pings the map counts on) would stop.
/// - If iOS still ends the app, significant-change monitoring and a region around the pause spot
///   relaunch it (needs Always), it restores its state and carries on. A notification scheduled ten
///   minutes ahead and pushed back every minute fires if the app ever goes quiet.
@MainActor
final class TrackerController: NSObject, ObservableObject {
    /// Why the last START didn't turn the tracker on, for the screen.
    enum StartProblem: Equatable {
        case refused(StartRefusal)
        /// Location is off for Hesh (or for the whole phone).
        case locationOff
        /// Only approximate location: Hesh can't tell runs or resorts apart.
        case approximate
    }

    @Published private(set) var snapshot: MachineState
    @Published private(set) var starting = false
    @Published private(set) var startMessage: String?
    @Published private(set) var problem: StartProblem?
    @Published private(set) var authStatus: CLAuthorizationStatus = .notDetermined
    @Published private(set) var preciseLocation = true
    @Published private(set) var motionStatus: CMAuthorizationStatus = CMMotionActivityManager.authorizationStatus()
    @Published private(set) var battery: BatteryReading?
    @Published private(set) var lowPowerMode = ProcessInfo.processInfo.isLowPowerModeEnabled
    @Published private(set) var backgroundRefresh: UIBackgroundRefreshStatus = .available
    @Published private(set) var gpsMode: GPSMode = .off
    @Published private(set) var lastFixAt: Date?
    @Published private(set) var lastFixAccuracy: Double?

    /// Riding or Paused: recording a session at a resort.
    var isTracking: Bool { machine.isTracking }
    /// Waiting, Riding or Paused: on until STOP or Cancel.
    var isActive: Bool { machine.isActive }
    /// Location Services are on for the whole phone.
    var locationServicesEnabled: Bool { locationServicesOn }
    var config: TrackerConfig? { machine.config }
    var clock: ResortClock? { machine.clock }
    /// Where the phone last knew it was, however old (nil without location access). Asks for no fix.
    var lastKnownFix: Fix? { manager.location.flatMap(makeFix) }

    private var machine: TrackerMachine
    private let manager = CLLocationManager()
    private let activity = CMMotionActivityManager()
    private let jumps = JumpWatcher()
    /// Raw motion while Riding (0.9.16), on the jump watcher's motion manager.
    private(set) lazy var motionRecorder = MotionRecorder(dir: paths.dir.appendingPathComponent("motion", isDirectory: true),
                                                          manager: jumps.motion, log: log)

    private var lastSpeed: Double?
    private var lastSpeedAt: Int64?

    /// Tracking began (true) or ended (false), with the moment it did. Photos follow it.
    var onTrackingChanged: ((_ tracking: Bool, _ at: Int64) -> Void)?
    /// Once a minute or so while tracking.
    var onTick: (() -> Void)?
    private let altimeter = CMAltimeter()
    private let paths: AppPaths
    private let log: DebugLog
    private let store: TrackStore?
    private let model: AppModel
    private let uploader: Uploader
    private let notifier: Notifier
    private let network: NetworkMonitor
    private let defaults = UserDefaults.standard

    // Hardware state
    private var updating = false
    private var backgroundUpdates = false
    private var currentAccuracy: CLLocationAccuracy = -1
    private var slcOn = false
    private var savedLodging = LodgingBook()
    /// Away pings after leaving a resort (contract 0.9.4): a 100 m location stream, no GPS.
    private var away: AwayState? {
        didSet {
            guard away != oldValue else { return }
            if let a = away, let data = try? JSONEncoder().encode(a) {
                defaults.set(data, forKey: "awayState")
            } else {
                defaults.removeObject(forKey: "awayState")
            }
        }
    }
    private var regionCenter: CLLocationCoordinate2D?
    private var motionOn = false
    private var lastMotionMoving: Bool?
    private var baroOn = false
    private var lastPressure: (hPa: Double, at: Date)?
    private var bgActivity: AnyObject?
    private var serviceSession: AnyObject?
    private var serviceSessionAlways = false
    private var diagTask: Task<Void, Never>?
    private var lastDiagnostic = ""
    private var locationServicesOn = true
    private var backgroundRestricted = false

    // Timers and bookkeeping
    private var wakeTimer: Timer?
    /// Around town (0.9.24): checks for a due heartbeat while the location stream is quiet.
    private var aroundTimer: Timer?
    private var lastTickAt: Int64?
    private var lastWatchdogArm = Date.distantPast
    private var lastPersist = Date.distantPast
    private var recordedSinceCount = 0
    private var handOffAfterProcess = false
    private var lastTransitionFrom: TrackerState?
    private var observers: [NSObjectProtocol] = []

    // START flow
    private var collectingStartFix = false
    private var startBest: Fix?
    private var startGoodAccuracy = 50.0
    private let startFixWait = OneShot<Fix?>()
    private let authWait = OneShot<Void>()
    private let resignWait = OneShot<Bool>()
    private let activeWait = OneShot<Void>()

    /// Region drawn around the pause spot: leaving it wakes the app if iOS had ended it.
    private let pauseRegionRadiusM: CLLocationDistance = 150
    private let regionID = "pause-spot"
    /// Auto start held by the hours rule (0.9.1): where the phone was. Leaving it within the hours
    /// starts the tracker. Only while off, so with the pause spot and 19 resorts it stays within 20.
    private let autoSpotID = "auto-spot"
    /// Regions drawn around resorts while Waiting: entering one checks right away (and relaunches
    /// the app if iOS had ended it). iOS watches at most 20 regions per app.
    private let resortRegionPrefix = "resort:"
    private let maxResortRegions = 19
    private var resortRegionIDs: Set<String> = []
    private var resortRegionsFor: Int?
    /// The app was just launched or opened: the next resort regions also ask iOS whether the phone
    /// is already inside one (auto start, 0.8.6). Not after a stop, or leaving by the boundary rule
    /// would start a new wait at once.
    private var askRegionState = false
    /// An auto start is on its way (entry and state answers can both arrive for one crossing).
    private var autoStarting = false
    private var configGeneration = 0
    /// A START fix older than this is not trusted.
    private let startFixMaxAgeMs: Int64 = 15_000

    init(paths: AppPaths, log: DebugLog, store: TrackStore?, model: AppModel, uploader: Uploader,
         notifier: Notifier, network: NetworkMonitor) {
        self.paths = paths
        self.log = log
        self.store = store
        self.model = model
        self.uploader = uploader
        self.notifier = notifier
        self.network = network
        let saved = JSONFile.load(MachineState.self, from: paths.state) ?? MachineState()
        machine = TrackerMachine(state: saved, config: model.config)
        machine.lodgingBook = UserDefaults.standard.data(forKey: "lodging")
            .flatMap { try? JSONDecoder().decode(LodgingBook.self, from: $0) } ?? LodgingBook()
        savedLodging = machine.lodgingBook
        away = UserDefaults.standard.data(forKey: "awayState").flatMap { try? JSONDecoder().decode(AwayState.self, from: $0) }
        snapshot = saved
        super.init()
        manager.delegate = self
        manager.activityType = .fitness
        manager.pausesLocationUpdatesAutomatically = false
        manager.showsBackgroundLocationIndicator = true
        manager.distanceFilter = kCLDistanceFilterNone
        authStatus = manager.authorizationStatus
        preciseLocation = manager.accuracyAuthorization == .fullAccuracy
        UIDevice.current.isBatteryMonitoringEnabled = true
        backgroundRefresh = UIApplication.shared.backgroundRefreshStatus
        observeSystem()
        jumps.onJump = { [weak self] j in onMain { self?.jumped(j) } }
        let recorder = motionRecorder
        jumps.onSample = { [weak recorder] d in recorder?.accel(d) }
    }

    // MARK: - Launch and lifecycle

    /// Every launch, including a background relaunch by iOS for a location event.
    func launched(byLocationEvent: Bool) {
        // Regions left by the last run: remember them so they are replaced or removed.
        if let r = manager.monitoredRegions.first(where: { $0.identifier == regionID }) as? CLCircularRegion {
            regionCenter = r.center
        }
        resortRegionIDs = Set(manager.monitoredRegions.map(\.identifier).filter { $0.hasPrefix(resortRegionPrefix) })
        if machine.isActive {
            beginSessions()  // first thing: on a background launch iOS ends a session not re-taken at once
            log.add("tracker", "picking up the \(machine.state.rawValue) session after launch"
                    + (byLocationEvent ? " (iOS relaunched Hesh for a location event)" : ""))
            machine.restore(now: nowMs())
            // Running again, so "app closed" no longer holds; the map hears it on the next ping.
            if machine.s.fault == .appClosed { machine.setFault(currentFault(), now: nowMs()) }
            process("restore")
            if machine.isActive {
                notifier.resumedAfterRestart(waiting: machine.state == .waiting)
                if manager.accuracyAuthorization == .reducedAccuracy { notifier.permissionProblem(.approximate) }
            }
        }
        if !machine.isActive {
            // Not on (or the restore just stopped it, say for day over): nothing may stay
            // registered from the last run, or iOS keeps waking the app for nothing. The resort
            // regions stay while auto start is armed (0.8.6): they are how it starts.
            manager.stopMonitoringSignificantLocationChanges()
            for r in manager.monitoredRegions
            where !(autoArmed && (r.identifier.hasPrefix(resortRegionPrefix) || r.identifier == autoSpotID)) {
                manager.stopMonitoring(for: r)
            }
            regionCenter = nil
            if !autoArmed { resortRegionIDs = [] }
            resortRegionsFor = nil  // worked out again for this run
            askRegionState = true
            slcOn = false
            endSessions()
            notifier.disarmWatchdog()
            applyHardware()  // resort regions for auto start
        }
        ensureAround(byLocationEvent ? "relaunched by iOS" : "launch")
        refreshBattery()
        refreshLocationServices()
        Task { await model.refreshConfig(reason: "launch") }
        logEnvironment()
        publish()
    }

    func appWillTerminate() {
        persist(force: true)
        if machine.isActive {
            log.add("app", "closed while \(machine.state.rawValue) (swiped away, or ended by iOS)")
            notifier.appClosedWhileTracking(waiting: machine.state == .waiting)
            // Tell the map right away (contract fault app_closed); the event also stays queued.
            machine.setFault(.appClosed, now: nowMs())
            var ping: LivePing?
            var events: [EventIn] = []
            for o in machine.drain() {
                switch o {
                case .ping(let p): ping = withPressure(p)
                case .event(let e): events.append(e); uploader.store(event: e)
                case .log(let m): log.add("tracker", m)
                default: break
                }
            }
            uploader.sendBeforeExit(ping: ping, events: events, timeout: 2)
            persist(force: true)
        } else {
            log.add("app", "closed")
        }
        log.flush()
    }

    private func observeSystem() {
        let nc = NotificationCenter.default
        func on(_ name: Notification.Name, _ f: @escaping @MainActor () -> Void) {
            observers.append(nc.addObserver(forName: name, object: nil, queue: .main) { _ in onMain(f) })
        }
        on(UIDevice.batteryLevelDidChangeNotification) { [weak self] in self?.refreshBattery() }
        on(UIDevice.batteryStateDidChangeNotification) { [weak self] in self?.refreshBattery() }
        on(Notification.Name.NSProcessInfoPowerStateDidChange) { [weak self] in
            guard let self else { return }
            self.lowPowerMode = ProcessInfo.processInfo.isLowPowerModeEnabled
            self.log.add("battery", "Low Power Mode \(self.lowPowerMode ? "on" : "off")")
        }
        on(UIApplication.backgroundRefreshStatusDidChangeNotification) { [weak self] in
            guard let self else { return }
            self.backgroundRefresh = UIApplication.shared.backgroundRefreshStatus
            self.log.add("app", "Background App Refresh \(Texts.refreshName(self.backgroundRefresh))")
        }
        on(UIApplication.didEnterBackgroundNotification) { [weak self] in self?.enteredBackground() }
        on(UIApplication.willEnterForegroundNotification) { [weak self] in self?.enteringForeground() }
        on(UIApplication.willResignActiveNotification) { [weak self] in self?.resignWait.resumeAll(true) }
        on(UIApplication.didBecomeActiveNotification) { [weak self] in self?.activeWait.resumeAll(()) }
    }

    private func enteredBackground() {
        persist(force: true)
        if !machine.isActive { uploader.handOffToBackground(reason: "app closed to the background") }
    }

    private func enteringForeground() {
        refreshBattery()
        backgroundRefresh = UIApplication.shared.backgroundRefreshStatus
        lowPowerMode = ProcessInfo.processInfo.isLowPowerModeEnabled
        motionStatus = CMMotionActivityManager.authorizationStatus()
        Task { await notifier.refreshStatus() }
        Task { await model.refreshConfig(reason: "back on screen") }
        if !machine.isActive {
            askRegionState = true
            resortRegionsFor = nil
            applyHardware()
        }
        ensureAround("back on screen")
        uploader.flush(reason: "back on screen", force: true)
        refreshLocationServices()
        if machine.isActive { notifier.clearClosedNotices() }
    }

    func configUpdated(_ c: TrackerConfig) {
        configGeneration += 1
        machine.setConfig(c, now: nowMs())
        process("config")
    }

    func resendStatePingIfOwed() {
        uploader.resend(machine.currentPing(now: nowMs()).map { withPressure(AwayRules.decorate($0, away)) })
    }

    // MARK: - START / STOP

    func startTapped() {
        guard !starting, !machine.isActive else { return }
        Task { await runStart() }
    }

    /// Start anyway (0.8.1), from the battery stop card: no battery stop for the rest of the day.
    func startAnywayTapped() {
        guard !starting, !machine.isActive else { return }
        machine.allowLowBattery(now: nowMs())
        process("Start anyway")
        persist(force: true)
        Task { await runStart() }
    }

    // MARK: - Auto start (0.8.6)

    /// "Track automatically" (You): on by default.
    var autoTrack: Bool {
        get { defaults.object(forKey: "autoTrack") as? Bool ?? true }
        set {
            defaults.set(newValue, forKey: "autoTrack")
            log.add("tracker", "track automatically \(newValue ? "on" : "off")")
            objectWillChange.send()
            resortRegionsFor = nil
            applyHardware()
            ensureAround("track automatically \(newValue ? "on" : "off")")
        }
    }

    /// The phone's local date on which the rider stopped by hand: no auto start again that day.
    /// Recording will start by itself on reaching a mountain: auto start is on, allowed, and not
    /// quieted by a STOP today. The home screen drops Start skiing while it is.
    var autoStarts: Bool { autoArmed && !autoQuietToday }

    private var autoQuietToday: Bool { defaults.string(forKey: "autoQuietDate") == Self.localDate() }

    /// Waiting only because a resort region started it: leaving that region ends the wait.
    private var autoWaiting: Bool {
        get { defaults.bool(forKey: "autoWaiting") }
        set { defaults.set(newValue, forKey: "autoWaiting") }
    }

    /// Joined, turned on, and allowed to be woken by a region (Always).
    private var autoArmed: Bool {
        autoTrack && model.identity != nil && manager.authorizationStatus == .authorizedAlways
            && CLLocationManager.isMonitoringAvailable(for: CLCircularRegion.self)
    }

    private static func localDate() -> String {
        let f = DateFormatter()
        f.calendar = Calendar(identifier: .gregorian)
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd"
        return f.string(from: Date())
    }

    /// A resort region was entered (or found inside) while the tracker is off: START by itself.
    private func autoStart(_ resortName: String) {
        guard autoArmed, !machine.isActive, !starting, !autoStarting else { return }
        if autoQuietToday {
            log.add("tracker", "near \(resortName), but stopped by hand today: no auto start")
            return
        }
        // Hours (0.9.1): not at night or after the lifts close. Mark the spot; moving off it later starts.
        if let loc = manager.location, let cfg = machine.config,
           let r = AutoStartRules.near(cfg, lat: loc.coordinate.latitude, lon: loc.coordinate.longitude),
           !AutoStartRules.inHours(r.resort, now: nowMs(), tunables: cfg.tunables) {
            log.add("tracker", "near \(r.resort.name) outside the hours: starting once you head out")
            markAutoSpot(loc)
            return
        }
        dropAutoSpot()
        log.add("tracker", "auto start: near \(resortName)")
        autoStarting = true
        beginSessions()  // a background wake: keep running while finding the phone
        let task = UIApplication.shared.beginBackgroundTask(withName: "auto start")
        Task {
            await runStart(auto: true)
            autoStarting = false
            if task != .invalid { UIApplication.shared.endBackgroundTask(task) }
        }
    }

    /// STOP while recording, Cancel while waiting.
    func stopTapped() {
        if !machine.isActive, let t = machine.tunables, away != nil {
            sendAway(AwayRules.stop(&away, context: awayContext, tunables: t, now: nowMs()))
            applyHardware()
        }
        guard machine.isActive else { return }
        // Stopped by hand: no auto start again today (0.8.6).
        defaults.set(Self.localDate(), forKey: "autoQuietDate")
        autoWaiting = false
        machine.stop(now: nowMs())
        process("STOP")
    }

    func clearProblem() { problem = nil }

    private func runStart(auto: Bool = false) async {
        if !auto { autoWaiting = false }
        starting = true
        problem = nil
        startMessage = "Getting ready…"
        defer {
            starting = false
            startMessage = nil
            collectingStartFix = false
            applyHardware()
            publish()
        }
        log.add("tracker", auto ? "auto start" : "START tapped")
        if model.config == nil {
            await model.refreshConfig(reason: "START")
        } else {
            // Weak signal at the base: give the refresh a few seconds, then go with the saved copy.
            let refreshed = OneShot<Void>()
            Task {
                await model.refreshConfig(reason: "START")
                refreshed.resumeAll(())
            }
            await refreshed.wait(timeout: 4) { () }
        }
        if let c = model.config { machine.setConfig(c, now: nowMs()) }
        refreshBattery()
        if let r = machine.precheck(now: nowMs()) {
            if auto {
                // Refused auto starts say nothing: the rider can still press Start.
                log.add("tracker", "auto start refused: \(r)")
                if !machine.isActive { endSessions() }
                return
            }
            return refuse(r)
        }
        startMessage = nil
        // Only location blocks START. Always, Motion and Notifications are asked once tracking runs.
        if manager.authorizationStatus == .notDetermined {
            manager.requestWhenInUseAuthorization()
            await authWait.wait(timeout: 180) { () }
        }
        switch manager.authorizationStatus {
        case .authorizedAlways, .authorizedWhenInUse:
            break
        default:
            problem = .locationOff
            log.add("tracker", "START refused: location permission \(Texts.authName(manager.authorizationStatus))")
            return
        }
        if manager.accuracyAuthorization == .reducedAccuracy {
            await requestFullAccuracy()
            if manager.accuracyAuthorization == .reducedAccuracy {
                problem = .approximate
                log.add("tracker", "START refused: approximate location only")
                return
            }
        }
        startMessage = "Finding you…"
        startBest = nil
        startGoodAccuracy = machine.tunables?.outsideMinAccuracyM ?? 50
        collectingStartFix = true
        applyHardware()
        let timeout = TimeInterval(machine.tunables?.startFixTimeout ?? TunableDefaults.startFixTimeoutS)
        let fix = await startFixWait.wait(timeout: timeout) { [weak self] in self?.startBest }
        collectingStartFix = false
        if let r = machine.start(fix: fix, now: nowMs(), auto: auto) {
            if auto {
                log.add("tracker", "auto start refused: \(r)")
                if !machine.isActive { endSessions() }
                return
            }
            return refuse(r)
        }
        if auto { autoWaiting = machine.state == .waiting }
        log.add("tracker", "START: \(machine.state.rawValue) (fix \(fix.map { "±\(Int($0.acc ?? -1)) m" } ?? "none in time"))")
        process("START")
        #if DEBUG
        if defaults.bool(forKey: "CorduroyTestQuiet") { return }  // screenshots in a headless simulator
        #endif
        if auto { return }  // no prompts from a background wake
        Task { await askRemainingPermissions() }
    }

    private func refuse(_ r: StartRefusal) {
        problem = .refused(r)
        log.add("tracker", "START refused: \(r)")
    }

    // MARK: - Permissions

    /// The setup screen: When In Use first, then Always, then Motion, then Notifications, one at a time.
    func ensurePermissions() async {
        if manager.authorizationStatus == .notDetermined {
            manager.requestWhenInUseAuthorization()
            await authWait.wait(timeout: 180) { () }
        }
        await askRemainingPermissions()
    }

    /// Setup's Location row: While Using first, then Always right away (iOS asks for Always once).
    func askLocation() async {
        if manager.authorizationStatus == .notDetermined {
            manager.requestWhenInUseAuthorization()
            await authWait.wait(timeout: 180) { () }
        }
        if manager.authorizationStatus == .authorizedWhenInUse, !defaults.bool(forKey: "askedAlways") {
            defaults.set(true, forKey: "askedAlways")
            manager.requestAlwaysAuthorization()
            await waitForPrompt()
        }
        authorizationChanged()
    }

    /// iOS shows the Always question only once; after that the answer is changed in Settings.
    var canAskAlways: Bool { !defaults.bool(forKey: "askedAlways") }

    /// Motion has nothing to ask on a phone without the motion chip (the simulator).
    var motionAvailable: Bool { CMMotionActivityManager.isActivityAvailable() }

    /// Setup's Motion row.
    func askMotion() async {
        if CMMotionActivityManager.isActivityAvailable(), CMMotionActivityManager.authorizationStatus() == .notDetermined {
            await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
                activity.queryActivityStarting(from: Date(timeIntervalSinceNow: -600), to: Date(), to: .main) { _, _ in
                    c.resume()
                }
            }
            log.add("permission", "motion \(Texts.motionName(CMMotionActivityManager.authorizationStatus()))")
        }
        motionStatus = CMMotionActivityManager.authorizationStatus()
        applyHardware()
    }

    /// Always (once, after When In Use), Motion, Notifications. Each waits for the one before.
    private func askRemainingPermissions() async {
        if manager.authorizationStatus == .authorizedWhenInUse, !defaults.bool(forKey: "askedAlways") {
            defaults.set(true, forKey: "askedAlways")
            manager.requestAlwaysAuthorization()
            await waitForPrompt()
        }
        if CMMotionActivityManager.isActivityAvailable(), CMMotionActivityManager.authorizationStatus() == .notDetermined {
            await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
                activity.queryActivityStarting(from: Date(timeIntervalSinceNow: -600), to: Date(), to: .main) { _, _ in
                    c.resume()
                }
            }
            log.add("permission", "motion \(Texts.motionName(CMMotionActivityManager.authorizationStatus()))")
        }
        motionStatus = CMMotionActivityManager.authorizationStatus()
        await notifier.requestIfUndetermined()
        applyHardware()  // motion and barometer start now that they are allowed
    }

    /// If iOS shows a prompt the app stops being active; wait until it is answered.
    private func waitForPrompt() async {
        let shown = await resignWait.wait(timeout: 1.5) { false }
        if shown { await activeWait.wait(timeout: 120) { () } }
    }

    private func requestFullAccuracy() async {
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            manager.requestTemporaryFullAccuracyAuthorization(withPurposeKey: "Tracking") { _ in c.resume() }
        }
        preciseLocation = manager.accuracyAuthorization == .fullAccuracy
    }

    func openSettings() {
        if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
    }

    // MARK: - The loop

    private func process(_ reason: String) {
        var waitAgain = false
        let outputs = machine.drain()
        var transitioned = false
        for o in outputs {
            switch o {
            case .record(let f):
                record(f)
            case .ping(let p):
                uploader.sendPing(withPressure(AwayRules.decorate(p, away)))
            case .leadPing(let p):
                uploader.sendLeadPing(p)
            case .event(let e):
                uploader.queue(event: e)
            case .backAtLodging:
                markHereIfNear("back at the lodging")
            case .notifyStop(let r, let at):
                let waited = lastTransitionFrom == .waiting
                if r == .dayOver { markHereIfNear() }
                // Left the resort with auto start on: wait for the way back up (below).
                if r == .boundary && autoArmed && !autoQuietToday,
                   let end = machine.waitingEnd(dayOf: nowMs()), end > nowMs() { waitAgain = true }
                notifier.trackingEnded(Texts.stopNotice(r, at: at, waited: waited, battery: machine.s.note?.battery,
                                                        resort: machine.s.sessionResort?.resort, clock: machine.clock,
                                                        waitsAgain: waitAgain))
            case .transition(let from, let to, let note):
                transitioned = true
                lastTransitionFrom = from
                log.add("state", "\(from.rawValue) -> \(to.rawValue): \(Texts.noteLog(note))")
                transitionHappened(from: from, to: to)
            case .lowPowerChanged(let on):
                log.add("battery", on ? "saving battery: one fix every \(machine.effectiveIntervalMs / 1000) s; jump detection stays on"
                                      : "back to full rate")
            case .log(let s):
                log.add("tracker", s)
            case .leftResort(let r):
                if aroundAllowed {
                    ensureAround("left the resort")
                } else if let t = machine.tunables {
                    away = AwayRules.begin(resort: r, tunables: t, now: nowMs())
                    if away != nil { log.add("away", "left the resort: a rough location now and then") }
                }
            }
        }
        awayStep(nil)
        // Around town (0.9.24): starts again once the tracker stops riding.
        if !machine.isTracking, away?.isAround != true, aroundAllowed { ensureAround("not riding") }
        saveLodging()
        applyHardware()
        scheduleWake()
        updateWatchdog()
        persist(force: transitioned)
        publish()
        if handOffAfterProcess {
            // After the loop, so the stop's own state event is in the store and goes along.
            handOffAfterProcess = false
            if UIApplication.shared.applicationState == .background {
                uploader.handOffToBackground(reason: "tracking stopped")
            }
        }
        // After a boundary stop with auto start on: the region around the resort won't fire while
        // the phone is still inside it, so wait now, ended like any auto start's by leaving it.
        if waitAgain, machine.waitAfterLeaving(now: nowMs()) {
            autoWaiting = true
            process("waiting again")
        }
    }

    private func transitionHappened(from: TrackerState, to: TrackerState) {
        func on(_ s: TrackerState) -> Bool { s == .waiting || s == .riding || s == .paused }
        func recording(_ s: TrackerState) -> Bool { s == .riding || s == .paused }
        if on(to) && !on(from) {
            dropAutoSpot()
            beginSessions()
            notifier.clearClosedNotices()
            lastTickAt = nil  // no "asleep" from the time it was off
            lastWatchdogArm = .distantPast  // re-armed for the new state below
            updateFault()
        }
        if recording(to) && !recording(from) {
            // Photos follow the session: from START at a resort, or from arriving while Waiting.
            onTrackingChanged?(true, machine.s.sessionStart ?? nowMs())
        } else if recording(from) && !recording(to) {
            onTrackingChanged?(false, machine.s.note?.t ?? nowMs())
            // A drive-by back to Waiting, or a stop: the points so far go up now.
            uploader.flush(reason: to == .waiting ? "waiting again" : "stopped", force: true)
        }
        if on(to) && on(from) && to != from && (to == .waiting || from == .waiting) {
            lastWatchdogArm = .distantPast  // the safety net's timing differs while waiting
        }
        if to == .stopped {
            // Around town keeps its location session (While Using needs it to run in the background).
            if !aroundAllowed { endSessions() }
            notifier.disarmWatchdog()
            lastWatchdogArm = .distantPast
            if !recording(from) { uploader.flush(reason: "stopped", force: true) }
            handOffAfterProcess = true
        }
    }

    private func tick() {
        let now = nowMs()
        if machine.isActive, let gap = WakePlanner.sleptFor(lastTick: lastTickAt, now: now) {
            // Ticks come at least once a minute while on; a long gap means iOS suspended us.
            log.add("app", "asleep for \(gap / 60_000) min (iOS suspended the app)")
            if gap >= Int64(machine.tunables?.watchdog ?? TunableDefaults.watchdogS) * 1000 {
                // The safety-net notice went off meanwhile: replace it.
                notifier.resumedAfterRestart(waiting: machine.state == .waiting)
            }
        }
        lastTickAt = now
        wakeTimer = nil
        refreshBattery()
        machine.tick(now: now)
        process("tick")
        if machine.isActive {
            uploader.maybePeriodicFlush()
            if uploader.statePingOwed { resendStatePingIfOwed() }
        }
        if machine.isTracking { onTick?() }
    }

    private func record(_ f: Fix) {
        guard let store else { return }
        do {
            try store.insert(f)
        } catch {
            log.add("store", "could not save a point: \(error)")
        }
        recordedSinceCount += 1
        if recordedSinceCount >= 10 {
            recordedSinceCount = 0
            uploader.refreshCounts()
            if store.unbatchedCount() >= (machine.tunables?.batchMaxPoints ?? 3600) { uploader.flush(reason: "full batch") }
        }
    }

    private func scheduleWake() {
        guard machine.isActive else {
            wakeTimer?.invalidate()
            wakeTimer = nil
            return
        }
        let now = nowMs()
        let armed = wakeTimer.flatMap { $0.isValid ? ResortClock.ms($0.fireDate) : nil }
        guard let target = WakePlanner.plan(nextWake: machine.nextWake(now: now), now: now,
                                            lastTick: lastTickAt, armed: armed) else { return }
        let fire = Date(timeIntervalSince1970: Double(target) / 1000 + 0.05)
        wakeTimer?.invalidate()
        let t = Timer(fire: fire, interval: 0, repeats: false) { [weak self] _ in
            onMain { self?.tick() }
        }
        t.tolerance = 0.5
        RunLoop.main.add(t, forMode: .common)
        wakeTimer = t
    }

    private func updateWatchdog() {
        if machine.isActive {
            if Date().timeIntervalSince(lastWatchdogArm) >= 60 {
                var after = machine.tunables?.watchdog ?? TunableDefaults.watchdogS
                let waiting = machine.state == .waiting
                if waiting {
                    // Quiet means a waiting check more than watchdog_s late (0.8.0), not just quiet.
                    let due = machine.s.window?.deadline ?? machine.s.nextWindowAt ?? nowMs()
                    after += Int(max(0, due - nowMs()) / 1000)
                }
                notifier.armWatchdog(after: after, waiting: waiting)
                lastWatchdogArm = Date()
            }
        } else if lastWatchdogArm != .distantPast {
            notifier.disarmWatchdog()
            lastWatchdogArm = .distantPast
        }
    }

    private func persist(force: Bool) {
        guard force || Date().timeIntervalSince(lastPersist) >= 15 else { return }
        do {
            try JSONFile.save(machine.s, to: paths.state)
            lastPersist = Date()
        } catch {
            log.add("store", "could not save tracker state: \(error)")
        }
    }

    private func publish() {
        #if DEBUG
        if testScene { return }
        #endif
        if snapshot != machine.s { snapshot = machine.s }
    }

    #if DEBUG
    private var testScene = false

    /// Screenshots in a headless simulator (`-CorduroyTestScene <name>`): one state of the main
    /// screen's cards as the rider sees it, without skiing there. Shown only, never saved or sent;
    /// the next launch is back to the real state.
    func showTestScene(_ name: String) {
        let now = nowMs()
        let hour: Int64 = 3_600_000
        var s = MachineState()
        s.sessionResort = machine.config?.resorts.first
        s.battery = BatteryReading(level: 64, charging: false)
        switch name {
        case "waiting":
            s.state = .waiting
            s.sessionResort = nil
            s.waitingSince = now - 600_000
        case "recording", "paused", "saver", "location-off":
            s.state = name == "paused" ? .paused : .riding
            s.sessionStart = now - 3 * hour
            s.dayOverAt = now + 4 * hour
            if name == "saver" {
                s.lowPower = true
                s.battery = BatteryReading(level: 18, charging: false)
            }
            if name == "location-off" {
                s.fault = .locationOff
                s.lastFixT = now - 4 * 60_000
            }
        case "auto-stopped", "left":
            s.state = .stopped
            s.stopReason = name == "left" ? .boundary : .dayOver
            s.sessionStart = now - 7 * hour
            s.note = TransitionNote(kind: name == "left" ? .boundary : .dayOver, t: now - 1_200_000)
        case "battery-stop":
            s.state = .stopped
            s.stopReason = .lowBattery
            s.sessionStart = now - 5 * hour
            s.battery = BatteryReading(level: 9, charging: false)
            s.note = TransitionNote(kind: .lowBattery, t: now - 120_000, battery: 9)
        case "battery-refused":
            s.battery = BatteryReading(level: 9, charging: false)
            problem = .refused(.batteryLow(pct: 9))
        case "day-over-refused":
            problem = .refused(.dayOver(at: now - hour / 2))
        case "location-refused":
            problem = .locationOff
        default:
            log.add("test", "no test scene called \(name)")
            return
        }
        testScene = true
        battery = s.battery
        snapshot = s
        log.add("test", "showing test scene \(name)")
    }
    #endif

    // MARK: - Hardware

    private func applyHardware() {
        let tracking = machine.isTracking
        let mode: GPSMode = collectingStartFix ? .high : machine.gpsMode
        if mode != gpsMode { log.add("gps", "\(gpsMode.rawValue) -> \(mode.rawValue)") }
        gpsMode = mode
        // Away (0.9.4) with the tracker off: a low-power 100 m stream, no GPS, every ~30 m moved.
        let awayOnly = mode == .off && away != nil
        // On open road the pace is slower, so locations are needed less often too.
        // Far zone (0.9.4): distances only, so a rough 1 km location every km or so is plenty.
        let awayFar = awayOnly && away?.far == true
        // Around town (0.9.24): settled, only a move past around_still_m wakes the app; low battery, cell only.
        let aroundLow = awayOnly && away?.isAround == true && machine.tunables.map { AwayRules.lowBattery(awayContext, $0) } == true
        let settled = awayOnly && away?.isSettled == true
        let filter: CLLocationDistance = awayOnly
            ? (awayFar ? 1000 : aroundLow || away?.lastFast == true ? 500 : settled ? (machine.tunables?.aroundStill ?? 100) : 30)
            : kCLDistanceFilterNone
        if manager.distanceFilter != filter { manager.distanceFilter = filter }
        switch awayOnly ? .keepAlive : mode {
        case .off:
            if updating {
                manager.stopUpdatingLocation()
                updating = false
                currentAccuracy = -1
            }
            if backgroundUpdates {
                manager.allowsBackgroundLocationUpdates = false
                backgroundUpdates = false
            }
        case .keepAlive, .high:
            if !backgroundUpdates {
                manager.allowsBackgroundLocationUpdates = true
                backgroundUpdates = true
            }
            // Keep-alive at 100 m, not 3 km: iOS 16.4+ may suspend an app at 3 km accuracy that also
            // has significant-change monitoring on. Its rough fixes are ignored while Paused anyway.
            let acc = mode == .high ? kCLLocationAccuracyBest : awayFar || aroundLow ? kCLLocationAccuracyKilometer : kCLLocationAccuracyHundredMeters
            if !updating || currentAccuracy != acc {
                manager.desiredAccuracy = acc
                currentAccuracy = acc
                manager.startUpdatingLocation()
                updating = true
            }
        }

        let always = manager.authorizationStatus == .authorizedAlways
        let wantSLC = (machine.isActive || away != nil) && always && CLLocationManager.significantLocationChangeMonitoringAvailable()
        if wantSLC != slcOn {
            if wantSLC { manager.startMonitoringSignificantLocationChanges() } else { manager.stopMonitoringSignificantLocationChanges() }
            slcOn = wantSLC
            log.add("gps", "restart-on-move \(wantSLC ? "on" : "off")")
        }
        updatePauseRegion(always: always)
        updateResortRegions(always: always)

        if tracking { startMotion() } else { stopMotion() }
        // Paused too (0.9.15): indoors the barometer still says which floor someone is on, with no fix.
        if machine.state == .riding || machine.state == .paused || collectingStartFix { startBarometer() } else { stopBarometer() }

        // Jumps while Riding, also while saving battery (contract 0.3.3); each one must come while moving.
        if machine.state == .riding, let settings = machine.config?.tunables.jumpSettings, jumps.available {
            if !jumps.running {
                log.add("motion", "jump detection on (\(settings.minAirtimeMs) to \(settings.maxAirtimeMs) ms under \(settings.freefallG) g)"
                        + (machine.s.lowPower ? ", also while saving battery" : ""))
            }
            jumps.start(settings)
        } else if jumps.running {
            jumps.stop()
            log.add("motion", "jump detection off")
        }

        // Raw motion (0.9.16): while Riding, not while saving battery, when the server asks for it.
        if machine.state == .riding, !machine.s.lowPower, let m = machine.config?.tunables.motion, m.recordsAnything {
            motionRecorder.start(m, resortId: machine.s.sessionResort?.resort.id)
        } else {
            motionRecorder.stop()
        }
    }

    /// A jump while Riding and moving: a contract `jump` event (`t` is takeoff). Goes up with the
    /// state events.
    private func jumped(_ j: JumpDetector.Jump) {
        guard machine.state == .riding, let t = machine.config?.tunables else { return }
        let now = nowMs()
        guard JumpDetector.whileMoving(speed: lastSpeed, speedAt: lastSpeedAt, now: now, moveSpeed: t.moveSpeed,
                                       fixIntervalMs: machine.effectiveIntervalMs) else {
            log.add("jump", String(format: "%.2f s free fall while not moving: not a jump", Double(j.airtimeMs) / 1000))
            return
        }
        uploader.queue(event: machine.jumpEvent(takeoff: j.takeoff, airtimeMs: j.airtimeMs))
        log.add("jump", String(format: "%.2f s in the air", Double(j.airtimeMs) / 1000))
    }

    private func updatePauseRegion(always: Bool) {
        var want: CLLocationCoordinate2D?
        if machine.state == .paused, always, CLLocationManager.isMonitoringAvailable(for: CLCircularRegion.self),
           let a = machine.s.anchor {
            want = CLLocationCoordinate2D(latitude: a.lat, longitude: a.lon)
        }
        if let w = want {
            if let c = regionCenter, c.latitude == w.latitude, c.longitude == w.longitude { return }
            let r = CLCircularRegion(center: w, radius: pauseRegionRadiusM, identifier: regionID)
            r.notifyOnEntry = false
            r.notifyOnExit = true
            manager.startMonitoring(for: r)
            regionCenter = w
        } else if regionCenter != nil {
            for r in manager.monitoredRegions where r.identifier == regionID { manager.stopMonitoring(for: r) }
            regionCenter = nil
        }
    }

    /// While Waiting with Always, and while off with auto start armed (0.8.6): a geofence around
    /// each of the nearest resorts, widened by auto_start_margin_m. Entering one checks right away
    /// (Waiting) or starts the tracker (off), and relaunches Hesh if iOS had ended it. Worked out
    /// again only when the state, the permission or the config changes, not on every fix.
    private func updateResortRegions(always: Bool) {
        let idleArmed = !machine.isActive && autoArmed
        let wanted = (machine.state == .waiting || idleArmed) && always
            && CLLocationManager.isMonitoringAvailable(for: CLCircularRegion.self)
        let key = wanted ? configGeneration * 2 + (idleArmed ? 1 : 0) : nil
        guard key != resortRegionsFor || (!wanted && !resortRegionIDs.isEmpty) else { return }
        resortRegionsFor = key
        var want: [CLCircularRegion] = []
        if wanted, let resorts = machine.config?.resorts {
            let maxR = manager.maximumRegionMonitoringDistance
            let here = manager.location
            let circles = resorts.compactMap { r -> (id: String, center: CLLocationCoordinate2D, radius: Double)? in
                guard let b = Boundary(geoJSON: r.boundary, bufferM: r.resort.bufferM) else { return nil }
                let c = b.enclosingCircle()
                let margin = machine.config?.tunables.autoStartMargin ?? TunableDefaults.autoStartMarginM
                return (r.resort.id, CLLocationCoordinate2D(latitude: c.lat, longitude: c.lon), min(c.radiusM + margin, maxR))
            }
            func gap(_ c: (id: String, center: CLLocationCoordinate2D, radius: Double)) -> Double {
                guard let here else { return 0 }
                return here.distance(from: CLLocation(latitude: c.center.latitude, longitude: c.center.longitude)) - c.radius
            }
            want = circles.sorted { gap($0) < gap($1) }.prefix(maxResortRegions).map { c in
                let r = CLCircularRegion(center: c.center, radius: c.radius, identifier: resortRegionPrefix + c.id)
                r.notifyOnEntry = true
                r.notifyOnExit = true  // leaving ends a wait that a region started (0.8.6)
                return r
            }
        }
        let ids = Set(want.map(\.identifier))
        for r in manager.monitoredRegions where r.identifier.hasPrefix(resortRegionPrefix) { manager.stopMonitoring(for: r) }
        for r in want {
            manager.startMonitoring(for: r)
            // Already inside when the app was opened: iOS sends no entry, so ask (didDetermineState).
            if idleArmed && askRegionState { manager.requestState(for: r) }
        }
        if !want.isEmpty { askRegionState = false }
        if ids != resortRegionIDs { log.add("gps", want.isEmpty ? "resort areas off" : "watching the areas around \(want.count) resorts") }
        resortRegionIDs = ids
    }

    private func startMotion() {
        // Only once allowed: asking is left to the permission flow so prompts never stack up.
        guard !motionOn, CMMotionActivityManager.isActivityAvailable(),
              CMMotionActivityManager.authorizationStatus() == .authorized else { return }
        activity.startActivityUpdates(to: .main) { [weak self] a in
            guard let a else { return }
            let moving = (a.walking || a.running || a.cycling || a.automotive) && a.confidence != .low
            onMain { self?.motionUpdate(moving: moving) }
        }
        motionOn = true
    }

    private func stopMotion() {
        guard motionOn else { return }
        activity.stopActivityUpdates()
        motionOn = false
        lastMotionMoving = nil
    }

    private func motionUpdate(moving: Bool) {
        if moving != lastMotionMoving {
            lastMotionMoving = moving
            log.add("motion", moving ? "moving" : "still")
        }
        guard moving, machine.isTracking else { return }
        machine.cue(.motion, now: nowMs())
        process("motion")
    }

    private func startBarometer() {
        guard !baroOn, CMAltimeter.isRelativeAltitudeAvailable(),
              CMAltimeter.authorizationStatus() == .authorized else { return }
        altimeter.startRelativeAltitudeUpdates(to: .main) { [weak self] data, error in
            if let data { self?.motionRecorder.pressure(data) }
            let hPa = data.map { $0.pressure.doubleValue * 10 }
            let message = error?.localizedDescription
            onMain {
                guard let self else { return }
                if let hPa {
                    self.lastPressure = (hPa, Date())
                    // 0.9.19: the barometer counts as movement while Riding and starts a check while Paused.
                    let now = nowMs()
                    if self.machine.pressure(hPa, at: now, now: now) { self.process("barometer") }
                } else if let message {
                    self.log.add("sensors", "barometer stopped: \(message)")
                    self.altimeter.stopRelativeAltitudeUpdates()
                    self.baroOn = false
                }
            }
        }
        baroOn = true
    }

    /// The ping with the latest barometer reading, when it is recent (contract 0.9.15).
    private func withPressure(_ p: LivePing) -> LivePing {
        let now = nowMs()
        let reading = lastPressure.map { PressureReading(t: Int64(($0.at.timeIntervalSince1970 * 1000).rounded()), p: $0.hPa) }
        return p.withPressure(reading, recentS: machine.config?.tunables.heightRecent ?? TunableDefaults.heightRecentS, now: now)
    }

    private func stopBarometer() {
        guard baroOn else { return }
        altimeter.stopRelativeAltitudeUpdates()
        baroOn = false
    }

    // MARK: - Location sessions (iOS 17 and 18)

    private func beginSessions() {
        if #available(iOS 17.0, *), bgActivity == nil {
            bgActivity = CLBackgroundActivitySession()
        }
        if #available(iOS 18.0, *) {
            let always = manager.authorizationStatus == .authorizedAlways
            if serviceSession == nil || (always && !serviceSessionAlways) {
                let s = CLServiceSession(authorization: always ? .always : .whenInUse, fullAccuracyPurposeKey: "Tracking")
                (serviceSession as? CLServiceSession)?.invalidate()
                serviceSession = s
                serviceSessionAlways = always
                watchDiagnostics(s)
            }
        }
    }

    private func endSessions() {
        if #available(iOS 17.0, *), let s = bgActivity as? CLBackgroundActivitySession { s.invalidate() }
        bgActivity = nil
        if #available(iOS 18.0, *), let s = serviceSession as? CLServiceSession { s.invalidate() }
        serviceSession = nil
        serviceSessionAlways = false
        diagTask?.cancel()
        diagTask = nil
    }

    @available(iOS 18.0, *)
    private func watchDiagnostics(_ s: CLServiceSession) {
        diagTask?.cancel()
        diagTask = Task { [weak self] in
            do {
                for try await d in s.diagnostics {
                    var flags: [String] = []
                    if d.authorizationDenied { flags.append("denied") }
                    if d.authorizationDeniedGlobally { flags.append("location services off") }
                    if d.authorizationRestricted { flags.append("restricted") }
                    if d.insufficientlyInUse { flags.append("not in use") }
                    if d.fullAccuracyDenied { flags.append("approximate only") }
                    if d.alwaysAuthorizationDenied { flags.append("Always declined") }
                    if d.authorizationRequestInProgress { flags.append("asking") }
                    let text = flags.isEmpty ? "ok" : flags.joined(separator: ", ")
                    let restricted = d.insufficientlyInUse
                    await MainActor.run {
                        guard let self else { return }
                        if restricted != self.backgroundRestricted {
                            // iOS says it won't deliver location while the app is in the background.
                            self.backgroundRestricted = restricted
                            self.updateFault()
                        }
                        guard text != self.lastDiagnostic else { return }
                        self.lastDiagnostic = text
                        self.log.add("gps", "location session: \(text)")
                    }
                }
            } catch {}
        }
    }

    // MARK: - Location callbacks

    private func handle(_ locations: [CLLocation]) {
        let now = nowMs()
        for l in locations {
            guard let f = makeFix(l) else { continue }
            lastFixAt = l.timestamp
            lastFixAccuracy = l.horizontalAccuracy
            if let v = f.spd, f.spdAcc.map({ $0 <= max(v, 0.5) / 2 }) ?? true {
                // For jumps: only while moving (a phone dropped in the lift line is not a jump).
                lastSpeed = v
                lastSpeedAt = f.t
            }
            if collectingStartFix { considerStartFix(f, now: now) }
            machine.fix(f, now: now)
        }
        process("fix")
        if away != nil, let l = locations.last, l.horizontalAccuracy >= 0, CLLocationCoordinate2DIsValid(l.coordinate) {
            if let f = makeFix(l) { machine.noteLodging(f, now: nowMs()) }
            awayStep(AwayFix(t: Int64((l.timestamp.timeIntervalSince1970 * 1000).rounded()),
                             lat: l.coordinate.latitude, lon: l.coordinate.longitude, acc: l.horizontalAccuracy,
                             spd: l.speed >= 0 && l.speedAccuracy >= 0 ? l.speed : nil))
            applyHardware()  // away may have ended, or moved to or from the road pace
        }
    }

    // MARK: - Away (0.9.4)

    private var awayContext: AwayContext {
        AwayContext(state: machine.state, reason: machine.s.stopReason, battery: battery ?? machine.s.battery)
    }

    /// Checks away's end rules, and with a location sends an away ping when one is due.
    private func awayStep(_ fix: AwayFix?) {
        guard away != nil, let t = machine.tunables else { return }
        if fix != nil { refreshBattery() }
        sendAway(AwayRules.step(&away, fix: fix, context: awayContext, tunables: t, lodging: machine.lodgingBook,
                                resorts: machine.config?.resorts ?? [], now: nowMs()))
        saveLodging()
    }

    // MARK: - Around town (0.9.24)

    /// Joined, "Track automatically" on, and location allowed (While Using is enough: the app keeps
    /// its location session, and with Always iOS also brings it back after a restart).
    private var aroundAllowed: Bool {
        let st = manager.authorizationStatus
        return autoTrack && model.identity != nil && (st == .authorizedAlways || st == .authorizedWhenInUse)
            && !(machine.config?.resorts.isEmpty ?? true)
    }

    /// Signed out on this phone: around town stops.
    func signedOut() { ensureAround("signed out") }

    /// Starts around town when it should run and isn't, or ends it when it can't. Cheap to call.
    private func ensureAround(_ why: String) {
        guard aroundAllowed, !machine.isTracking else {
            if !aroundAllowed, away?.isAround == true {
                away = nil
                log.add("away", "around town off (\(why))")
                applyHardware()
            }
            stopAroundTimer()
            return
        }
        if away?.isAround != true, let cfg = machine.config {
            let at = manager.location.map { (lat: $0.coordinate.latitude, lon: $0.coordinate.longitude) }
            away = AwayRules.beginAround(resorts: cfg.resorts, at: at, from: away)
            if away != nil { log.add("away", "around town on (\(why))") }
        }
        guard away?.isAround == true else { return }
        beginSessions()
        startAroundTimer()
        applyHardware()
    }

    private func startAroundTimer() {
        guard aroundTimer == nil, let t = machine.tunables else { return }
        // A third of the heartbeat: the rules send only once one is due.
        let timer = Timer(timeInterval: TimeInterval(t.aroundHeartbeat) / 3, repeats: true) { [weak self] _ in
            onMain { self?.aroundBeat() }
        }
        timer.tolerance = 30
        RunLoop.main.add(timer, forMode: .common)
        aroundTimer = timer
    }

    private func stopAroundTimer() {
        aroundTimer?.invalidate()
        aroundTimer = nil
    }

    /// Settled or quiet: the latest location if fresh, else the last position again, once due.
    private func aroundBeat() {
        guard let t = machine.tunables, away?.isAround == true else { return stopAroundTimer() }
        refreshBattery()
        if let l = manager.location, l.horizontalAccuracy >= 0, -l.timestamp.timeIntervalSinceNow < 120 {
            awayStep(AwayFix(t: Int64((l.timestamp.timeIntervalSince1970 * 1000).rounded()),
                             lat: l.coordinate.latitude, lon: l.coordinate.longitude, acc: l.horizontalAccuracy, spd: nil))
        }
        sendAway(AwayRules.heartbeat(&away, context: awayContext, tunables: t, now: nowMs()))
        applyHardware()
    }

    private func saveLodging() {
        guard machine.lodgingBook != savedLodging else { return }
        savedLodging = machine.lodgingBook
        if let data = try? JSONEncoder().encode(savedLodging) { defaults.set(data, forKey: "lodging") }
    }

    private func sendAway(_ step: AwayRules.Step) {
        if let p = step.ping { uploader.sendPing(p) }
        if let why = step.ended { log.add("away", "away pings ended: \(why.rawValue)") }
    }

    private func makeFix(_ l: CLLocation) -> Fix? {
        guard l.horizontalAccuracy >= 0, CLLocationCoordinate2DIsValid(l.coordinate) else { return nil }
        var pressure: Double?
        if let lp = lastPressure, abs(lp.at.timeIntervalSince(l.timestamp)) <= 5 { pressure = lp.hPa }
        return Fix(t: Int64((l.timestamp.timeIntervalSince1970 * 1000).rounded()),
                   lat: l.coordinate.latitude, lon: l.coordinate.longitude,
                   alt: l.verticalAccuracy > 0 ? l.altitude : nil,
                   p: pressure,
                   spd: l.speed >= 0 ? l.speed : nil,
                   acc: l.horizontalAccuracy,
                   spdAcc: l.speedAccuracy >= 0 ? l.speedAccuracy : nil)
    }

    private func considerStartFix(_ f: Fix, now: Int64) {
        guard now - f.t <= startFixMaxAgeMs else { return }
        let acc = f.acc ?? .infinity
        if acc < (startBest?.acc ?? .infinity) { startBest = f }
        if acc <= startGoodAccuracy { startFixWait.resumeAll(f) }
    }

    private func authorizationChanged() {
        let st = manager.authorizationStatus
        let precise = manager.accuracyAuthorization == .fullAccuracy
        let prevSt = authStatus
        let prevPrecise = preciseLocation
        authStatus = st
        preciseLocation = precise
        if st != prevSt || precise != prevPrecise {
            log.add("permission", "location \(Texts.authName(st))\(precise ? "" : ", approximate")")
        }
        if st != .notDetermined { authWait.resumeAll(()) }
        refreshLocationServices()
        guard machine.isActive else {
            applyHardware()  // auto start's resort regions follow the permission
            return
        }
        let allowed = st == .authorizedAlways || st == .authorizedWhenInUse
        if st != prevSt {
            if st == .denied || st == .restricted {
                notifier.permissionProblem(.locationOff)
            } else if st == .authorizedWhenInUse && prevSt == .authorizedAlways {
                notifier.permissionProblem(.whileUsing)
            }
            if allowed && !(prevSt == .authorizedAlways || prevSt == .authorizedWhenInUse) {
                // Location is back: start the updates afresh so Hesh picks up where it left off.
                log.add("gps", "location allowed again; picking up")
                updating = false
            }
        }
        if prevPrecise && !precise { notifier.permissionProblem(.approximate) }
        if st == .authorizedAlways { beginSessions() }
        applyHardware()
        updateFault()
    }

    // MARK: - Faults (contract TrackerFault)

    /// Location Services on or off for the whole phone. Asked off the main thread: Apple warns the
    /// call can block.
    private func refreshLocationServices() {
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let on = CLLocationManager.locationServicesEnabled()
            DispatchQueue.main.async {
                guard let self else { return }
                if on != self.locationServicesOn {
                    self.locationServicesOn = on
                    self.log.add("permission", "Location Services \(on ? "on" : "off") for the whole phone")
                    if on && self.machine.isActive {
                        // Back on: start the updates afresh so Hesh picks up where it left off.
                        self.updating = false
                        self.applyHardware()
                    }
                }
                self.updateFault()
            }
        }
    }

    /// Why the phone can't record right now, if it can't. In order of what the rider must fix first.
    private func currentFault() -> TrackerFault? {
        switch manager.authorizationStatus {
        case .denied, .restricted, .notDetermined:
            return locationServicesOn ? .noPermission : .locationOff
        default:
            break
        }
        if manager.accuracyAuthorization == .reducedAccuracy { return .approximateLocation }
        if backgroundRestricted { return .backgroundRestricted }
        return nil
    }

    private func updateFault() {
        guard machine.isActive else { return }
        let f = currentFault()
        guard f != machine.s.fault else { return }
        machine.setFault(f, now: nowMs())
        process("fault")
    }

    private func locationFailed(_ error: Error) {
        let code = (error as? CLError)?.code
        if code == .locationUnknown { return }  // transient: iOS keeps trying
        log.add("gps", "location error: \(error.localizedDescription)")
        if code == .denied { authorizationChanged() }
    }

    /// Watch the spot the phone is at; leaving it within the hours runs auto start (0.9.1).
    private func markAutoSpot(_ loc: CLLocation) {
        guard autoArmed, CLLocationManager.isMonitoringAvailable(for: CLCircularRegion.self) else { return }
        dropAutoSpot()
        let move = machine.config?.tunables.autoStartMove ?? TunableDefaults.autoStartMoveM
        let r = CLCircularRegion(center: loc.coordinate, radius: move, identifier: autoSpotID)
        r.notifyOnEntry = false
        r.notifyOnExit = true
        manager.startMonitoring(for: r)
    }

    private func dropAutoSpot() {
        for r in manager.monitoredRegions where r.identifier == autoSpotID { manager.stopMonitoring(for: r) }
    }

    /// The lifts closed with the phone near a resort (0.9.1): start when it heads out tomorrow.
    private func markHereIfNear(_ why: String = "lifts closed") {
        guard autoArmed, let loc = manager.location, let cfg = machine.config,
              let r = AutoStartRules.near(cfg, lat: loc.coordinate.latitude, lon: loc.coordinate.longitude) else { return }
        log.add("tracker", "\(why) near \(r.resort.name): starting again once you head out")
        markAutoSpot(loc)
    }

    private func regionExited(_ region: CLRegion) {
        if region.identifier == autoSpotID {
            guard !machine.isActive, autoArmed else { dropAutoSpot(); return }
            guard let loc = manager.location, let cfg = machine.config else {
                log.add("tracker", "moved off the spot, position unknown")
                return
            }
            guard let r = AutoStartRules.near(cfg, lat: loc.coordinate.latitude, lon: loc.coordinate.longitude) else {
                log.add("tracker", "moved away from the mountain")
                dropAutoSpot()  // its resort region's entry starts it next time
                return
            }
            log.add("gps", "moved off the spot near \(r.resort.name)")
            autoStart(r.resort.name)
            return
        }
        if region.identifier.hasPrefix(resortRegionPrefix) {
            // A wait that a region started, and now away again: let it go.
            guard machine.state == .waiting, autoWaiting else { return }
            log.add("tracker", "left the area around a resort while waiting: ending the wait")
            autoWaiting = false
            machine.stop(now: nowMs())
            process("auto end")
            return
        }
        guard region.identifier == regionID else { return }
        log.add("gps", "left the pause spot region")
        machine.cue(.regionExit, now: nowMs())
        process("region")
    }

    private func regionEntered(_ region: CLRegion) {
        guard region.identifier.hasPrefix(resortRegionPrefix) else { return }
        let id = String(region.identifier.dropFirst(resortRegionPrefix.count))
        let name = machine.config?.resorts.first { $0.resort.id == id }?.resort.name ?? "a resort"
        log.add("gps", "entered the area around \(name)")
        if !machine.isActive {
            autoStart(name)
            return
        }
        machine.cue(.resortArea, now: nowMs())
        process("resort area")
    }

    // MARK: - Battery and environment

    private func refreshBattery() {
        #if DEBUG
        if testScene { return }
        #endif
        let d = UIDevice.current
        let level = d.batteryLevel < 0 ? nil : Int((d.batteryLevel * 100).rounded())
        let b = BatteryReading(level: level, charging: d.batteryState == .charging || d.batteryState == .full)
        if b != battery { battery = b }
        guard b != machine.s.battery else { return }
        if let old = machine.s.battery, old.charging != b.charging {
            log.add("battery", b.charging ? "charging" : "unplugged")
        }
        machine.battery(b, now: nowMs())
        process("battery")
    }

    private func logEnvironment() {
        log.add("app", "location \(Texts.authName(manager.authorizationStatus))\(preciseLocation ? "" : ", approximate"), "
                + "motion \(Texts.motionName(CMMotionActivityManager.authorizationStatus())), "
                + "Background App Refresh \(Texts.refreshName(backgroundRefresh)), "
                + "Low Power Mode \(lowPowerMode ? "on" : "off"), "
                + "battery \(battery?.level.map { "\($0)%" } ?? "unknown")\(battery?.charging == true ? " charging" : ""), "
                + network.summary)
    }
}

extension TrackerController: CLLocationManagerDelegate {
    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        onMain { [weak self] in self?.handle(locations) }
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        onMain { [weak self] in self?.authorizationChanged() }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        onMain { [weak self] in self?.locationFailed(error) }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didExitRegion region: CLRegion) {
        onMain { [weak self] in self?.regionExited(region) }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didEnterRegion region: CLRegion) {
        onMain { [weak self] in self?.regionEntered(region) }
    }

    /// The answer to requestState: inside a resort region when it was registered (auto start, 0.8.6).
    nonisolated func locationManager(_ manager: CLLocationManager, didDetermineState state: CLRegionState,
                                     for region: CLRegion) {
        guard state == .inside else { return }
        onMain { [weak self] in
            guard let self, !self.machine.isActive else { return }
            self.regionEntered(region)
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, monitoringDidFailFor region: CLRegion?,
                                     withError error: Error) {
        let message = error.localizedDescription
        let name = region?.identifier ?? "a"
        onMain { [weak self] in self?.log.add("gps", "region \(name) failed: \(message)") }
    }

    nonisolated func locationManagerDidPauseLocationUpdates(_ manager: CLLocationManager) {
        // Should never happen (automatic pausing is off). If it does, say so and turn it back on.
        onMain { [weak self] in
            guard let self else { return }
            self.log.add("gps", "iOS paused location updates; restarting them")
            self.updating = false
            self.applyHardware()
        }
    }
}

/// Runs main-actor work from callbacks that iOS already delivers on the main thread.
func onMain(_ body: @escaping @MainActor () -> Void) {
    if Thread.isMainThread {
        MainActor.assumeIsolated { body() }
    } else {
        DispatchQueue.main.async { MainActor.assumeIsolated { body() } }
    }
}

/// One-shot waits with a timeout, resumed exactly once each.
@MainActor
final class OneShot<T> {
    private var waiting: [UUID: CheckedContinuation<T, Never>] = [:]

    func wait(timeout: TimeInterval, onTimeout: @escaping @MainActor () -> T) async -> T {
        let id = UUID()
        return await withCheckedContinuation { c in
            waiting[id] = c
            DispatchQueue.main.asyncAfter(deadline: .now() + timeout) { [weak self] in
                onMain { self?.resume(id, onTimeout()) }
            }
        }
    }

    func resumeAll(_ value: T) {
        let all = waiting
        waiting.removeAll()
        for c in all.values { c.resume(returning: value) }
    }

    private func resume(_ id: UUID, _ value: T) {
        waiting.removeValue(forKey: id)?.resume(returning: value)
    }
}
