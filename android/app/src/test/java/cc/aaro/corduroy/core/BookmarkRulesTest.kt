package cc.aaro.corduroy.core

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZonedDateTime

/** Bookmarks (contract 0.9.13): the queued event, the map's answer, and when the notification has the button. */
class BookmarkRulesTest {
    private val zone = ZoneId.of("America/Denver")
    private fun at(h: Int, m: Int = 0, day: LocalDate = LocalDate.of(2026, 12, 7)) =
        ZonedDateTime.of(day.atTime(h, m), zone).toInstant().toEpochMilli()

    private val id = "4f0e9c2a-77aa-4b1e-9d0c-0123456789ab"
    private val now = at(11, 42)

    @Test fun eventIsAnEventInWithNoPosition() {
        val o = BookmarkRules.event(id, now, "vail")
        assertEquals(setOf("id", "t", "type", "resort_id"), o.keys().asSequence().toSet())
        assertEquals(id, o.getString("id"))
        assertEquals(now, o.getLong("t"))
        assertEquals("bookmark", o.getString("type"))
        assertEquals("vail", o.getString("resort_id"))
    }

    @Test fun eventLeavesOutAnUnknownResort() {
        val o = BookmarkRules.event(id, now, null)
        assertEquals(setOf("id", "t", "type"), o.keys().asSequence().toSet())
        // Round trip as it sits in the queue.
        assertEquals("bookmark", JSONObject(o.toString()).getString("type"))
    }

    @Test fun replyIsIdAndTime() {
        val o = JSONObject(BookmarkRules.reply(id, now))
        assertEquals(setOf("id", "t"), o.keys().asSequence().toSet())
        assertEquals(id, o.getString("id"))
        assertEquals(now, o.getLong("t"))
    }

    @Test fun resortIsTheOneBeingRecordedAt() {
        val riding = Session(state = TrackerState.RIDING, resortId = "vail", skiDate = "2026-12-07")
        assertEquals("vail", BookmarkRules.resortFor(riding, now, zone))
        assertEquals("vail", BookmarkRules.resortFor(riding.copy(state = TrackerState.PAUSED), now, zone))
    }

    @Test fun afterAStopTheSameDayStillKnowsTheResort() {
        val stopped = Session(state = TrackerState.STOPPED, resortId = "vail", skiDate = "2026-12-07")
        assertEquals("vail", BookmarkRules.resortFor(stopped, at(19), zone))
        assertNull("yesterday's resort is not sent", BookmarkRules.resortFor(stopped, at(9, day = LocalDate.of(2026, 12, 8)), zone))
        assertNull(BookmarkRules.resortFor(stopped.copy(skiDate = ""), now, zone))
    }

    @Test fun noResortWhileWaitingOrNeverStarted() {
        assertNull(BookmarkRules.resortFor(Session(state = TrackerState.WAITING, resortId = "vail", skiDate = "2026-12-07"), now, zone))
        assertNull(BookmarkRules.resortFor(Session(), now, zone))
    }

    @Test fun notificationButtonOnlyWhileRecording() {
        assertTrue(BookmarkRules.inNotification(Session(state = TrackerState.RIDING), starting = false))
        assertTrue(BookmarkRules.inNotification(Session(state = TrackerState.PAUSED), starting = false))
        assertFalse(BookmarkRules.inNotification(Session(state = TrackerState.RIDING), starting = true))
        assertFalse(BookmarkRules.inNotification(Session(state = TrackerState.WAITING), starting = false))
        assertFalse(BookmarkRules.inNotification(Session(state = TrackerState.STOPPED), starting = false))
        assertFalse(BookmarkRules.inNotification(Session(), starting = false))
    }
}
