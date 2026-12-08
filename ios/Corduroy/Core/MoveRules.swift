import Foundation

/// Movement from rough fixes and the barometer (contract 0.9.19), so a phone whose fixes are poor (a
/// gondola cabin, a pocket) is not paused while it moves. Pure, so each rule is unit tested; Android
/// has the same in MoveRules.kt.
enum MoveRules {
    /// The barometer's average is taken over this long at each end of the window.
    static let pressureAvgMs: Int64 = 5_000

    /// How far the fixes of the last `windowMs` drifted, when that counts as moving, else nil. The
    /// fixes (no worse than `maxAccM`) are split at the middle of their time span into an older and a
    /// newer half; each half is averaged with weights 1/accuracy². Moved when the two averages are
    /// farther apart than max(`floorM`, `sigmas` × their combined standard error). Needs two fixes in
    /// each half and a span of half the window.
    static func drift(_ fixes: [Fix], windowMs: Int64, sigmas: Double, floorM: Double, maxAccM: Double) -> Double? {
        guard let last = fixes.map(\.t).max() else { return nil }
        let w = fixes.filter { f in
            guard let a = f.acc, a.isFinite, a > 0, a <= maxAccM else { return false }
            return f.t > last - windowMs
        }.sorted { $0.t < $1.t }
        guard w.count >= 4, let first = w.first, let end = w.last, end.t - first.t >= windowMs / 2 else { return nil }
        let mid = (first.t + end.t) / 2
        let older = w.filter { $0.t < mid }
        let newer = w.filter { $0.t >= mid }
        guard older.count >= 2, newer.count >= 2 else { return nil }
        let a = average(older)
        let b = average(newer)
        let d = Geo.distance(lat1: a.lat, lon1: a.lon, lat2: b.lat, lon2: b.lon)
        let need = max(floorM, sigmas * (a.se * a.se + b.se * b.se).squareRoot())
        return d > need ? d : nil
    }

    private static func average(_ g: [Fix]) -> (lat: Double, lon: Double, se: Double) {
        var sw = 0.0, lat = 0.0, lon = 0.0
        for f in g {
            let acc = max(1, f.acc ?? 1)
            let w = 1 / (acc * acc)
            sw += w; lat += w * f.lat; lon += w * f.lon
        }
        return (lat / sw, lon / sw, (1 / sw).squareRoot())
    }

    /// Barometer readings for the last while, oldest first. Not saved: after a relaunch it fills
    /// again within the window.
    struct PressureTrail {
        var keepMs: Int64 = 10 * 60_000
        private(set) var t: [Int64] = []
        private(set) var p: [Double] = []

        init(keepMs: Int64 = 10 * 60_000) { self.keepMs = keepMs }

        mutating func add(_ at: Int64, _ hPa: Double) {
            guard hPa > 0, hPa.isFinite else { return }
            if let last = t.last, at < last { clear() }  // the clock went back
            t.append(at); p.append(hPa)
            let cut = t.firstIndex { $0 >= at - keepMs } ?? t.count
            if cut > 0 { t.removeFirst(cut); p.removeFirst(cut) }
        }

        mutating func clear() { t.removeAll(); p.removeAll() }

        var isEmpty: Bool { t.isEmpty }

        /// The average of the readings in the `pressureAvgMs` up to `at`; nil with none there.
        func around(_ at: Int64) -> Double? {
            var n = 0, sum = 0.0
            for i in t.indices where t[i] >= at - MoveRules.pressureAvgMs && t[i] <= at { n += 1; sum += p[i] }
            return n == 0 ? nil : sum / Double(n)
        }

        /// The latest average, at the newest reading.
        var now: Double? { t.last.flatMap { around($0) } }

        /// How much the average moved over the last `windowMs`, in hPa; nil until the readings span it.
        func change(_ windowMs: Int64) -> Double? {
            guard let end = t.last, let first = t.first, first <= end - windowMs,
                  let a = around(end - windowMs), let b = around(end) else { return nil }
            return abs(b - a)
        }
    }

    /// Steady motion (0.9.19): at least `n` motion signals within `withinMs` up to `now`.
    static func steadyMotion(_ times: [Int64], now: Int64, n: Int, withinMs: Int64) -> Bool {
        times.filter { $0 >= now - withinMs && $0 <= now }.count >= n
    }
}
