package cc.aaro.corduroy.core

import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow

/**
 * What the machine asks the phone to do. The Android service implements it;
 * unit tests use a fake that records every call.
 */
interface TrackerPorts {
    /** GPS on at [intervalMs], or off. */
    fun gps(on: Boolean, intervalMs: Long)

    /** Arm or disarm the motion sensor (one-shot: re-armed after each paused check). */
    fun motion(armed: Boolean)

    /** Store one fix (always inside boundary plus buffer, never worse than record_max_accuracy_m). */
    fun record(fix: Fix)

    fun live(ping: LivePing)

    /**
     * Send [ping] after every earlier one, then call [then] on the machine's
     * thread once the server answered it or it could not be sent. A ping that
     * can't be sent is dropped, never sent after a later one (contract 0.8.5).
     */
    fun liveThen(ping: LivePing, then: () -> Unit) {
        live(ping)
        then()
    }

    fun event(e: StateEvent)

    /** Local notification that tracking ended (boundary, day over, battery). */
    fun notifyStopped(reason: StopReason, title: String, text: String)

    fun save(s: Session)

    /** Save the session resort (boundary included); null clears it. Written when it is picked or updated. */
    fun saveResort(r: ResortInfo?)

    /** Wake the machine with [TrackerMachine.tick] at this UTC ms even if the phone sleeps. Null cancels. */
    fun wakeAt(t: Long?)

    /** A waiting check began: the moment to pick up new settings (a resort added during the day). */
    fun waitingCheck() {}

    /**
     * Asked when the boundary rule stops a day: true when auto start is on
     * (and not quieted by a STOP today), so the phone waits for the rider to
     * head back up instead of staying stopped. The phone treats that wait as
     * an auto start's: leaving the area around the resort ends it.
     */
    fun waitAfterLeaving(): Boolean = false

    /**
     * Away (contract 0.9.4): the outside rule ended a real session or a
     * drive-by. Keep the group posted on where the phone is until [endsAt]
     * (away_end_after_close_min after [left]'s lifts close), with no track.
     */
    fun awayBegin(endsAt: Long, left: ResortInfo?) {}

    /**
     * Away ends: by the rider ([lastPing] true: one ping without `away`), or silently as a session
     * rides again ([riding]; around town, 0.9.24, ends only then).
     */
    fun awayEnd(lastPing: Boolean, riding: Boolean = false) {}

    /** Waiting ended back at the lodging: maybe only lunch, so watch for the rider heading out again. */
    fun backAtLodging() {}

    /**
     * True while this wait is auto start's (a geofence began it, or the boundary rule after a day
     * with auto start on): leaving the area around every resort ends it. The geofence's own exit
     * can be missed (crossed while still recording, or the fences put back after it), so each
     * waiting check also looks.
     */
    fun waitEndsOnLeaving(): Boolean = false

    /** Lodging (0.9.4): the saved one, if any. */
    fun lodging(): Lodging? = null

    fun saveLodging(l: Lodging) {}

    /** Tracking ended: release GPS, sensors and the foreground service. */
    fun finished()

    fun log(msg: String)
    fun newId(): String
}

/** Everything the tracker needs to survive a restart. Persisted on every change. */
data class Session(
    val state: TrackerState = TrackerState.OFF,
    /** Plain words for the notification: why the last transition happened. */
    val reason: String = "",
    val stopReason: StopReason? = null,
    val since: Long = 0,
    /** When recording at the session resort began (START inside it, or arriving while Waiting); 0 while Waiting. */
    val startedAt: Long = 0,
    /** The session resort, picked at START or on arrival (contract 0.5, 0.8.0); its full record is saved beside the session. */
    val resortId: String? = null,
    val resortName: String = "",
    /** Resort-local ski day this session belongs to, YYYY-MM-DD. */
    val skiDate: String = "",
    val dayOverAt: Long = 0,
    val lowPower: Boolean = false,
    /** Contract 0.9.3: off the ski area itself (in the buffer: the village, the road in), so GPS runs slow. Not saved: the next fix decides. */
    val offArea: Boolean = false,
    /** Last time movement counted (or the start of Riding). */
    val lastMoveAt: Long = 0,
    /** Reference fix for movement; a moved fix replaces it. */
    val ref: Fix? = null,
    /** Good fixes in a row beyond the movement radius from [ref]. */
    val beyond: Int = 0,
    val lastGoodFixAt: Long = 0,
    /** First good fix outside boundary plus buffer, with no good inside fix since. */
    val outsideSince: Long? = null,
    /** A second good outside fix came at least the confirm time after [outsideSince]. */
    val outsideConfirmed: Boolean = false,
    /** Latest recordable fix inside boundary plus buffer. Never a fix from outside. */
    val lastFix: Fix? = null,
    val lastFixAt: Long = 0,
    val lastLiveAt: Long = 0,
    val lastBattery: Int? = null,
    // Paused and waiting checks
    val checking: Boolean = false,
    val checkStartedAt: Long = 0,
    val checkSawGood: Boolean = false,
    /** Good fixes seen in the current check. */
    val checkGoodFixes: Int = 0,
    /** The current (or next) check was started by a motion signal: look longer, keep the next gap short. */
    val checkByMotion: Boolean = false,
    val nextCheckAt: Long = 0,
    val checkGapS: Long = 0,
    val lastCheckEndAt: Long = 0,
    /** The pause came from missing fixes (no good fix for the whole window): checks stay frequent. */
    val pausedNoFix: Boolean = false,
    /** Checks in a row that found no good fix at all. */
    val fixlessChecks: Int = 0,
    /** Barometer reading at the last check (or the pause), hPa. */
    val checkPressure: Double? = null,
    val fault: TrackerFault? = null,
    /** When the phone stopped being able to record ([fault] went from none to one), UTC ms; 0 without a fault. */
    val faultSince: Long = 0,
    /** While Waiting: when waiting gives up with day_over (every resort's day over), UTC ms. */
    val waitEndsAt: Long = 0,
    /**
     * Waiting after leaving a resort (contract 0.9.19): it ends at this time,
     * that resort's lifts close plus wait_after_close_min, if sooner; 0 for none.
     */
    val waitCloseAt: Long = 0,
    /** The current paused check saw a fix farther from the pause spot than that fix's own accuracy (0.9.19). */
    val checkStirred: Boolean = false,
    /**
     * The last resume came from the barometer or steady motion, not a fix
     * (0.9.19): no quick resume again until a fix shows movement.
     */
    val quickResumed: Boolean = false,
    /**
     * Drive-by (contract 0.8.1): this session began from Waiting (or from a
     * rough-fix START, 0.8.5), so leaving before it counts as real waits again.
     */
    val fromWaiting: Boolean = false,
    /** Drive-by: a good inside fix climbed drive_by_climb_m above the session's lowest one. */
    val rodeLift: Boolean = false,
    /** Drive-by: lowest barometer altitude of a good inside fix this session, m. */
    val lowBaroM: Double? = null,
    /** Drive-by: lowest GPS altitude of a good inside fix, used until the phone shows a barometer reading, m. */
    val lowGpsM: Double? = null,
    /**
     * Drive-by dwell (contract 0.8.5): time this session spent Riding or
     * Paused while the outside timer was not running, counted up to [dwellAt], ms.
     */
    val dwellMs: Long = 0,
    val dwellAt: Long = 0,
    /**
     * A rough-fix START (contract 0.8.5) still waiting for the answer to its
     * `waiting` ping: a token for that wait, empty otherwise. Until the
     * answer, no `state` event or live ping goes out.
     */
    val heldStart: String = "",
    /**
     * Start anyway (contract 0.8.1): the rider's local date, YYYY-MM-DD, on
     * which battery_stop_pct is off (the session resort's date while
     * tracking, the phone's otherwise). Carried from session to session.
     */
    val batteryOkDate: String = "",
    /**
     * The phone's local date of the last day a session began riding. Carried
     * from session to session: once the rider has ridden today, a first
     * location outside every resort is where they went after, not where they
     * spent the night, so no lodging is learned from it.
     */
    val rodeDate: String = "",
)

sealed class StartResult {
    data object Started : StartResult()

    /** Contract 0.8.0: away from every open resort. Checks now and then; recording begins on arrival. */
    data object Waiting : StartResult()

    /** START did not go ahead. [reason] is the stop reason the screens show for it (low_battery, day_over), null for others. */
    data class Refused(val why: String, val reason: StopReason? = null) : StartResult()
}

/** The ski day a config describes for a moment in time. */
data class DayPlan(val zone: ZoneId, val close: LocalTime, val skiDay: LocalDate, val dayOverAt: Long)

/**
 * The tracker state machine: Off, Waiting, Riding, Paused, Stopped, following
 * the rules in the contract's `Tunables` description so Android and iPhone
 * match.
 *
 * Single-threaded: call it from one thread only. Every input reads the clock
 * itself, so tests drive it with a fake clock and fake battery.
 */
class TrackerMachine(
    private val clock: Clock,
    private val battery: BatterySource,
    private val ports: TrackerPorts,
) {
    var session: Session = Session()
        private set
    var config: TrackerConfig? = null
        private set

    /** The session resort: governs the outside rule and day over until the session ends. Null while Waiting. */
    var resort: ResortInfo? = null
        private set

    private val t: Tunables get() = config?.tunables ?: Tunables()

    /** Latest barometer reading. Not persisted. */
    private var pressureNow: Double? = null

    /** Barometer readings for the last while (0.9.19). Not persisted. */
    private val trail = MoveRules.PressureTrail()

    /** Riding: recent fixes no worse than record_max_accuracy_m, for drift (0.9.19). Not persisted. */
    private val recent = ArrayDeque<Fix>()

    /** Paused: recent motion signals, for steady motion (0.9.19). Not persisted. */
    private val motionAt = ArrayDeque<Long>()

    /** Riding: the barometer is what counts as movement right now (for the log). */
    private var baroMoving = false

    // ------------------------------------------------------------------ rules

    fun isGood(fix: Fix, tun: Tunables = t) = fix.acc != null && fix.acc <= tun.outsideMinAccuracyM

    private fun recordable(fix: Fix) = fix.acc == null || fix.acc <= t.recordMaxAccuracyM

    /** Meters past the session resort's boundary plus buffer; null without one. */
    private fun pastEdgeM(fix: Fix): Double? = resort?.pastEdgeM(fix.lat, fix.lon)

    /**
     * Resorts whose boundary plus buffer contains [fix], nearest boundary
     * first. A rough fix counts when it is outside by no more than its own
     * accuracy (START); with [strict] only a good fix inside counts
     * (arriving while Waiting).
     */
    private fun resortsAt(cfg: TrackerConfig, fix: Fix, strict: Boolean): List<ResortInfo> {
        val good = isGood(fix, cfg.tunables)
        if (strict && !good) return emptyList()
        return cfg.resorts
            .mapNotNull { r -> r.area?.let { r to it.distanceOutsideM(fix.lat, fix.lon) } }
            .filter { (r, d) -> val past = d - r.bufferM; if (good) past <= 0 else past <= (fix.acc ?: 0.0) }
            .sortedBy { (_, d) -> d }
            .map { it.first }
    }

    /**
     * The resort a fix is at: one whose boundary plus buffer contains it (a
     * rough fix counts when it is outside by no more than its own accuracy);
     * if several do, the one whose boundary is nearest. Null when none does.
     */
    fun pickResort(cfg: TrackerConfig, fix: Fix): ResortInfo? = resortsAt(cfg, fix, strict = false).firstOrNull()

    fun dayPlan(r: ResortInfo, now: Long, tun: Tunables = t): DayPlan? {
        val zone = DayRules.zone(r.timezone) ?: return null
        val close = DayRules.close(r.liftsClose) ?: return null
        val after = tun.dayOverAfterMin
        val day = DayRules.skiDay(now, close, zone, after)
        return DayPlan(zone, close, day, DayRules.dayOverAt(day, close, zone, after))
    }

    /** The day over of the resort that closes last, for the ski day of [at]; null without a readable resort. */
    fun latestDayOver(cfg: TrackerConfig, at: Long): Long? =
        cfg.resorts.filter { it.usable }.mapNotNull { dayPlan(it, at, cfg.tunables)?.dayOverAt }.maxOrNull()

    /**
     * When a wait that began at [since] gives up: once every resort's day
     * over has passed. Without any readable resort (no settings yet), the end
     * of the phone's own day, so a wait never runs on and on.
     */
    private fun waitEnd(cfg: TrackerConfig?, since: Long, closeAt: Long = 0): Long {
        val end = cfg?.let { latestDayOver(it, since) } ?: run {
            val zone = clock.zone()
            DayRules.localDate(since, zone).plusDays(1).atStartOfDay(zone).toInstant().toEpochMilli()
        }
        return if (closeAt > 0) min(end, closeAt) else end
    }

    /**
     * Waiting after leaving the session resort (0.9.19) ends at its lifts
     * close plus wait_after_close_min, on the session's ski day; 0 when that
     * can't be read.
     */
    private fun leftWaitEnd(s: Session, now: Long): Long {
        val r = resort ?: return 0
        val zone = DayRules.zone(r.timezone) ?: return 0
        val close = DayRules.close(r.liftsClose) ?: return 0
        val day = DayRules.parseDate(s.skiDate) ?: DayRules.localDate(now, zone)
        return DayRules.dayOverAt(day, close, zone, t.waitAfterCloseMin)
    }

    private fun phoneDate(now: Long): String = DayRules.localDate(now, clock.zone()).toString()

    /** A resort's calendar date at [now] on its own clock; null when its zone can't be read. */
    private fun resortDate(r: ResortInfo?, now: Long): String? =
        r?.let { DayRules.zone(it.timezone) }?.let { DayRules.localDate(now, it).toString() }

    /**
     * The rider's local date (contract 0.8.1): on the session resort's clock
     * while tracking, on the phone's own otherwise (Waiting, before a
     * session, after one).
     */
    private fun riderDate(now: Long): String {
        if (session.state.active) {
            resortDate(resort, now)?.let { return it }
            // Restored without a readable session resort: its ski day stands in.
            session.skiDate.takeIf { it.isNotEmpty() }?.let { return it }
        }
        return phoneDate(now)
    }

    /** Start anyway is on: chosen on the rider's local day that is still going. */
    private fun batteryOk(now: Long): Boolean = session.batteryOkDate.let { it.isNotEmpty() && it == riderDate(now) }

    /**
     * Start anyway across a change of clock (arriving, leaving, stopping):
     * chosen for the day going on now ([before]), it stays on for that day on
     * the new clock ([after]), even where the two dates differ.
     */
    private fun batteryOkAcross(date: String, before: String, after: String): String =
        if (date.isNotEmpty() && date == before) after else date

    /**
     * Drive-by (contract 0.8.1, 0.8.5): a session counts as real when it began
     * inside a resort, or after its first lift ride, or once it has spent
     * drive_by_dwell_s inside the session resort's boundary plus buffer.
     */
    private fun real(s: Session): Boolean = !s.fromWaiting || s.rodeLift || s.dwellMs >= t.driveByDwellS * 1000

    /** The reading when battery_stop_pct applies: at or below it, not charging, and no Start anyway today. */
    private fun batteryStop(now: Long, tun: Tunables = t): Battery? {
        val b = battery.read() ?: return null
        return b.takeIf { !it.charging && it.percent <= tun.batteryStopPct && !batteryOk(now) }
    }

    private fun speedMove(fix: Fix): Boolean {
        val spd = fix.spd ?: return false
        val sa = fix.spdAcc ?: return false
        val acc = fix.acc ?: return false
        return spd >= t.moveSpeedMps && sa <= spd / 2 && acc <= t.goodFixAccuracyM
    }

    private fun beyondRadius(ref: Fix, fix: Fix) =
        distanceM(ref, fix) > max(t.moveRadiusM, (ref.acc ?: 0.0) + (fix.acc ?: 0.0))

    private fun confirmMs() = min(Rules.OUTSIDE_CONFIRM_MS, t.outsideStopS * 1000 / 2)

    // ------------------------------------------------------------------ START

    /**
     * Why START can't go ahead, decided before looking for the rider, or
     * null. Refused only at or below battery_stop_pct (unless Start anyway is
     * on today) or once every resort's day over has passed. No settings or no
     * maps is no reason: the tracker waits (contract 0.8.0).
     */
    fun startRefusal(cfg: TrackerConfig?, now: Long = clock.now()): StartResult.Refused? {
        batteryStop(now, cfg?.tunables ?: t)?.let {
            return StartResult.Refused("Battery is at ${it.percent}%. Charge it a bit, or start anyway.", StopReason.LOW_BATTERY)
        }
        val last = cfg?.let { latestDayOver(it, now) }
        if (last != null && now >= last) {
            return StartResult.Refused("Lifts are closed everywhere for today. Start works again tomorrow.", StopReason.DAY_OVER)
        }
        return null
    }

    /**
     * Start anyway (contract 0.8.1): battery_stop_pct no longer applies until
     * the rider's local day ends, so later STARTs that day don't ask again.
     * The saver (battery_low_pct) still applies. Nothing new goes on the wire.
     */
    fun allowLowBattery() {
        val day = riderDate(clock.now())
        if (session.batteryOkDate == day) return
        session = session.copy(batteryOkDate = day)
        ports.log("Start anyway: no battery stop for the rest of $day")
        persist()
    }

    /**
     * START tapped. [fix] is a fresh position, or null when none came within
     * start_fix_timeout_s. Inside an open resort it rides; anywhere else
     * (outside every resort, no fix, no settings yet, or only at a resort
     * whose day is over) it waits for one (contract 0.8.0).
     *
     * An [auto] start (contract 0.8.6, a geofence did it, not a tap) inside
     * an open resort counts as begun from Waiting, as a rough-fix START does,
     * so the drive-by rule covers a pass on a nearby road.
     */
    fun start(cfg: TrackerConfig?, fix: Fix?, auto: Boolean = false): StartResult {
        val now = clock.now()
        if (session.state.active) return StartResult.Started
        if (session.state == TrackerState.WAITING) return StartResult.Waiting
        startRefusal(cfg, now)?.let { return refuse(it) }
        if (cfg != null) config = cfg
        if (cfg == null) return enterWaiting(now, "No resort maps yet")
        // GPS didn't answer in time (slow at the lift): keep looking at once rather than waiting_check_s from now.
        if (fix == null) return enterWaiting(now, "Couldn't find your location yet", lookNow = true)
        learnLodging(fix, cfg)
        val here = resortsAt(cfg, fix, strict = false)
        for (r in here) {
            val plan = dayPlan(r, now, cfg.tunables) ?: continue
            if (now < plan.dayOverAt) {
                // 0.8.5: inside only thanks to a rough fix's slack (its center is outside) counts as begun from Waiting.
                val rough = !isGood(fix, cfg.tunables) && (r.pastEdgeM(fix.lat, fix.lon) ?: Double.MAX_VALUE) > 0
                beginRiding(r, plan, fix, now, arrived = false, roughStart = rough || auto, auto = auto)
                return StartResult.Started
            }
        }
        val r = here.firstOrNull() ?: return enterWaiting(now, "Not at a resort yet")
        if (dayPlan(r, now, cfg.tunables) == null) {
            return refuse(StartResult.Refused("Can't read when ${r.name} closes. Ask whoever runs Hesh to check it."))
        }
        return enterWaiting(now, "Lifts are closed at ${r.name}")
    }

    private fun refuse(r: StartResult.Refused): StartResult.Refused {
        ports.log("START refused: ${r.why}")
        return r
    }

    /**
     * Riding at [r]: START inside it, or arriving there while Waiting
     * ([arrived]). A [roughStart] (0.8.5) counts as begun from Waiting too,
     * and the server hears of it as a `waiting` ping first (see [holdStart]).
     */
    private fun beginRiding(r: ResortInfo, plan: DayPlan, fix: Fix, now: Long, arrived: Boolean, roughStart: Boolean = false, auto: Boolean = false) {
        val prev = session
        val okDate = batteryOkAcross(prev.batteryOkDate, riderDate(now), resortDate(r, now) ?: plan.skiDay.toString())
        resort = r
        ports.saveResort(r)
        ports.awayEnd(lastPing = false, riding = true)
        ports.lodging()?.takeIf { !it.rode }?.let { ports.saveLodging(it.copy(rode = true)) }
        val good = isGood(fix)
        val past = r.pastEdgeM(fix.lat, fix.lon) ?: Double.MAX_VALUE
        val b = battery.read()
        val keepIt = past <= 0 && recordable(fix)
        session = Session(
            state = TrackerState.RIDING,
            reason = if (arrived || auto) "Arrived at ${r.name}" else "Started",
            since = now,
            startedAt = now,
            resortId = r.id,
            resortName = r.name,
            skiDate = plan.skiDay.toString(),
            dayOverAt = plan.dayOverAt,
            lowPower = b != null && !b.charging && b.percent <= t.batteryLowPct,
            lastMoveAt = now,
            ref = if (good) fix else null,
            lastGoodFixAt = if (good) now else 0,
            lastFix = if (keepIt) fix else null,
            lastFixAt = if (keepIt) now else 0,
            lastBattery = b?.percent ?: prev.lastBattery,
            // A fault seen while waiting still stands; a fresh START has none yet.
            fault = if (arrived) prev.fault else null,
            faultSince = if (arrived) prev.faultSince else 0,
            fromWaiting = arrived || roughStart,
            dwellAt = now,
            heldStart = if (roughStart) ports.newId() else "",
            batteryOkDate = okDate,
            rodeDate = phoneDate(now),
        )
        if (good && past <= 0) trackClimb(fix)
        val over = DayRules.clockText(plan.dayOverAt, plan.zone)
        ports.log(
            when {
                arrived -> "Reached ${r.name} while waiting; day over at $over"
                auto -> "Auto start at ${r.name}, counted as from waiting; day over at $over"
                roughStart -> "START at ${r.name} on a rough fix (${fix.acc?.toInt()} m), counted as from waiting; day over at $over"
                else -> "START at ${r.name}; day over at $over"
            },
        )
        if (keepIt) ports.record(fix)
        ports.motion(false)
        ports.gps(true, interval())
        if (roughStart) {
            holdStart(now)
            return
        }
        announce()
        sendLive(now, force = true)
        persist()
    }

    /**
     * A rough-fix START (contract 0.8.5) goes on the wire as Waiting first:
     * a `waiting` ping (no fix, no resort, no `state` event). The usual start
     * of riding (its `state` event, then its ping) goes out only once that
     * ping is answered, or dropped because it couldn't be sent ([releaseStart]).
     */
    private fun holdStart(now: Long) {
        val token = session.heldStart
        persist()
        val ping = livePing(now, asState = TrackerState.WAITING)
        if (ping == null) {
            ports.log("Waiting ping skipped: battery level unknown")
            releaseStart(token)
            return
        }
        ports.liveThen(ping) { releaseStart(token) }
    }

    /** The waiting ping of a held START was answered or dropped: the start of riding goes out now. */
    private fun releaseStart(token: String) {
        val s = session
        // Stopped or driven past meanwhile (that cleared it), or a later session's.
        if (token.isEmpty() || s.heldStart != token) return
        session = s.copy(heldStart = "")
        if (s.state.active) {
            ports.log("Waiting ping done: riding at ${s.resortName}")
            // A fault that began meanwhile goes with it, as it would have on its own.
            announce(fault = s.fault)
            sendLive(clock.now(), force = true)
        }
        persist()
    }

    /**
     * Waiting (contract 0.8.0): GPS off but for a check every
     * waiting_check_s, nothing recorded, the outside rule off, pings with no
     * fix and no resort. Only a drive-by ([leftResortId], the resort just
     * left) sends a `state` event, carrying that resort (0.8.3). With
     * [lookNow] (START found no fix) the first check runs at once.
     */
    private fun enterWaiting(now: Long, why: String, leftResortId: String? = null, lookNow: Boolean = false, closeAt: Long = 0): StartResult {
        val prev = session
        val b = battery.read()
        val keepFault = prev.state.running && prev.fault != null
        val okDate = batteryOkAcross(prev.batteryOkDate, riderDate(now), phoneDate(now))
        session = Session(
            state = TrackerState.WAITING,
            reason = why,
            since = now,
            waitEndsAt = waitEnd(config, now, closeAt),
            waitCloseAt = closeAt,
            nextCheckAt = if (lookNow) now else now + t.waitingCheckS * 1000,
            lowPower = b != null && !b.charging && b.percent <= t.batteryLowPct,
            lastBattery = b?.percent ?: prev.lastBattery,
            fault = if (keepFault) prev.fault else null,
            faultSince = if (keepFault) prev.faultSince else 0,
            batteryOkDate = okDate,
            rodeDate = prev.rodeDate,
        )
        // The saved session resort stays on disk for photos still to upload; a new one replaces it on arrival.
        resort = null
        ports.log(
            if (closeAt > 0) "Waiting ($why): a check every ${t.waitingCheckS} s until ${(session.waitEndsAt - now) / 60_000} min from now"
            else "Waiting ($why): a check every ${t.waitingCheckS} s until every resort's day is over",
        )
        ports.gps(false, 0)
        ports.motion(false)
        if (leftResortId != null) announce(resortId = leftResortId)
        sendLive(now, force = true)
        persist()
        return StartResult.Waiting
    }

    // ------------------------------------------------------------------ inputs

    /** STOP, Stop for today, or Cancel while waiting. [byRider] false: auto start's wait ended by leaving the area. */
    fun stopByUser(byRider: Boolean = true) {
        // The tracker's own stopped ping, without `away`, is the last one; nothing running sends its own.
        if (byRider) ports.awayEnd(lastPing = !session.state.running)
        when {
            session.state == TrackerState.WAITING -> stopWaiting(StopReason.USER, byRider = byRider)
            session.state.active -> stop(StopReason.USER)
        }
    }

    fun onFix(fix: Fix) {
        val s0 = session
        if (s0.state == TrackerState.WAITING) {
            waitingFix(fix)
            return
        }
        if (!s0.state.active) return
        if (s0.state == TrackerState.PAUSED && !s0.checking) return
        val now = clock.now()
        // Up to this fix the outside timer is as it was: count that time first.
        addDwell(now)
        val s = session
        fix.p?.let { pressureNow = it }
        val past = pastEdgeM(fix)
        val inside = past != null && past <= 0
        val good = isGood(fix)

        var n = s
        if (good) n = n.copy(lastGoodFixAt = now)
        if (good && past != null) {
            if (!inside) {
                val since = n.outsideSince
                if (since == null) {
                    n = n.copy(outsideSince = now, outsideConfirmed = false)
                    ports.log("Outside the area, ${distanceText(past)} past the edge (acc ${fix.acc?.toInt()} m)")
                } else if (!n.outsideConfirmed && now - since >= confirmMs()) {
                    n = n.copy(outsideConfirmed = true)
                    ports.log("Still outside after ${(now - since) / 1000} s")
                }
            } else if (n.outsideSince != null) {
                n = n.copy(outsideSince = null, outsideConfirmed = false)
                ports.log("Back inside the area")
            }
        }
        session = n
        updateOffArea(fix, past, good)
        if (good && inside) trackClimb(fix)
        if (inside && recordable(fix)) keep(fix, now)
        if (checkStops(now)) return

        if (s.state == TrackerState.PAUSED) {
            checkFix(fix, good, now)
            return
        }
        trackMovement(fix, good, now)
        sendLive(now)
        persistThrottled(now)
    }

    /** Pressure in hPa at [now] by the newest readings' average, else the latest reading. */
    private fun pressureAvg(): Double? = trail.now() ?: pressureNow

    /**
     * Barometer reading in hPa taken at [at], fed while the barometer runs
     * (with GPS, and all through Riding and Paused). Contract 0.9.19: while
     * Riding a change of pressure_move_hpa over move_drift_window_s counts as
     * movement (a gondola with poor fixes); while Paused a change since the
     * last check starts a check at once, and in a young pause resumes Riding.
     */
    fun onPressure(hPa: Double, at: Long = clock.now()) {
        if (!(hPa > 0) || !hPa.isFinite()) return
        pressureNow = hPa
        trail.add(at, hPa)
        val s = session
        val now = clock.now()
        when (s.state) {
            TrackerState.RIDING -> {
                val moved = (trail.change(t.moveDriftWindowS * 1000) ?: 0.0) >= t.pressureMoveHpa
                if (moved != baroMoving) {
                    baroMoving = moved
                    ports.log(if (moved) "Barometer moving: counts as moving" else "Barometer steady")
                }
                if (moved && now > s.lastMoveAt) {
                    session = s.copy(lastMoveAt = now)
                    persistThrottled(now)
                }
            }
            TrackerState.PAUSED -> pausedPressure(now)
            else -> Unit
        }
    }

    /** Paused: the barometer moved since the last check (or the pause). */
    private fun pausedPressure(now: Long) {
        val s = session
        val cur = pressureAvg() ?: return
        val ref = s.checkPressure
        if (ref == null) {
            session = s.copy(checkPressure = cur)
            return
        }
        if (kotlin.math.abs(cur - ref) < t.pressureMoveHpa) return
        if (quickResumeOk(s, now)) {
            quickResume("the barometer moved ${String.format(java.util.Locale.US, "%.1f", cur - ref)} hPa")
            return
        }
        if (s.checking) return
        ports.log("Barometer moved while paused: checking now")
        startCheck(now)
    }

    /** A pause young enough (quick_resume_s) to resume without a fix, and the last resume was not such a one. */
    private fun quickResumeOk(s: Session, now: Long): Boolean =
        s.state == TrackerState.PAUSED && t.quickResumeS > 0 && now - s.since <= t.quickResumeS * 1000 && !s.quickResumed

    private fun quickResume(why: String) {
        ports.log("Quick resume: $why")
        enterRiding("Moving again", quick = true)
    }

    /**
     * A platform motion signal (significant-motion sensor). While Paused it
     * triggers a GPS check and resets the check gap to the minimum; it never
     * resumes Riding by itself. Waiting ignores it: a car is always moving.
     */
    fun onMotion() {
        val s = session
        if (s.state != TrackerState.PAUSED) return
        val now = clock.now()
        // Steady motion (0.9.19): in a young pause, enough signals close together resume Riding.
        motionAt.addLast(now)
        while (motionAt.isNotEmpty() && motionAt.first() < now - t.quickResumeMotionS * 1000) motionAt.removeFirst()
        if (quickResumeOk(s, now) && MoveRules.steadyMotion(motionAt.toList(), now, t.quickResumeMotionN, t.quickResumeMotionS * 1000)) {
            motionAt.clear()
            quickResume("${t.quickResumeMotionN} motion signals in ${t.quickResumeMotionS} s")
            return
        }
        // The gap is left alone (0.9.19): only a check that sees a real move, or the barometer, resets it.
        if (s.checking) {
            session = s.copy(checkByMotion = true)
            return
        }
        ports.log("Motion signal while paused: checking now")
        val earliest = s.lastCheckEndAt + t.pausedCheckMinS * 1000
        if (now >= earliest) {
            session = s.copy(checkByMotion = true)
            startCheck(now)
        } else {
            session = s.copy(checkByMotion = true, nextCheckAt = min(s.nextCheckAt, earliest))
            persist()
        }
    }

    fun onBattery(b: Battery) {
        val s = session
        if (!s.state.running) return
        val now = clock.now()
        if (s.lastBattery != b.percent) session = s.copy(lastBattery = b.percent)
        if (checkStops(now)) return
        val low = !b.charging && b.percent <= t.batteryLowPct
        if (low != session.lowPower) {
            session = session.copy(lowPower = low)
            ports.log(if (low) "Battery ${b.percent}%: saving power, fewer fixes" else "Battery ${b.percent}%: full rate again")
            if (session.state == TrackerState.RIDING) ports.gps(true, interval())
            // Waiting goes by live ping only (contract 0.8.3).
            if (session.state.active) announce()
            sendLive(now, force = true)
            persist()
        }
    }

    /**
     * The phone cannot record right now ([f]), or can again (null). Sends a
     * live ping, and while recording a same-state event, when a fault starts;
     * pings carry it while it lasts, and the first ping without it clears it
     * on the map.
     */
    fun setFault(f: TrackerFault?) {
        val s = session
        if (!s.state.running || s.fault == f) return
        val now = clock.now()
        session = s.copy(fault = f, faultSince = if (f == null) 0 else if (s.fault == null) now else s.faultSince)
        if (f != null) {
            ports.log("Can't record: ${f.wire}")
            // Waiting goes by live ping only (contract 0.8.3).
            if (s.state.active) announce(fault = f)
        } else {
            ports.log("Recording again (${s.fault?.wire} cleared)")
            // The rider may have reached a resort while the phone couldn't look: look now.
            if (s.state == TrackerState.WAITING && !s.checking) session = session.copy(nextCheckAt = now)
        }
        sendLive(now, force = true)
        persist()
    }

    /** Called often while running, and by the wake-up alarm while the phone sleeps. */
    fun tick() {
        val s = session
        if (!s.state.running) return
        val now = clock.now()
        if (checkStops(now)) return
        when (s.state) {
            TrackerState.RIDING -> {
                if (now - s.lastMoveAt >= t.pauseAfterStillS * 1000) {
                    enterPaused(now)
                } else {
                    sendLive(now)
                    schedule()
                }
            }
            TrackerState.PAUSED -> {
                if (s.checking && now - s.checkStartedAt >= t.gpsWindowS * 1000) {
                    endCheck(now)
                } else if (!s.checking && now >= s.nextCheckAt) {
                    startCheck(now)
                } else {
                    schedule()
                }
            }
            TrackerState.WAITING -> {
                if (s.checking && now - s.checkStartedAt >= t.gpsWindowS * 1000) {
                    endWaitingCheck(now, "no good fix at an open resort")
                } else if (!s.checking && now >= s.nextCheckAt) {
                    startWaitingCheck(now)
                } else {
                    schedule()
                }
            }
            else -> Unit
        }
    }

    /**
     * A newer config arrived. Its tunables always apply. While tracking, the
     * session resort is refreshed from it only when it carries that resort
     * with a usable boundary, zone and closing time; otherwise the day keeps
     * the one it started with. While Waiting, it may move when waiting gives up.
     */
    fun updateConfig(cfg: TrackerConfig) {
        val old = config
        config = cfg
        val s = session
        if (s.state == TrackerState.WAITING) {
            val now = clock.now()
            val ends = waitEnd(cfg, s.since, s.waitCloseAt)
            if (ends != s.waitEndsAt) {
                session = s.copy(waitEndsAt = ends)
                ports.log("Waiting gives up ${(ends - now) / 60_000} min from now")
            }
            if (old?.tunables != cfg.tunables && session.checking) ports.gps(true, t.fixIntervalMs)
            persist()
            checkStops(now)
            return
        }
        if (!s.state.active) return
        val now = clock.now()
        val fresh = cfg.resorts.firstOrNull { it.id == s.resortId }
        if (fresh != null && fresh.usable) {
            if (fresh.boundaryJson != resort?.boundaryJson || fresh.liftsClose != resort?.liftsClose ||
                fresh.timezone != resort?.timezone || fresh.bufferM != resort?.bufferM
            ) {
                ports.log("Map of ${fresh.name} updated")
                ports.saveResort(fresh)
            }
            resort = fresh
        } else {
            ports.log("New settings don't carry a usable ${s.resortName}; keeping today's")
        }
        val r = resort
        val zone = r?.let { DayRules.zone(it.timezone) }
        val close = r?.let { DayRules.close(it.liftsClose) }
        val day = DayRules.parseDate(s.skiDate)
        if (zone != null && close != null && day != null) {
            val over = DayRules.dayOverAt(day, close, zone, t.dayOverAfterMin)
            if (over != s.dayOverAt) {
                session = session.copy(dayOverAt = over)
                ports.log("Day over moved to ${DayRules.clockText(over, zone)}")
            }
        }
        if (old?.tunables != cfg.tunables) {
            ports.log("New settings from the server")
            if (session.state == TrackerState.RIDING || session.checking) {
                ports.gps(true, if (session.checking) t.fixIntervalMs else interval())
            }
        }
        persist()
        checkStops(now)
    }

    /**
     * Pick up a saved session after the process or the phone restarted. The
     * session resort comes back from [savedResort] (saved at START), else
     * from [cfg] by id. Without a usable one nothing counts as inside, so
     * nothing is recorded or sent until a config carrying it arrives.
     * [look] false picks it up only to stop it (the phone won't let the
     * tracker see the rider): no GPS, no motion sensor.
     */
    fun restore(cfg: TrackerConfig?, saved: Session, savedResort: ResortInfo? = null, look: Boolean = true) {
        config = cfg
        session = saved
        resort = if (saved.state == TrackerState.WAITING) {
            null
        } else {
            savedResort?.takeIf { it.id == saved.resortId } ?: cfg?.resorts?.firstOrNull { it.id == saved.resortId }
        }
        if (!saved.state.running) return
        val now = clock.now()
        ports.log("Picked up ${saved.state.wire} after a restart")
        if (saved.state == TrackerState.WAITING) {
            if (cfg != null || saved.waitEndsAt <= 0) session = session.copy(waitEndsAt = waitEnd(cfg, saved.since, saved.waitCloseAt))
            if (checkStops(now)) return
            // A check cut short by the restart runs again at once.
            session = session.copy(checking = false, checkSawGood = false, nextCheckAt = if (saved.checking) now else saved.nextCheckAt)
            ports.gps(false, 0)
            ports.motion(false)
            persist()
            return
        }
        if (resort?.usable != true) {
            ports.log("No usable map of ${saved.resortName.ifBlank { "the resort" }}; recording waits for new settings")
        }
        if (checkStops(now)) return
        when (saved.state) {
            TrackerState.RIDING -> {
                // Give GPS a full window to see movement before pausing.
                session = session.copy(lastMoveAt = now, beyond = 0, reason = "Back after a restart")
                ports.motion(false)
                if (look) ports.gps(true, interval())
            }
            TrackerState.PAUSED -> {
                // Look right away: the rider may have moved while the phone was down.
                session = session.copy(checking = false, beyond = 0, nextCheckAt = now)
                ports.gps(false, 0)
                if (look) ports.motion(true)
            }
            else -> Unit
        }
        persist()
        // A START held for its waiting ping (0.8.5): that ping went out or was dropped with the old process.
        if (session.heldStart.isNotEmpty()) releaseStart(session.heldStart)
    }

    // ------------------------------------------------------------------ waiting checks

    /** The best fix of the current waiting check, for its `far` report and lodging (not saved: a check is short). */
    private var checkBest: Fix? = null

    private fun learnLodging(fix: Fix, cfg: TrackerConfig) {
        val cur = ports.lodging()
        val today = phoneDate(clock.now())
        val l = LodgingRules.learn(cur, fix, today, cfg.resorts, cfg.tunables, rodeToday = session.rodeDate == today)
        if (l != null && l != cur) {
            ports.log("Lodging learned for ${l.date}")
            ports.saveLodging(l)
        }
    }

    /** Zones (0.9.4): distances to the nearest resort whose day is not over (and the lodging), never a position. */
    private fun farReport(fix: Fix, now: Long): FarReport? {
        val cfg = config ?: return null
        val open = cfg.resorts.filter { r -> dayPlan(r, now, cfg.tunables)?.let { now < it.dayOverAt } ?: false }
        val best = open.mapNotNull { r -> r.pastEdgeM(fix.lat, fix.lon)?.let { r to it } }.minByOrNull { it.second } ?: return null
        val lodging = ports.lodging()?.let { LodgingRules.distanceM(it, fix) }
        return FarReport(fix.t, best.first.id, best.second.coerceAtLeast(0.0), lodging)
    }

    private fun startWaitingCheck(now: Long) {
        checkBest = null
        session = session.copy(checking = true, checkStartedAt = now, checkSawGood = false, checkGoodFixes = 0)
        ports.log("Waiting check: GPS on for up to ${t.gpsWindowS} s")
        ports.gps(true, t.fixIntervalMs)
        persist()
        ports.waitingCheck()
    }

    /**
     * A fix while Waiting. A good fix (no worse than outside_min_accuracy_m)
     * inside an open resort's boundary plus buffer makes it the session
     * resort and starts riding, in a check or between checks (0.8.5). In a
     * check, a sharp fix anywhere else ends it.
     */
    private fun waitingFix(fix: Fix) {
        val s = session
        val now = clock.now()
        if (checkStops(now)) return
        val good = isGood(fix)
        val cfg = config
        if (good && cfg != null) {
            for (r in resortsAt(cfg, fix, strict = true)) {
                val plan = dayPlan(r, now, cfg.tunables) ?: continue
                if (now < plan.dayOverAt) {
                    beginRiding(r, plan, fix, now, arrived = true)
                    return
                }
            }
        }
        if (!s.checking) return
        if (fix.acc != null && fix.acc.isFinite() && (checkBest?.acc ?: Double.MAX_VALUE) >= fix.acc) checkBest = fix
        if (good) session = s.copy(checkSawGood = true, checkGoodFixes = s.checkGoodFixes + 1)
        val sharp = fix.acc != null && fix.acc <= t.goodFixAccuracyM
        if (sharp) endWaitingCheck(now, "not at an open resort yet") else persistThrottled(now)
    }

    /** A waiting check ended: GPS off until the next one, and a ping so the map knows the phone is alive. */
    private fun endWaitingCheck(now: Long, why: String) {
        val s = session
        val next = max(s.checkStartedAt + t.waitingCheckS * 1000, now + 1000)
        session = s.copy(checking = false, checkSawGood = false, checkGoodFixes = 0, nextCheckAt = next, lastCheckEndAt = now)
        ports.log("Waiting check done: $why; next in ${(next - now) / 1000} s")
        ports.gps(false, 0)
        val best = checkBest?.takeIf { it.acc != null && it.acc <= t.awayMaxAccuracyM }
        checkBest = null
        val cfg = config
        if (best != null && cfg != null) {
            learnLodging(best, cfg)
            val l = ports.lodging()
            // Back where the rider stays after riding today: done for the day (0.9.4).
            if (l != null && l.rode && LodgingRules.isBack(l, best, t)) {
                ports.log("Back at the lodging: waiting ends")
                stopWaiting(StopReason.DAY_OVER, backHome = true)
                return
            }
            // Clear of every resort's geofence by more than the fix's own error: as its exit would, the wait ends.
            if (ports.waitEndsOnLeaving() && AutoStartRules.near(cfg, best.lat, best.lon, slackM = best.acc ?: 0.0) == null) {
                ports.log("Left the area around every resort: waiting ends")
                stopWaiting(StopReason.USER, byRider = false)
                return
            }
        }
        sendLive(now, force = true, far = best?.let { farReport(it, now) })
        persist()
    }

    /**
     * Drive-by (contract 0.8.1, 0.8.3): a session begun from Waiting has its
     * first lift ride once a good fix inside the session resort's boundary
     * plus buffer is at least drive_by_climb_m above the lowest such fix so
     * far. Barometer altitude once the phone shows a reading, else GPS.
     */
    private fun trackClimb(fix: Fix) {
        val s = session
        if (!s.fromWaiting || s.rodeLift) return
        val baro = fix.p?.takeIf { it > 0 && it.isFinite() }?.let(::pressureAltitudeM)
        val gps = fix.alt?.takeIf { it.isFinite() }
        val climb: Double
        if (baro != null) {
            val low = min(s.lowBaroM ?: baro, baro)
            climb = baro - low
            session = s.copy(lowBaroM = low)
        } else if (s.lowBaroM == null && gps != null) {
            val low = min(s.lowGpsM ?: gps, gps)
            climb = gps - low
            session = s.copy(lowGpsM = low)
        } else {
            return
        }
        if (climb >= t.driveByClimbM) {
            session = session.copy(rodeLift = true)
            ports.log("Climbed ${climb.toInt()} m at ${s.resortName}: a lift ride, so leaving ends the day as usual")
            persist()
        }
    }

    /**
     * Drive-by dwell (contract 0.8.5): a session begun from Waiting adds up
     * its time Riding and Paused while the outside timer is not running. Time
     * the phone was down counts too, unless the outside timer was running:
     * a real day lost to a wrong drive-by is worse than a drive-by that ends
     * with a boundary stop.
     */
    private fun addDwell(now: Long) {
        val s = session
        if (!s.state.active || !s.fromWaiting || s.rodeLift) return
        val add = if (s.outsideSince == null && s.dwellAt > 0) max(0L, now - s.dwellAt) else 0L
        val limit = t.driveByDwellS * 1000
        session = s.copy(dwellMs = s.dwellMs + add, dwellAt = now)
        if (s.dwellMs < limit && s.dwellMs + add >= limit) {
            ports.log("${spanText(t.driveByDwellS)} at ${s.resortName}: leaving ends the day as usual")
        }
    }

    // ------------------------------------------------------------------ movement and checks

    private fun trackMovement(fix: Fix, good: Boolean, now: Long) {
        // Rough fixes count too, by their drift over move_drift_window_s (0.9.19).
        if (recordable(fix) && fix.acc != null) {
            recent.addLast(fix)
            while (recent.isNotEmpty() && recent.first().t <= fix.t - t.moveDriftWindowS * 1000) recent.removeFirst()
        }
        val s = session
        val ref = s.ref
        if (good) {
            when {
                ref == null -> session = s.copy(ref = fix, beyond = 0)
                speedMove(fix) -> { moved(fix, now); return }
                beyondRadius(ref, fix) -> {
                    val k = s.beyond + 1
                    if (k >= Rules.MOVE_CONFIRM_FIXES) { moved(fix, now); return }
                    session = s.copy(beyond = k)
                }
                s.beyond != 0 -> session = s.copy(beyond = 0)
            }
        }
        // Only on rough fixes: good ones have the rules above, and drift would hold a stop up by half the window.
        if (good) return
        val d = MoveRules.drift(recent.toList(), t.moveDriftWindowS * 1000, t.moveDriftSigmas, t.moveRadiusM, t.recordMaxAccuracyM)
        if (d != null) {
            if (now - session.lastMoveAt > 10_000) ports.log("Rough fixes drifted ${d.toInt()} m: counts as moving")
            moved(fix, now)
        }
    }

    /** A fix showed movement: it becomes the reference, and a quick resume is confirmed (0.9.19). */
    private fun moved(fix: Fix, now: Long) {
        session = session.copy(ref = fix, beyond = 0, lastMoveAt = now, quickResumed = false)
    }

    private fun startCheck(now: Long) {
        session = session.copy(checking = true, checkStartedAt = now, checkSawGood = false, checkGoodFixes = 0, beyond = 0, checkStirred = false)
        ports.log("Paused check${if (session.checkByMotion) " (motion)" else ""}: GPS on for up to ${t.gpsWindowS} s")
        ports.gps(true, t.fixIntervalMs)
        persist()
    }

    /** A fix during a paused check. Movement against the pause spot resumes Riding. */
    private fun checkFix(fix: Fix, good: Boolean, now: Long) {
        if (!good) {
            persistThrottled(now)
            return
        }
        session = session.copy(checkSawGood = true, checkGoodFixes = session.checkGoodFixes + 1)
        val s = session
        val sharp = fix.acc != null && fix.acc <= t.goodFixAccuracyM
        val spot = s.ref ?: s.lastFix
        if (spot == null) {
            session = s.copy(ref = fix)
            if (sharp) endCheck(now)
            return
        }
        val far = beyondRadius(spot, fix)
        // 0.9.19: farther than the fix's own accuracy is a real move, not fidgeting.
        if (distanceM(spot, fix) > (fix.acc ?: 0.0)) session = session.copy(checkStirred = true)
        val k = if (far) s.beyond + 1 else 0
        if (speedMove(fix) || (sharp && far) || k >= Rules.MOVE_CONFIRM_FIXES) {
            session = session.copy(ref = fix, beyond = 0)
            enterRiding("Moving again")
            return
        }
        session = session.copy(beyond = k)
        // After a motion signal the rider may just be starting off (a car pulling out of its
        // spot): don't settle on the first near fix, give the move a few seconds to show.
        val settled = !s.checkByMotion ||
            (now - s.checkStartedAt >= Rules.MOTION_CHECK_MIN_MS && s.checkGoodFixes >= Rules.MOTION_CHECK_MIN_FIXES)
        if (sharp && settled) endCheck(now) else persistThrottled(now)
    }

    /**
     * A check ended (a sharp fix showed the rider still there, or gps_window_s
     * ran out). The next gap doubles while the rider stays put, up to
     * paused_check_max_s; it stays at the minimum while the pause is not yet
     * confirmed by a fix (a gondola cabin), unless a steady barometer says the
     * phone is not climbing or descending (a lodge).
     */
    private fun endCheck(now: Long) {
        val s = session
        val pNow = pressureAvg()
        val pPrev = s.checkPressure
        val climbing = pNow != null && pPrev != null && abs(pNow - pPrev) >= t.pressureMoveHpa
        val doubled = min(max(s.checkGapS, t.pausedCheckMinS) * 2, t.pausedCheckMaxS)
        // 0.9.19: back to the minimum only for a real move or the barometer; fidgeting keeps doubling.
        val (gap, why) = when {
            climbing -> t.pausedCheckMinS to "the barometer moved, looking again soon"
            s.checkStirred -> t.pausedCheckMinS to "moved a little, looking again soon"
            s.checkSawGood -> doubled to if (s.checkByMotion) "moved in place, still in the same spot" else "still in the same spot"
            // No barometer to tell a gondola from a lodge: stay frequent for a while, then back off
            // so a phone sitting indoors doesn't keep GPS on half the lunch.
            s.pausedNoFix && (pNow == null || pPrev == null) && s.fixlessChecks + 1 <= Rules.FIXLESS_MIN_CHECKS ->
                t.pausedCheckMinS to "no fix yet"
            else -> doubled to "no fix, barometer steady"
        }
        session = s.copy(
            checking = false,
            checkSawGood = false,
            checkByMotion = false,
            checkStirred = false,
            beyond = 0,
            checkGapS = gap,
            nextCheckAt = now + gap * 1000,
            lastCheckEndAt = now,
            pausedNoFix = s.pausedNoFix && !s.checkSawGood,
            fixlessChecks = if (s.checkSawGood) 0 else s.fixlessChecks + 1,
            checkPressure = pNow ?: pPrev,
        )
        ports.log("Paused check done: $why; next in $gap s")
        ports.gps(false, 0)
        ports.motion(true)
        sendLive(now, force = true) // so the map knows the phone is alive
        persist()
    }

    // ------------------------------------------------------------------ transitions

    private fun enterRiding(reason: String, quick: Boolean = false) {
        val now = clock.now()
        recent.clear()
        session = session.copy(
            state = TrackerState.RIDING,
            reason = reason,
            since = now,
            lastMoveAt = now,
            checking = false,
            checkSawGood = false,
            checkStirred = false,
            beyond = 0,
            pausedNoFix = false,
            quickResumed = quick,
        )
        ports.log("Riding: $reason")
        ports.motion(false)
        ports.gps(true, interval())
        announce()
        sendLive(now, force = true)
        persist()
    }

    private fun enterPaused(now: Long) {
        val s = session
        val noFix = now - s.lastGoodFixAt >= t.pauseAfterStillS * 1000
        val span = spanText(t.pauseAfterStillS)
        val reason = if (noFix) {
            "Lost your location for $span. Picks up again when you move."
        } else {
            "No movement for $span. Picks up again when you move."
        }
        session = s.copy(
            state = TrackerState.PAUSED,
            reason = reason,
            since = now,
            checking = false,
            checkSawGood = false,
            beyond = 0,
            pausedNoFix = noFix,
            fixlessChecks = 0,
            checkGapS = t.pausedCheckMinS,
            nextCheckAt = now + t.pausedCheckMinS * 1000,
            lastCheckEndAt = 0,
            checkPressure = pressureAvg(),
            checkStirred = false,
        )
        motionAt.clear()
        baroMoving = false
        ports.log(if (noFix) "Paused: no good fix for ${t.pauseAfterStillS} s" else "Paused: no movement for ${t.pauseAfterStillS} s")
        ports.gps(false, 0)
        ports.motion(true)
        announce()
        sendLive(now, force = true)
        persist()
    }

    /** Drive-by (contract 0.8.1): left the session resort before riding a lift. Wait for the next one. */
    private fun driveBy(now: Long) {
        val s = session
        val place = resort?.name ?: s.resortName.ifBlank { "the resort" }
        ports.log("Left $place before riding a lift: a drive-by, waiting for the next resort")
        awayBegin(s, now)
        val closeAt = leftWaitEnd(s, now)
        if (closeAt in 1..now) {
            ports.log("Left $place after its lifts closed: not waiting for another resort")
            stop(StopReason.DAY_OVER)
            return
        }
        enterWaiting(now, "Drove past $place", leftResortId = s.resortId, closeAt = closeAt)
    }

    /**
     * The boundary rule ended a real day. With auto start on, back to Waiting
     * right after the stop, so riding there again later the same day starts
     * recording by itself (the geofence around the resort won't fire again
     * while the phone is still inside it). Not once every resort's day is over.
     */
    private fun leftResort(now: Long) {
        // 0.9.19: only until the left resort's lifts close, not until every resort's day is over.
        val closeAt = leftWaitEnd(session, now)
        val again = waitEnd(config, now, closeAt) > now && ports.waitAfterLeaving()
        stop(StopReason.BOUNDARY, waitAgain = again)
        if (again) enterWaiting(clock.now(), "Left ${session.reason.removePrefix("You left ")}", closeAt = closeAt)
    }

    private fun awayBegin(s: Session, now: Long) {
        if (s.dayOverAt <= 0) return
        val ends = AwayRules.endsAt(s.dayOverAt, t)
        if (ends > now) ports.awayBegin(ends, resort)
    }

    private fun stop(reason: StopReason, waitAgain: Boolean = false) {
        val now = clock.now()
        val s = session
        // A day-over noticed late is reported at the day-over moment.
        val endedAt = if (reason == StopReason.DAY_OVER && s.dayOverAt in 1 until now) s.dayOverAt else now
        val place = resort?.name ?: s.resortName.ifBlank { "the resort" }
        val pct = battery.read()?.percent ?: s.lastBattery ?: t.batteryStopPct
        val (screen, title, text) = when (reason) {
            StopReason.BOUNDARY -> Triple(
                "You left $place",
                "Recording stopped: you left $place",
                if (waitAgain) "Head back up and Hesh starts again." else "Still skiing? Open Hesh and tap Start.",
            )
            StopReason.DAY_OVER -> Triple(
                "Lifts are closed for today",
                "Recording stopped for today",
                "The lifts closed at $place, so Hesh stopped on its own.",
            )
            StopReason.USER -> Triple("You stopped recording", "", "")
            StopReason.LOW_BATTERY -> Triple(
                "Recording stopped at $pct%",
                "Recording stopped at $pct%",
                "So you still have enough battery to call or text. Charge up and tap Start, or keep going anyway.",
            )
        }
        // A rough-fix START still waiting for its ping's answer (0.8.5): the server knows only that waiting ping.
        val held = s.heldStart.isNotEmpty()
        session = s.copy(
            state = TrackerState.STOPPED,
            stopReason = reason,
            reason = screen,
            since = endedAt,
            checking = false,
            outsideSince = null,
            outsideConfirmed = false,
            fault = null,
            faultSince = 0,
            heldStart = "",
            batteryOkDate = batteryOkAcross(s.batteryOkDate, riderDate(now), phoneDate(now)),
        )
        ports.log("Stopped: ${reason.wire}")
        if (reason == StopReason.BOUNDARY) awayBegin(s, now)
        ports.gps(false, 0)
        ports.motion(false)
        if (!held) announce(at = endedAt)
        sendLive(now, force = true)
        if (reason != StopReason.USER) ports.notifyStopped(reason, title, text)
        ports.save(session)
        ports.wakeAt(null)
        ports.finished()
    }

    /**
     * Waiting ended (Cancel, day over everywhere, battery). Contract 0.8.3:
     * only the stopped live ping goes out, no `state` event. [at] is when it
     * ended: the moment waiting gave up, if the phone only notices later.
     * [byRider] false: Hesh ended it (left the area), though the reason sent is still `user`.
     */
    private fun stopWaiting(reason: StopReason, at: Long = clock.now(), backHome: Boolean = false, byRider: Boolean = true) {
        val now = clock.now()
        val s = session
        val pct = battery.read()?.percent ?: s.lastBattery ?: t.batteryStopPct
        val (screen, title, text) = when (reason) {
            StopReason.DAY_OVER -> Triple(
                "Lifts are closed for today",
                "Lifts are closed for today",
                "Hesh stopped waiting for the mountain.",
            )
            StopReason.LOW_BATTERY -> Triple(
                "Stopped at $pct%",
                "Hesh stopped at $pct%",
                "So you still have enough battery to call or text. Charge up and tap Start, or keep going anyway.",
            )
            else -> Triple(if (byRider) "You stopped" else "Hesh stopped", "", "")
        }
        session = s.copy(
            state = TrackerState.STOPPED,
            stopReason = reason,
            reason = if (backHome) s.reason else screen,
            since = max(min(at, now), s.since),
            checking = false,
            checkSawGood = false,
            fault = null,
            faultSince = 0,
        )
        ports.log("Stopped waiting: ${reason.wire}${if (backHome) ", back home" else ""}")
        ports.gps(false, 0)
        ports.motion(false)
        if (backHome) ports.awayEnd(lastPing = false) // this ping says it
        sendLive(now, force = true, backHome = backHome)
        if (backHome) ports.backAtLodging()
        if (reason != StopReason.USER && !backHome) ports.notifyStopped(reason, title, text)
        ports.save(session)
        ports.wakeAt(null)
        ports.finished()
    }

    /** True when a stop rule fired: the machine is now Stopped, or back to Waiting after a drive-by. */
    private fun checkStops(now: Long): Boolean {
        addDwell(now)
        val s = session
        if (s.state == TrackerState.WAITING) {
            if (s.waitEndsAt > 0 && now >= s.waitEndsAt) {
                stopWaiting(StopReason.DAY_OVER, at = s.waitEndsAt); return true
            }
            if (batteryStop(now) != null) {
                stopWaiting(StopReason.LOW_BATTERY); return true
            }
            return false
        }
        if (!s.state.active) return true
        if (s.dayOverAt > 0 && now >= s.dayOverAt) {
            stop(StopReason.DAY_OVER); return true
        }
        val out = s.outsideSince
        if (out != null && s.outsideConfirmed && now - out >= t.outsideStopS * 1000) {
            when {
                real(s) -> leftResort(now)
                // Nothing to wait with: stop for the battery rather than wait for a moment.
                batteryStop(now) != null -> stop(StopReason.LOW_BATTERY)
                else -> driveBy(now)
            }
            return true
        }
        if (batteryStop(now) != null) {
            stop(StopReason.LOW_BATTERY); return true
        }
        return false
    }

    // ------------------------------------------------------------------ helpers

    /** GPS rate while Riding: slower off the ski area itself (0.9.3) and on low battery; the slower one wins. */
    private fun interval(): Long {
        val base = if (session.offArea) max(t.fixIntervalMs, t.offAreaFixIntervalMs) else t.fixIntervalMs
        return if (session.lowPower) max(base, t.batteryLowFixIntervalMs) else base
    }

    /**
     * Contract 0.9.3: nobody rides in the village, the parking lot or on the
     * road in, all inside the buffer but outside the boundary itself. A good
     * fix clearly off the ski area (past the boundary by more than its own
     * accuracy) slows GPS to off_area_fix_interval_ms; any fix back inside the
     * boundary brings it back to full rate.
     */
    private fun updateOffArea(fix: Fix, past: Double?, good: Boolean) {
        val r = resort ?: return
        if (past == null) return
        val beyondBoundary = past + r.bufferM
        val was = session.offArea
        val off = if (was) beyondBoundary > 0 else good && beyondBoundary > max(fix.acc ?: 0.0, OFF_AREA_MIN_M)
        if (off == was) return
        session = session.copy(offArea = off)
        ports.log(if (off) "Off the ski area, ${distanceText(beyondBoundary)} past its edge: GPS every ${t.offAreaFixIntervalMs / 1000} s" else "Back on the ski area: GPS at full rate")
        if (session.state == TrackerState.RIDING && !session.checking) ports.gps(true, interval())
    }

    private fun keep(fix: Fix, now: Long) {
        // Phones hand the same fix over more than once: one point per fix time.
        val last = session.lastFix
        if (last != null && fix.t <= last.t) return
        ports.record(fix)
        session = session.copy(lastFix = fix, lastFixAt = now)
    }

    private fun announce(at: Long = clock.now(), fault: TrackerFault? = null, resortId: String? = session.resortId) {
        val s = session
        if (s.heldStart.isNotEmpty()) return // 0.8.5: nothing before the held START's waiting ping is answered
        ports.event(
            StateEvent(
                id = ports.newId(),
                t = at,
                state = s.state,
                reason = if (s.state == TrackerState.STOPPED) s.stopReason else null,
                lowPower = s.lowPower,
                fault = fault,
                resortId = resortId,
            ),
        )
    }

    private fun sendLive(now: Long, force: Boolean = false, far: FarReport? = null, backHome: Boolean = false) {
        val s = session
        if (s.heldStart.isNotEmpty()) return // 0.8.5: nothing before the held START's waiting ping is answered
        if (!force && (s.state != TrackerState.RIDING || now - s.lastLiveAt < t.liveIntervalS * 1000)) return
        if (s.state == TrackerState.RIDING && s.lastFix == null) return // contract: riding needs a fix
        val ping = livePing(now)?.copy(far = far, backHome = backHome)
        if (ping == null) {
            ports.log("Live update skipped: battery level unknown")
            return
        }
        ports.live(ping)
        session = s.copy(lastLiveAt = now)
    }

    /**
     * The live ping for the session now, as [asState] (a held START's
     * waiting ping goes out while it rides); null without a battery level,
     * which the contract requires.
     */
    private fun livePing(now: Long, asState: TrackerState = session.state): LivePing? {
        val s = session
        val waiting = asState == TrackerState.WAITING
        // Riding: the latest inside fix. Paused or stopped: only if younger than stale_after_s. Waiting: never one.
        val fix = when {
            waiting -> null
            asState == TrackerState.RIDING -> s.lastFix
            else -> s.lastFix?.takeIf { now - s.lastFixAt <= t.staleAfterS * 1000 }
        }
        val batt = (battery.read()?.percent ?: s.lastBattery)?.coerceIn(0, 100) ?: return null
        return LivePing(
            t = now,
            batt = batt,
            state = asState,
            reason = if (asState == TrackerState.STOPPED) s.stopReason else null,
            lowPower = s.lowPower,
            fix = fix,
            fault = if (s.state.running) s.fault else null,
            resortId = if (waiting) null else s.resortId,
        )
    }

    private var lastSaveAt = 0L

    private fun persist() {
        lastSaveAt = clock.now()
        ports.save(session)
        schedule()
    }

    private fun persistThrottled(now: Long) {
        if (now - lastSaveAt >= 10_000) persist()
    }

    /** Earliest time a rule could fire, so the phone wakes for it; never later than watchdog_s. */
    private fun schedule() {
        val s = session
        if (!s.state.running) {
            ports.wakeAt(null); return
        }
        val now = clock.now()
        val times = mutableListOf(now + t.watchdogS * 1000)
        if (s.state == TrackerState.WAITING) {
            if (s.waitEndsAt > 0) times += s.waitEndsAt
            times += if (s.checking) s.checkStartedAt + t.gpsWindowS * 1000 else s.nextCheckAt
            ports.wakeAt(times.min())
            return
        }
        if (s.dayOverAt > 0) times += s.dayOverAt
        val out = s.outsideSince
        if (out != null && s.outsideConfirmed) times += out + t.outsideStopS * 1000
        when (s.state) {
            TrackerState.RIDING -> {
                times += s.lastMoveAt + t.pauseAfterStillS * 1000
                if (s.lastFix != null) times += s.lastLiveAt + t.liveIntervalS * 1000
            }
            TrackerState.PAUSED -> times += if (s.checking) s.checkStartedAt + t.gpsWindowS * 1000 else s.nextCheckAt
            else -> Unit
        }
        ports.wakeAt(times.min())
    }

    companion object {
        /** A fix counts as off the ski area only past the boundary by at least this much (and its own accuracy). */
        const val OFF_AREA_MIN_M = 25.0

        /** "2 min" for whole minutes, else "45 s". */
        fun spanText(seconds: Long): String = if (seconds % 60 == 0L) "${seconds / 60} min" else "$seconds s"

        fun distanceText(m: Double): String =
            if (m < 1000) "${(m / 10).toInt() * 10 + 10} m" else String.format(java.util.Locale.US, "%.1f km", m / 1000)

        /** Standard atmosphere: altitude in m for a pressure in hPa. Only differences are used, so weather doesn't matter. */
        fun pressureAltitudeM(hPa: Double): Double = 44330.0 * (1.0 - (hPa / 1013.25).pow(1.0 / 5.255))
    }
}
