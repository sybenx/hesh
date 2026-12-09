package cc.aaro.corduroy.core

/**
 * Away (contract 0.9.4): after the outside rule stops a session (drive-bys
 * too), the phone sends a coarse position every away_ping_interval_ms until
 * the left resort's day is over, it stays in one spot for a while, the
 * battery runs low, or the rider stops it. Nothing is recorded.
 * Saved between pings, since the tracker service is usually gone by then.
 */
data class AwayState(
    /** away_end_after_close_min after the left resort's lifts close: away ends here. */
    val endsAt: Long,
    /** When the next coarse location is due. */
    val nextAt: Long,
    /** Where the phone has stayed since [spotSince] (within away_still_m). */
    val spot: Fix? = null,
    val spotSince: Long = 0,
    /** The last position sent, for pings the tracker makes in between. */
    val last: Fix? = null,
    /** The left resort (boundary included) as saved text, to measure how far past it the phone is. */
    val resortJson: String? = null,
    /** The previous usable location, for a speed when the phone gives none. */
    val prev: Fix? = null,
    /** The previous usable location was fast and far (open road). */
    val prevRoad: Boolean = false,
    /** The location stream's current period. */
    val intervalMs: Long = 0,
    /** In the far zone: rough checks and `far` reports, no dot. */
    val far: Boolean = false,
    /** Around town (0.9.24): all day, no end time, never ends by itself. */
    val around: Boolean = false,
    /** Around town: stayed put for around_settle_min, so the stream is off until the phone moves. */
    val settled: Boolean = false,
)

enum class AwayEnd { TIME_UP, STILL, BACK_HOME, LOW_BATTERY }

sealed class AwayStep {
    /** Send a live ping with this position, keep going. */
    data class Ping(val state: AwayState, val at: Fix) : AwayStep()

    /** Far zone: send a live ping with [report] only, keep going at the slow check rate. */
    data class Far(val state: AwayState, val report: FarReport) : AwayStep()

    /** Location too rough: nothing sent, keep going. */
    data class Skip(val state: AwayState) : AwayStep()

    /** Away is over: send one last ping without `away`. */
    data class End(val why: AwayEnd) : AwayStep()
}

object AwayRules {
    /** When away ends for a resort whose day over is [dayOverAt]: away_end_after_close_min after its lifts close. */
    fun endsAt(dayOverAt: Long, tun: Tunables): Long =
        dayOverAt - tun.dayOverAfterMin * 60_000 + tun.awayEndAfterCloseMin * 60_000

    /** Away until [endsAt]; null when that is already past. */
    fun begin(now: Long, endsAt: Long, tun: Tunables, resortJson: String? = null): AwayState? =
        if (endsAt <= now) null else AwayState(
            endsAt = endsAt,
            nextAt = now + tun.awayPingIntervalMs,
            resortJson = resortJson,
            intervalMs = tun.awayPingIntervalMs,
        )

    /** Around town (0.9.24): keeps going all day; a known spot and last position carry over. */
    fun beginAround(now: Long, tun: Tunables, from: AwayState? = null): AwayState = AwayState(
        endsAt = Long.MAX_VALUE,
        nextAt = now,
        spot = from?.spot,
        spotSince = from?.spotSince ?: 0,
        last = from?.last,
        prev = from?.prev,
        intervalMs = tun.aroundIntervalS * 1000,
        around = true,
    )

    /** Around town: battery at or below battery_low_pct and not charging, so no stream, only the heartbeat. */
    fun lowBattery(battery: Battery?, tun: Tunables): Boolean =
        battery != null && !battery.charging && battery.percent <= tun.batteryLowPct

    /** Around town: whether the location stream should run now (moving, battery fine). */
    fun streams(s: AwayState, battery: Battery?, tun: Tunables): Boolean = s.around && !s.settled && !lowBattery(battery, tun)

    /** The resort a position is measured from around town: the nearest one with a boundary. */
    fun nearest(resorts: List<ResortInfo>, fix: Fix): ResortInfo? =
        resorts.mapNotNull { r -> r.pastEdgeM(fix.lat, fix.lon)?.let { r to it } }.minByOrNull { it.second }?.first

    /** An end that needs no location: time up or low battery. Around town has neither. */
    fun endBefore(s: AwayState, now: Long, battery: Battery?, tun: Tunables): AwayEnd? = if (s.around) null else when {
        now >= s.endsAt -> AwayEnd.TIME_UP
        battery != null && !battery.charging && battery.percent <= tun.batteryLowPct -> AwayEnd.LOW_BATTERY
        else -> null
    }

    /** Speed at [fix]: the phone's own, else from the previous location. */
    fun speed(prev: Fix?, fix: Fix): Double? {
        fix.spd?.takeIf { it.isFinite() && it >= 0 }?.let { return it }
        if (prev == null || fix.t <= prev.t) return null
        return distanceM(prev, fix) / ((fix.t - prev.t) / 1000.0)
    }

    /**
     * One coarse location arrived (or none, [fix] null) at [now]. [left] is
     * the left resort; without a usable boundary the distance rules don't apply.
     */
    fun onLocation(
        s: AwayState,
        fix: Fix?,
        now: Long,
        battery: Battery?,
        tun: Tunables,
        left: ResortInfo? = null,
        lodging: Lodging? = null,
    ): AwayStep {
        endBefore(s, now, battery, tun)?.let { return AwayStep.End(it) }
        val acc = fix?.acc
        if (fix == null || acc == null || !acc.isFinite() || acc > tun.awayMaxAccuracyM) {
            return AwayStep.Skip(s.copy(nextAt = now + s.intervalMs.takeIf { it > 0 }.let { it ?: tun.awayPingIntervalMs }))
        }
        if (s.around) return aroundStep(s, fix, now, battery, tun, left, lodging)
        if (LodgingRules.isBack(lodging, fix, tun)) return AwayStep.End(AwayEnd.BACK_HOME)
        val past = left?.pastEdgeM(fix.lat, fix.lon)?.coerceAtLeast(0.0)
        val spot = s.spot
        val moved = spot == null || distanceM(spot, fix) > tun.awayStillM
        if (!moved && now - s.spotSince >= tun.awayStillMin * 60_000) return AwayStep.End(AwayEnd.STILL)
        val stay = if (moved) s.copy(spot = fix, spotSince = now) else s
        if (left != null && past != null && past > tun.awayNearZoneKm * 1000) {
            val every = tun.awayFarCheckS * 1000
            val report = FarReport(fix.t, left.id, past, lodging?.let { LodgingRules.distanceM(it, fix) })
            return AwayStep.Far(
                stay.copy(nextAt = now + every, last = null, prev = fix, prevRoad = false, intervalMs = every, far = true),
                report,
            )
        }
        val v = speed(s.prev, fix)
        val road = v != null && v >= tun.awayRoadSpeedMps && past != null && past > tun.awayNearKm * 1000
        val interval = if (road && s.prevRoad) tun.awayRoadIntervalMs else tun.awayPingIntervalMs
        val kept = stay.copy(
            far = false,
            nextAt = now + interval,
            last = fix,
            prev = fix,
            prevRoad = road,
            intervalMs = interval,
        )
        return AwayStep.Ping(kept, fix)
    }

    /**
     * Around town (0.9.24): a usable location. Moving: a ping at the
     * around_interval_s pace (road and far zone as away). Within
     * around_still_m of one spot for around_settle_min: settled, and the
     * ping is that spot, so a dot in a room doesn't wander. A location
     * farther than max(around_still_m, its accuracy) from the spot is moving.
     */
    private fun aroundStep(s: AwayState, fix: Fix, now: Long, battery: Battery?, tun: Tunables, left: ResortInfo?, lodging: Lodging?): AwayStep {
        val past = left?.pastEdgeM(fix.lat, fix.lon)?.coerceAtLeast(0.0)
        val spot = s.spot
        val moved = spot == null || distanceM(spot, fix) > maxOf(tun.aroundStillM, fix.acc ?: 0.0)
        val stay = if (moved) s.copy(spot = fix, spotSince = now) else s
        val settled = !moved && now - s.spotSince >= tun.aroundSettleMin * 60_000
        val heartbeat = tun.aroundHeartbeatS * 1000
        if (left != null && past != null && past > tun.awayNearZoneKm * 1000) {
            val every = if (settled || lowBattery(battery, tun)) heartbeat else tun.awayFarCheckS * 1000
            val report = FarReport(fix.t, left.id, past, lodging?.let { LodgingRules.distanceM(it, fix) })
            return AwayStep.Far(
                stay.copy(nextAt = now + every, last = null, prev = fix, prevRoad = false, intervalMs = every, far = true, settled = settled),
                report,
            )
        }
        val v = speed(s.prev, fix)
        val road = v != null && v >= tun.awayRoadSpeedMps && past != null && past > tun.awayNearKm * 1000
        val interval = when {
            settled || lowBattery(battery, tun) -> heartbeat
            road && s.prevRoad -> tun.awayRoadIntervalMs
            else -> tun.aroundIntervalS * 1000
        }
        val at = if (settled) stay.spot?.copy(t = fix.t, spd = null) ?: fix else fix
        return AwayStep.Ping(
            stay.copy(far = false, nextAt = now + interval, last = at, prev = fix, prevRoad = road, intervalMs = interval, settled = settled),
            at,
        )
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
    fun recent(s: AwayState, now: Long, tun: Tunables): Fix? {
        val keep = if (s.around) tun.aroundHeartbeatS * 1000 * 2 else maxOf(tun.awayPingIntervalMs, tun.awayRoadIntervalMs) * 2
        return s.last?.takeIf { now - it.t <= keep && now < s.endsAt }
    }
}
