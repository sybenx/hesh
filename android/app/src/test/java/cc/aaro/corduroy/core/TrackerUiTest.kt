package cc.aaro.corduroy.core

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZonedDateTime

/** The bridge's TrackerUiState: what the web draws over the map for each tracker state. */
class TrackerUiTest {
    private val zone = ZoneId.of("America/Denver")
    private fun at(h: Int, m: Int = 0, day: LocalDate = LocalDate.of(2026, 12, 7)) =
        ZonedDateTime.of(day.atTime(h, m), zone).toInstant().toEpochMilli()

    private val now = at(11, 42)

    private fun state(session: Session, f: (TrackerUi.Input) -> TrackerUi.Input = { it }): JSONObject =
        TrackerUi.json(f(TrackerUi.Input(session = session, now = now, zone = zone, battery = Battery(64, false))))

    private val keys = setOf(
        "v", "state", "resort_id", "since_ms", "stop_reason", "stopped_at_ms",
        "battery_pct", "charging", "low_power", "day_ends_at_ms", "setup_needed", "ski_area", "auto_track",
        "alerts_off", "limited", "only_open",
    )

    @Test fun idleWhenNeverStarted() {
        val o = state(Session())
        assertEquals(keys, o.keys().asSequence().toSet())
        assertEquals(1, o.getInt("v"))
        assertEquals("idle", o.getString("state"))
        assertTrue(o.isNull("resort_id") && o.isNull("since_ms") && o.isNull("stop_reason") && o.isNull("stopped_at_ms"))
        assertTrue(o.isNull("day_ends_at_ms"))
        assertEquals(64, o.getInt("battery_pct"))
        assertFalse(o.getBoolean("charging"))
        assertFalse(o.getBoolean("low_power"))
        assertFalse(o.getBoolean("setup_needed"))
        assertTrue(o.isNull("ski_area"))
        assertFalse(o.getBoolean("auto_track"))
        assertFalse(o.getBoolean("alerts_off"))
        assertFalse(o.getBoolean("limited"))
        assertFalse(o.getBoolean("only_open"))
        assertTrue(state(Session()) { it.copy(onlyOpen = true) }.getBoolean("only_open"))
    }

    @Test fun offersTheSkiAreaAndSaysWhetherAutoStartIsOn() {
        val o = state(Session()) { it.copy(skiArea = "osm-powder" to "Powder Mountain", autoTrack = true) }
        assertEquals("osm-powder", o.getJSONObject("ski_area").getString("id"))
        assertEquals("Powder Mountain", o.getJSONObject("ski_area").getString("name"))
        assertTrue(o.getBoolean("auto_track"))
    }

    @Test fun startingShowsAsWaiting() {
        val o = state(Session()) { it.copy(starting = true, startingSince = at(11, 41)) }
        assertEquals("waiting", o.getString("state"))
        assertEquals(at(11, 41), o.getLong("since_ms"))
        assertTrue(o.isNull("resort_id"))
    }

    @Test fun waiting() {
        val s = Session(state = TrackerState.WAITING, since = at(8, 31), waitEndsAt = at(17, 30), lowPower = true)
        val o = state(s)
        assertEquals("waiting", o.getString("state"))
        assertEquals(at(8, 31), o.getLong("since_ms"))
        assertEquals(at(17, 30), o.getLong("day_ends_at_ms"))
        assertTrue(o.isNull("resort_id"))
        assertTrue(o.isNull("stop_reason"))
        assertTrue(o.getBoolean("low_power"))
    }

    @Test fun recordingAndPaused() {
        val s = Session(
            state = TrackerState.RIDING, since = at(10), startedAt = at(8, 31), resortId = "vail", dayOverAt = at(17, 30),
        )
        val o = state(s)
        assertEquals("recording", o.getString("state"))
        assertEquals("vail", o.getString("resort_id"))
        assertEquals("since the session began, not the last resume", at(8, 31), o.getLong("since_ms"))
        assertEquals(at(17, 30), o.getLong("day_ends_at_ms"))
        assertEquals("paused", state(s.copy(state = TrackerState.PAUSED)).getString("state"))
    }

    @Test fun stoppedTodayKeepsItsReasonAndTime() {
        val s = Session(
            state = TrackerState.STOPPED, stopReason = StopReason.DAY_OVER, since = at(17, 30), startedAt = at(8, 31), resortId = "vail",
        )
        val o = TrackerUi.json(TrackerUi.Input(s, now = at(18), zone = zone))
        assertEquals("stopped", o.getString("state"))
        assertEquals("day_over", o.getString("stop_reason"))
        assertEquals(at(17, 30), o.getLong("stopped_at_ms"))
        assertEquals(at(8, 31), o.getLong("since_ms"))
        assertEquals("vail", o.getString("resort_id"))
        assertTrue(o.isNull("day_ends_at_ms"))
        assertFalse(o.getBoolean("low_power"))
        // The next morning it is just idle.
        val next = TrackerUi.json(TrackerUi.Input(s, now = at(8, 0, LocalDate.of(2026, 12, 8)), zone = zone))
        assertEquals("idle", next.getString("state"))
        assertTrue(next.isNull("stop_reason"))
    }

    @Test fun aStopFromWaitingHasNoStartOrResort() {
        val s = Session(state = TrackerState.STOPPED, stopReason = StopReason.USER, since = at(9))
        val o = state(s)
        assertEquals("stopped", o.getString("state"))
        assertEquals("user", o.getString("stop_reason"))
        assertTrue(o.isNull("since_ms"))
        assertTrue(o.isNull("resort_id"))
    }

    @Test fun aRefusedStartShowsAsStoppedWithItsReason() {
        val o = state(Session()) { it.copy(refusal = StopReason.LOW_BATTERY, refusedAt = at(11, 40), battery = Battery(9, false)) }
        assertEquals("stopped", o.getString("state"))
        assertEquals("low_battery", o.getString("stop_reason"))
        assertEquals(at(11, 40), o.getLong("stopped_at_ms"))
        assertEquals(9, o.getInt("battery_pct"))
        // A refusal from yesterday is forgotten.
        val old = state(Session()) { it.copy(refusal = StopReason.DAY_OVER, refusedAt = at(18, 0, LocalDate.of(2026, 12, 6))) }
        assertEquals("idle", old.getString("state"))
        // A running session always wins.
        val running = state(Session(state = TrackerState.WAITING, since = at(11))) { it.copy(refusal = StopReason.LOW_BATTERY, refusedAt = at(10)) }
        assertEquals("waiting", running.getString("state"))
    }

    @Test fun locationOffWhileRunningIsAStopTheRiderCanUndo() {
        val s = Session(
            state = TrackerState.RIDING, startedAt = at(8, 31), since = at(8, 31), resortId = "vail", dayOverAt = at(17, 30),
            fault = TrackerFault.LOCATION_OFF, faultSince = at(13, 12),
        )
        val o = state(s) { it.copy(locationOn = false) }
        assertEquals("stopped", o.getString("state"))
        assertEquals("location_off", o.getString("stop_reason"))
        assertEquals("when the dot stopped", at(13, 12), o.getLong("stopped_at_ms"))
        assertEquals("vail", o.getString("resort_id"))
        // Without a fault time (the tracker wasn't running to see it), the last sign of life.
        val o2 = state(s.copy(fault = null, faultSince = 0)) { it.copy(locationOn = false, lastAliveAt = at(12, 58)) }
        assertEquals(at(12, 58), o2.getLong("stopped_at_ms"))
        // Precise location taken away counts the same.
        assertEquals("location_off", state(s.copy(fault = null, faultSince = 0)) { it.copy(fineLocation = false) }.getString("stop_reason"))
        // While waiting too.
        val w = state(Session(state = TrackerState.WAITING, since = at(9), waitEndsAt = at(17, 30))) { it.copy(locationOn = false) }
        assertEquals("location_off", w.getString("stop_reason"))
        assertEquals(at(9), w.getLong("stopped_at_ms"))
        // A stopped session doesn't care about the location setting.
        assertEquals("idle", state(Session()) { it.copy(locationOn = false) }.getString("state"))
    }

    @Test fun batteryChargingAndSetup() {
        val o = state(Session()) { it.copy(battery = Battery(100, true), setupNeeded = true) }
        assertEquals(100, o.getInt("battery_pct"))
        assertTrue(o.getBoolean("charging"))
        assertTrue(o.getBoolean("setup_needed"))
        val unknown = state(Session()) { it.copy(battery = null) }
        assertTrue(unknown.isNull("battery_pct"))
        assertFalse(unknown.getBoolean("charging"))
    }
}
