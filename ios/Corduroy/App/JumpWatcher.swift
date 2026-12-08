import CoreMotion
import Foundation

/// The accelerometer at 50 Hz while Riding, run through `JumpDetector` off the main thread.
/// Samples stay on the phone; only finished jumps come out, on the main thread.
final class JumpWatcher: @unchecked Sendable {
    /// The app's one motion manager: raw motion recording (0.9.15) runs the gyroscope on it too.
    let motion = CMMotionManager()
    private let queue: OperationQueue
    /// Touched only on `queue`.
    private var detector = JumpDetector(settings: .defaults)
    /// Main thread only.
    private(set) var running = false
    private var settings = JumpDetector.Settings.defaults

    /// Called on the main thread with each jump.
    var onJump: ((JumpDetector.Jump) -> Void)?
    /// Every accelerometer sample, on the watcher's own queue (raw motion recording, 0.9.15). Set
    /// once at launch, before the first start.
    var onSample: ((CMAccelerometerData) -> Void)?

    init() {
        queue = OperationQueue()
        queue.name = "jumps"
        queue.maxConcurrentOperationCount = 1
        queue.qualityOfService = .utility
    }

    var available: Bool { motion.isAccelerometerAvailable }

    /// Starts (or retunes) detection. Main thread.
    func start(_ settings: JumpDetector.Settings) {
        guard motion.isAccelerometerAvailable else { return }
        if running {
            if settings != self.settings {
                self.settings = settings
                queue.addOperation { [self] in detector.settings = settings }
            }
            return
        }
        running = true
        self.settings = settings
        queue.addOperation { [self] in detector = JumpDetector(settings: settings) }
        motion.accelerometerUpdateInterval = 1.0 / 50
        motion.startAccelerometerUpdates(to: queue) { [weak self] data, _ in
            guard let self, let data else { return }
            self.onSample?(data)
            let a = data.acceleration
            let g = (a.x * a.x + a.y * a.y + a.z * a.z).squareRoot()
            // Sample times count from boot; turn them into wall-clock UTC milliseconds.
            let wallMinusUptime = Date().timeIntervalSince1970 - ProcessInfo.processInfo.systemUptime
            let t = Int64(((data.timestamp + wallMinusUptime) * 1000).rounded())
            if let jump = self.detector.add(.init(t: t, g: g)) {
                DispatchQueue.main.async { self.onJump?(jump) }
            }
        }
    }

    /// Main thread.
    func stop() {
        guard running else { return }
        running = false
        motion.stopAccelerometerUpdates()
        queue.addOperation { [self] in detector.reset() }
    }
}
