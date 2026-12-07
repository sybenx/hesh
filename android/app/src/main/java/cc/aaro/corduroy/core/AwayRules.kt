package cc.aaro.corduroy.core

/**
 * Away (contract 0.9.4): after the outside rule stops a session (drive-bys
 * too), the phone sends a coarse position every away_ping_interval_ms until
 * the left resort's day is over, it stays in one spot for a while, the
 * battery runs low, or the rider stops it. Nothing is recorded.
 * Saved between pings, since the tracker service is usually gone by then.
 */
data class AwayState(
    /** The left resort's day over: away ends here. */
    val endsAt: Long,
    /** When the next coarse location is due. */
    val nextAt: Long,
    /** Where the phone has stayed since [spotSince] (within away_still_m). */
    val spot: Fix? = null,
    val spotSince: Long = 0,
    /** The last position sent, for pings the tracker makes in between. */
    val last: Fix? = null,
)

enum class AwayEnd { DAY_OVER, STILL, LOW_BATTERY }

sealed class AwayStep {
    /** Send a live ping with this position, keep going. */
    data class Ping(val state: AwayState, val at: Fix) : AwayStep()

    /** Location too rough: nothing sent, keep going. */
    data class Skip(val state: AwayState) : AwayStep()

    /** Away is over: send one last ping without `away`. */
    data class End(val why: AwayEnd) : AwayStep()
}

object AwayRules {
    /** Away after leaving a resort whose day ends at [dayOverAt]; null when that day is already over. */
    fun begin(now: Long, dayOverAt: Long, tun: Tunables): AwayState? =
        if (dayOverAt <= now) null else AwayState(endsAt = dayOverAt, nextAt = now + tun.awayPingIntervalMs)

    /** An end that needs no location: day over or low battery. */
    fun endBefore(s: AwayState, now: Long, battery: Battery?, tun: Tunables): AwayEnd? = when {
        now >= s.endsAt -> AwayEnd.DAY_OVER
        battery != null && !battery.charging && battery.percent <= tun.batteryLowPct -> AwayEnd.LOW_BATTERY
        else -> null
    }

    /** One coarse location arrived (or none, [fix] null) at [now]. */
    fun onLocation(s: AwayState, fix: Fix?, now: Long, battery: Battery?, tun: Tunables): AwayStep {
        endBefore(s, now, battery, tun)?.let { return AwayStep.End(it) }
        val next = s.copy(nextAt = now + tun.awayPingIntervalMs)
        val acc = fix?.acc
        if (fix == null || acc == null || !acc.isFinite() || acc > tun.awayMaxAccuracyM) return AwayStep.Skip(next)
        val spot = s.spot
        val moved = spot == null || distanceM(spot, fix) > tun.awayStillM
        val kept = if (moved) next.copy(spot = fix, spotSince = now) else next
        if (!moved && now - kept.spotSince >= tun.awayStillMin * 60_000) return AwayStep.End(AwayEnd.STILL)
        return AwayStep.Ping(kept.copy(last = fix), fix)
    }

    /**
     * The state an away ping carries: `waiting` while auto start waits,
     * otherwise `stopped` with reason `boundary` (a phone gone Off too).
     */
    fun pingState(tracker: TrackerState): Pair<TrackerState, StopReason?> =
        if (tracker == TrackerState.WAITING) TrackerState.WAITING to null else TrackerState.STOPPED to StopReason.BOUNDARY

    /** Away ends silently once a session rides again. */
    fun endedByRiding(tracker: TrackerState): Boolean = tracker.active

    /** The last sent position, for a waiting or stopped ping the tracker makes meanwhile; null once stale. */
    fun recent(s: AwayState, now: Long, tun: Tunables): Fix? =
        s.last?.takeIf { now - it.t <= tun.awayPingIntervalMs * 2 && now < s.endsAt }
}
