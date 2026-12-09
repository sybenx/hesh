package cc.aaro.corduroy.core

/**
 * Pure Kotlin model of the tracker. Nothing in `core` touches Android, so the
 * whole state machine runs in plain JVM unit tests with a fake clock.
 * Rules follow the `Tunables` description in contract 0.8.2.
 */

enum class TrackerState(val wire: String?) {
    /** Never started, or a fresh install. A phone in Off sends nothing. */
    OFF(null),
    RIDING("riding"),
    PAUSED("paused"),
    STOPPED("stopped"),

    /** Contract 0.8.0: START away from every resort. A GPS check now and then; riding begins on arrival. */
    WAITING("waiting");

    /** Recording at a resort (Riding or Paused): the session resort, its outside rule and day over apply. */
    val active: Boolean get() = this == RIDING || this == PAUSED

    /** The tracker runs (foreground service, wake-up alarm, watchdog): recording or waiting. */
    val running: Boolean get() = active || this == WAITING
}

enum class StopReason(val wire: String) {
    BOUNDARY("boundary"),
    DAY_OVER("day_over"),
    USER("user"),
    LOW_BATTERY("low_battery");

    companion object {
        fun fromWire(s: String?): StopReason? = entries.firstOrNull { it.wire == s }
    }
}

/** Contract `TrackerFault`: the phone cannot record right now although the rider did not stop. */
enum class TrackerFault(val wire: String) {
    LOCATION_OFF("location_off"),
    NO_PERMISSION("no_permission"),
    APPROXIMATE_LOCATION("approximate_location"),
    BACKGROUND_RESTRICTED("background_restricted"),
    RESTART_BLOCKED("restart_blocked"),
    APP_CLOSED("app_closed");

    companion object {
        fun fromWire(s: String?): TrackerFault? = entries.firstOrNull { it.wire == s }
    }
}

/** One location fix. `t` is UTC ms. Optional values are null when the phone has none. */
data class Fix(
    val t: Long,
    val lat: Double,
    val lon: Double,
    val alt: Double? = null,
    val spd: Double? = null,
    val acc: Double? = null,
    /** Barometric pressure in hPa, when the phone has a barometer. */
    val p: Double? = null,
    /** Speed accuracy in m/s, when the phone reports it. Used locally, never sent. */
    val spdAcc: Double? = null,
)

/**
 * Every timing and threshold the tracker uses, from `/api/tracker/config`.
 * Defaults are the contract's defaults, used only when the server leaves an
 * optional one out (or before the first config arrives).
 */
data class Tunables(
    val fixIntervalMs: Long = 1000,
    val pauseAfterStillS: Long = 120,
    val outsideStopS: Long = 300,
    val outsideMinAccuracyM: Double = 50.0,
    val dayOverAfterMin: Long = 90,
    val liveIntervalS: Long = 45,
    val staleAfterS: Long = 180,
    val batteryLowPct: Int = 20,
    val batteryLowFixIntervalMs: Long = 30000,
    /** Contract 0.9.3: GPS rate while Riding in the buffer but off the ski area itself (the village, the road in). */
    val offAreaFixIntervalMs: Long = 30000,
    val batteryStopPct: Int = 10,
    val jumpMinAirtimeMs: Long = 250,
    val jumpFreefallG: Double = 0.35,
    val jumpContactG: Double = 0.6,
    val jumpMaxAirtimeMs: Long = 4000,
    /** Contract 0.9.7: jumps count from this speed (board hops at walking pace); was moveSpeedMps. */
    val jumpMinSpeedMps: Double = 0.5,
    /** Contract 0.9.7: below moveSpeedMps, airs this long count (a board hop is a short air). */
    val hopMinAirtimeMs: Long = 150,
    val batchMaxPoints: Int = 3600,
    val maxChunkBytes: Long = 8388608,
    val moveRadiusM: Double = 30.0,
    val moveSpeedMps: Double = 1.5,
    val goodFixAccuracyM: Double = 20.0,
    val recordMaxAccuracyM: Double = 100.0,
    val pausedCheckMinS: Long = 30,
    val pausedCheckMaxS: Long = 300,
    val gpsWindowS: Long = 30,
    val startFixTimeoutS: Long = 20,
    /** Contract 0.8.0: while Waiting, one GPS check this often. */
    val waitingCheckS: Long = 300,
    /** Contract 0.8.1: a climb this far above the session's lowest inside fix is its first lift ride. */
    val driveByClimbM: Double = 100.0,
    /** Contract 0.8.5: this long inside the session resort (Riding and Paused added up) and a session begun from Waiting is no drive-by. */
    val driveByDwellS: Long = 900,
    /** Auto start (contract 0.8.6): how far past boundary plus buffer each resort's geofence reaches, m. */
    val autoStartMarginM: Double = 3000.0,
    /** Auto start all day (contract 0.9.1): no auto start before this, minutes after midnight on the resort's clock. */
    val autoStartFromMin: Int = 420,
    /** Contract 0.9.1: how far a phone held by the hours rule must move before auto start runs, m. */
    val autoStartMoveM: Double = 150.0,
    val watchdogS: Long = 600,
    /** Away (contract 0.9.4): coarse location stream rate, and a live ping per location, after leaving the ski area. */
    val awayPingIntervalMs: Long = 10000,
    /** Away: a coarser location is not sent, m. */
    val awayMaxAccuracyM: Double = 2000.0,
    /** Away: staying within this distance of one spot... */
    val awayStillM: Double = 400.0,
    /** ...for this many minutes ends away pings. */
    val awayStillMin: Long = 15,
    /** Zones (0.9.4): past boundary plus buffer up to this far, the away dot; beyond it, only `far` reports, km. */
    val awayNearZoneKm: Double = 12.0,
    /** Zones: one rough location and `far` report this often while away in the far zone. */
    val awayFarCheckS: Long = 420,
    /** Lodging (0.9.4): this close to the lodging counts as back, m. */
    val lodgingRadiusM: Double = 250.0,
    /** Away: ends this many minutes after the left resort's lifts close. */
    val awayEndAfterCloseMin: Long = 60,
    /** Away: ping period on open road. */
    val awayRoadIntervalMs: Long = 60000,
    /** Away: at or above this speed on the last two locations counts as open road, m/s. */
    val awayRoadSpeedMps: Double = 20.0,
    /** Away: within this far past boundary plus buffer, always the fast pace, km. */
    val awayNearKm: Double = 3.0,
    /** Around town (0.9.23): one location and ping this often while moving in the near zone, s. */
    val aroundIntervalS: Long = 45,
    /** Around town: staying within this distance of one spot... m. */
    val aroundStillM: Double = 100.0,
    /** Around town: ...for this many minutes is settled: no stream until the phone moves. */
    val aroundSettleMin: Long = 5,
    /** Around town: while settled or on low battery, one check and ping this often, s. */
    val aroundHeartbeatS: Long = 900,
    /** Contract 0.9.15: a barometer reading older than this is not sent on a live ping, s. */
    val heightRecentS: Long = 420,
    /** Movement (0.9.19): rough fixes and the barometer are judged over this long, s. */
    val moveDriftWindowS: Long = 60,
    /** Movement (0.9.19): rough fixes moved when their two averages are this many standard errors apart. */
    val moveDriftSigmas: Double = 2.0,
    /** Movement and paused checks (0.9.19): a barometer change this big counts as moving, hPa. */
    val pressureMoveHpa: Double = 0.4,
    /** Paused checks (0.9.19): this young a pause resumes Riding at once on a barometer change or steady motion, s; 0 off. */
    val quickResumeS: Long = 600,
    /** Paused checks (0.9.19): this many motion signals... */
    val quickResumeMotionN: Int = 3,
    /** ...within this many seconds count as steady motion. */
    val quickResumeMotionS: Long = 120,
    /** Auto start all day (0.9.19): waiting after leaving a resort ends this long after its lifts close, min. */
    val waitAfterCloseMin: Long = 0,
    /** Raw motion (contract 0.9.16); null when the server sends none, and then nothing is recorded. */
    val motion: MotionSettings? = null,
)

/**
 * Android-side constants that are not tunables yet (see CONTRACT-REQUESTS.md).
 * Kept in one place so they are easy to find and to promote to the contract.
 */
object Rules {
    /** Movement by distance needs this many good fixes in a row beyond the radius (review fix: indoor wander). */
    const val MOVE_CONFIRM_FIXES = 3

    /** Without a barometer, a fixless pause checks at the minimum gap at most this many times, then backs off. */
    const val FIXLESS_MIN_CHECKS = 10

    /** A check started by a motion signal ends on a near fix only after this long... */
    const val MOTION_CHECK_MIN_MS = 10_000L

    /** ...and this many good fixes, so a car pulling out of its spot shows its move. */
    const val MOTION_CHECK_MIN_FIXES = 3

    /** An outside timer stops tracking only after a second good outside fix this long after the first (capped at half of outside_stop_s). */
    const val OUTSIDE_CONFIRM_MS = 60_000L
}

/**
 * One resort the server has a map for (contract `TrackerResort`). START picks
 * the one the rider is in; it then governs the whole session.
 */
data class ResortInfo(
    val id: String,
    val name: String,
    /** IANA zone of the resort. */
    val timezone: String,
    /** HH:MM, resort local time. */
    val liftsClose: String,
    val bufferM: Double,
    /** The boundary as GeoJSON text, so the session resort can be saved as is. */
    val boundaryJson: String,
    /** Parsed [boundaryJson]; null when it can't be read. */
    val area: Area?,
    /** The resort's own run and lift status page (contract 0.7.0), if set. */
    val statusUrl: String? = null,
) {
    /** Meters past boundary plus buffer (0 or less means inside); null without a usable boundary. */
    fun pastEdgeM(lat: Double, lon: Double): Double? = area?.let { it.distanceOutsideM(lat, lon) - bufferM }

    /** A boundary, a zone and a closing time that can all be read. */
    val usable: Boolean get() = area != null && DayRules.zone(timezone) != null && DayRules.close(liftsClose) != null
}

data class TrackerConfig(
    val riderId: String,
    val serverTime: Long,
    /** Every resort with a map. The `trip` the server may add is informational and not read. */
    val resorts: List<ResortInfo>,
    val tunables: Tunables,
)

/** A live ping as the contract's `LivePing`. */
data class LivePing(
    val t: Long,
    val batt: Int,
    val state: TrackerState,
    val reason: StopReason?,
    val lowPower: Boolean,
    val fix: Fix?,
    val fault: TrackerFault? = null,
    /** The session resort (contract 0.5). */
    val resortId: String? = null,
    /** Away (contract 0.9.4): where the phone is after leaving the ski area. Never with [fix]. */
    val away: Fix? = null,
    /** Zones (0.9.4): straight-line distances far from the ski area. Never with [away] or [fix]. */
    val far: FarReport? = null,
    /** Lodging (0.9.4): this ping ends away or Waiting because the phone is back where the rider stays. */
    val backHome: Boolean = false,
    /** Contract 0.9.15: the barometer's latest reading, set by [withPressure]. */
    val pressure: PressureReading? = null,
) {
    /**
     * The barometer's latest reading on this ping (contract 0.9.15): only while riding or paused,
     * only when it is at most [recentS] old, with or without a fix. Indoors there is often no fix.
     */
    fun withPressure(reading: PressureReading?, recentS: Long, now: Long): LivePing {
        val r = reading ?: return this
        if (state != TrackerState.RIDING && state != TrackerState.PAUSED) return this
        if (!r.p.isFinite() || r.p < 250 || r.p > 1100) return this
        if (r.t > now + 60_000 || now - r.t > recentS * 1000) return this
        return copy(pressure = r)
    }
}

/** Contract `PressureReading` (0.9.15): a barometer reading, hPa, at UTC ms [t]. */
data class PressureReading(val t: Long, val p: Double)

/** Contract `FarReport`: distances only, never a position. */
data class FarReport(val t: Long, val resortId: String, val resortM: Double, val lodgingM: Double? = null)

/** Lodging (0.9.4): where the rider is staying; [date] the phone-local day it was learned. [rode]: a session rode since. */
data class Lodging(val lat: Double, val lon: Double, val date: String, val rode: Boolean = false)

/** A `state` event as the contract's `EventIn`. */
data class StateEvent(
    val id: String,
    val t: Long,
    val state: TrackerState,
    val reason: StopReason?,
    val lowPower: Boolean,
    val fault: TrackerFault? = null,
    /** The session resort (contract 0.5). */
    val resortId: String? = null,
)

data class Battery(val percent: Int, val charging: Boolean)

interface Clock {
    fun now(): Long

    /** The phone's own zone: the rider's local day while no resort says otherwise (Start anyway). */
    fun zone(): java.time.ZoneId = java.time.ZoneId.systemDefault()
}

object SystemClock : Clock {
    override fun now(): Long = System.currentTimeMillis()
}

interface BatterySource {
    /** Latest reading, or null when unknown. */
    fun read(): Battery?
}
