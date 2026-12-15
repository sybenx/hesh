package cc.aaro.corduroy.core

import org.json.JSONObject
import java.time.ZoneId

/**
 * The recording state the web draws over the map: the bridge's
 * `trackerState()`, also pushed to `window.Corduroy.onTrackerState(json)`.
 * Pure, so every mapping is unit tested. Every key is always present (null
 * when it has no value).
 */
object TrackerUi {
    data class Input(
        val session: Session,
        val now: Long,
        /** The phone's zone: a stop from an earlier day shows as idle. */
        val zone: ZoneId,
        /** START tapped and still finding where the rider is. */
        val starting: Boolean = false,
        val startingSince: Long = 0,
        /** The last START was refused for this reason (low_battery, day_over) at [refusedAt]. */
        val refusal: StopReason? = null,
        val refusedAt: Long = 0,
        val battery: Battery? = null,
        /** The phone's location setting is on. */
        val locationOn: Boolean = true,
        /** Hesh may use precise location. */
        val fineLocation: Boolean = true,
        val setupNeeded: Boolean = false,
        /** Last time the running tracker showed it was alive. */
        val lastAliveAt: Long = 0,
        /** A ski area the phone is at with no resort yet, as id to name: the map offers "At <name>?" (0.9.0). */
        val skiArea: Pair<String, String>? = null,
        /** Recording will start by itself on reaching a mountain: auto start on, allowed, and not quieted by a STOP today (0.8.6). */
        val autoTrack: Boolean = false,
        /** Hesh may not show notifications, so a stop or a problem reaches the rider only here. */
        val alertsOff: Boolean = false,
        /** The phone limits Hesh in the background (battery optimization or restricted). */
        val limited: Boolean = false,
        /** Location works only while Hesh is on screen, so it can't start by itself. */
        val onlyOpen: Boolean = false,
    )

    private data class Shown(
        val state: String,
        val resortId: String? = null,
        val since: Long? = null,
        val stopReason: String? = null,
        val stoppedAt: Long? = null,
        val dayEndsAt: Long? = null,
    )

    fun json(i: Input): JSONObject {
        val s = i.session
        val shown = shown(i)
        val b = i.battery
        return JSONObject().apply {
            put("v", 1)
            put("state", shown.state)
            put("resort_id", shown.resortId ?: JSONObject.NULL)
            put("since_ms", shown.since ?: JSONObject.NULL)
            put("stop_reason", shown.stopReason ?: JSONObject.NULL)
            put("stopped_at_ms", shown.stoppedAt ?: JSONObject.NULL)
            put("battery_pct", b?.percent?.coerceIn(0, 100) ?: s.lastBattery?.coerceIn(0, 100) ?: JSONObject.NULL)
            put("charging", b?.charging ?: false)
            put("low_power", s.state.running && s.lowPower)
            put("day_ends_at_ms", shown.dayEndsAt ?: JSONObject.NULL)
            put("setup_needed", i.setupNeeded)
            put("ski_area", i.skiArea?.let { (id, name) -> JSONObject().put("id", id).put("name", name) } ?: JSONObject.NULL)
            put("auto_track", i.autoTrack)
            put("alerts_off", i.alertsOff)
            put("limited", i.limited)
            put("only_open", i.onlyOpen)
        }
    }

    private fun shown(i: Input): Shown {
        val s = i.session
        if (s.state.running) {
            val start = if (s.state == TrackerState.WAITING) s.since else s.startedAt.takeIf { it > 0 } ?: s.since
            val resortId = if (s.state == TrackerState.WAITING) null else s.resortId
            val ends = (if (s.state == TrackerState.WAITING) s.waitEndsAt else s.dayOverAt).takeIf { it > 0 }
            val cantLook = !i.locationOn || !i.fineLocation || s.fault == TrackerFault.LOCATION_OFF
            if (cantLook) {
                // When the dot stopped: the fault's start, else the last sign of life, else the start.
                val at = s.faultSince.takeIf { it > 0 } ?: i.lastAliveAt.takeIf { it >= start } ?: start
                return Shown("stopped", resortId, start, "location_off", at, ends)
            }
            return when (s.state) {
                TrackerState.WAITING -> Shown("waiting", null, start, dayEndsAt = ends)
                TrackerState.PAUSED -> Shown("paused", resortId, start, dayEndsAt = ends)
                else -> Shown("recording", resortId, start, dayEndsAt = ends)
            }
        }
        if (i.starting) return Shown("waiting", since = i.startingSince.takeIf { it > 0 } ?: i.now)
        val today = DayRules.localDate(i.now, i.zone)
        if (i.refusal != null && i.refusedAt > 0 && DayRules.localDate(i.refusedAt, i.zone) == today) {
            return Shown("stopped", stopReason = i.refusal.wire, stoppedAt = i.refusedAt)
        }
        if (s.state == TrackerState.STOPPED && s.since > 0 && DayRules.localDate(s.since, i.zone) == today) {
            return Shown(
                "stopped",
                resortId = s.resortId,
                since = s.startedAt.takeIf { it > 0 },
                stopReason = (s.stopReason ?: StopReason.USER).wire,
                stoppedAt = s.since,
            )
        }
        return Shown("idle")
    }
}
