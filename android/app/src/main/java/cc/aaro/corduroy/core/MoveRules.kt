package cc.aaro.corduroy.core

import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.sqrt

/**
 * Movement from rough fixes and the barometer (contract 0.9.19), so a phone
 * whose fixes are poor (battery saver, a gondola cabin) is not paused while
 * it moves. Pure, so each rule is unit tested; the iPhone has the same in
 * MoveRules.swift.
 */
object MoveRules {
    /** The barometer's average is taken over this long at each end of the window. */
    const val PRESSURE_AVG_MS = 5_000L

    /**
     * How far the fixes of the last [windowMs] drifted, when that counts as
     * moving, else null. The fixes (no worse than [maxAccM]) are split at
     * the middle of their time span into an older and a newer half; each half
     * is averaged with weights 1/accuracy². Moved when the two averages are
     * farther apart than max([floorM], [sigmas] × their combined standard
     * error). Needs two fixes in each half and a span of half the window.
     */
    fun drift(fixes: List<Fix>, windowMs: Long, sigmas: Double, floorM: Double, maxAccM: Double): Double? {
        val last = fixes.maxOfOrNull { it.t } ?: return null
        val w = fixes.filter { f ->
            f.t > last - windowMs && f.acc != null && f.acc.isFinite() && f.acc > 0 && f.acc <= maxAccM
        }.sortedBy { it.t }
        if (w.size < 4 || w.last().t - w.first().t < windowMs / 2) return null
        val mid = (w.first().t + w.last().t) / 2
        val older = w.filter { it.t < mid }
        val newer = w.filter { it.t >= mid }
        if (older.size < 2 || newer.size < 2) return null
        val a = average(older)
        val b = average(newer)
        val d = distanceM(a.lat, a.lon, b.lat, b.lon)
        val need = max(floorM, sigmas * hypot(a.seM, b.seM))
        return d.takeIf { it > need }
    }

    private data class Avg(val lat: Double, val lon: Double, val seM: Double)

    private fun average(g: List<Fix>): Avg {
        var sw = 0.0; var lat = 0.0; var lon = 0.0
        for (f in g) {
            val acc = f.acc!!.coerceAtLeast(1.0)
            val w = 1.0 / (acc * acc)
            sw += w; lat += w * f.lat; lon += w * f.lon
        }
        return Avg(lat / sw, lon / sw, sqrt(1.0 / sw))
    }

    /**
     * Barometer readings for the last while, oldest first. Not saved: after a
     * restart it fills again within the window.
     */
    class PressureTrail(private val keepMs: Long = 10 * 60_000L) {
        private val t = ArrayDeque<Long>()
        private val p = ArrayDeque<Double>()

        fun add(at: Long, hPa: Double) {
            if (!(hPa > 0) || !hPa.isFinite()) return
            if (t.isNotEmpty() && at < t.last()) clear() // the clock went back
            t.addLast(at); p.addLast(hPa)
            while (t.isNotEmpty() && t.first() < at - keepMs) { t.removeFirst(); p.removeFirst() }
        }

        fun clear() { t.clear(); p.clear() }

        val isEmpty: Boolean get() = t.isEmpty()

        /** The average of the readings in the [PRESSURE_AVG_MS] up to [at]; null with none there. */
        fun around(at: Long): Double? {
            var n = 0; var sum = 0.0
            for (i in t.indices) {
                if (t[i] in (at - PRESSURE_AVG_MS)..at) { n++; sum += p[i] }
            }
            return if (n == 0) null else sum / n
        }

        /** The latest average, at the newest reading. */
        fun now(): Double? = if (t.isEmpty()) null else around(t.last())

        /**
         * How much the average moved over the last [windowMs], in hPa; null
         * until the readings span the window.
         */
        fun change(windowMs: Long): Double? {
            if (t.isEmpty()) return null
            val end = t.last()
            if (t.first() > end - windowMs) return null
            val a = around(end - windowMs) ?: return null
            val b = around(end) ?: return null
            return abs(b - a)
        }
    }

    /**
     * Steady motion (0.9.19): at least [n] motion signals within [withinMs]
     * up to [now]. [times] are the recent signals, oldest first.
     */
    fun steadyMotion(times: List<Long>, now: Long, n: Int, withinMs: Long): Boolean =
        times.count { it in (now - withinMs)..now } >= n
}
