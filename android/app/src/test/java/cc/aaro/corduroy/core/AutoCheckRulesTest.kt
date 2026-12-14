package cc.aaro.corduroy.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZonedDateTime

/** Auto start without geofence events (0.4.8), and the log sent to the server (contract 0.9.12). */
class AutoCheckRulesTest {
    private val zone = ZoneId.of("America/Boise")
    private val area = Area(
        listOf(listOf(listOf(
            doubleArrayOf(-115.215, 45.090), doubleArrayOf(-115.185, 45.090),
            doubleArrayOf(-115.185, 45.110), doubleArrayOf(-115.215, 45.110),
            doubleArrayOf(-115.215, 45.090),
        ))),
    )
    private val peak = ResortInfo("resort-peak", "Test Peak", "America/Boise", "16:00", 500.0, "{}", area)
    private val tun = Tunables()
    private val config = TrackerConfig("rider-1", 0, listOf(peak), tun)

    private fun at(h: Int, m: Int = 0) =
        ZonedDateTime.of(LocalDate.of(2026, 12, 7).atTime(h, m), zone).toInstant().toEpochMilli()

    /** On the mountain at ten in the morning, app open, everything allowed. */
    private val base = AutoCheckInput(
        joined = true, autoTrack = true, fine = true, background = true, foreground = true, sdk = 35,
        running = false, quietToday = false, lat = 45.1, lon = -115.2, now = at(10), config = config,
    )

    @Test fun onTheMountainWithinTheHoursStarts() {
        assertEquals(AutoCheck.Start(peak, askAllTheTime = false), AutoCheckRules.decide(base))
        // In the village, inside the auto start circle: starts too (and waits for the resort).
        assertEquals(AutoCheck.Start(peak, askAllTheTime = false), AutoCheckRules.decide(base.copy(lat = 45.127)))
        // The 15-minute check from the background, all the time allowed.
        assertEquals(AutoCheck.Start(peak, askAllTheTime = false), AutoCheckRules.decide(base.copy(foreground = false)))
    }

    @Test fun withoutAllTheTimeTheOpenAppStillStartsAndAsks() {
        assertEquals(AutoCheck.Start(peak, askAllTheTime = true), AutoCheckRules.decide(base.copy(background = false)))
        // From the background Android 14+ refuses: the rider is told instead.
        assertEquals(AutoCheck.NeedsAllTheTime(peak), AutoCheckRules.decide(base.copy(background = false, foreground = false)))
        // Older Android lets it start from the background.
        assertEquals(AutoCheck.Start(peak, askAllTheTime = true), AutoCheckRules.decide(base.copy(background = false, foreground = false, sdk = 33)))
    }

    @Test fun nothingStartsWhenItShouldNot() {
        assertEquals(AutoCheck.Off, AutoCheckRules.decide(base.copy(joined = false)))
        assertEquals(AutoCheck.Off, AutoCheckRules.decide(base.copy(autoTrack = false)))
        assertEquals(AutoCheck.NoLocation, AutoCheckRules.decide(base.copy(fine = false)))
        assertEquals(AutoCheck.Running, AutoCheckRules.decide(base.copy(running = true)))
        assertEquals(AutoCheck.Quiet, AutoCheckRules.decide(base.copy(quietToday = true)))
        assertEquals(AutoCheck.Unknown, AutoCheckRules.decide(base.copy(lat = null, lon = null)))
        assertEquals(AutoCheck.Unknown, AutoCheckRules.decide(base.copy(config = null)))
    }

    /** One phone at Vail, December 2026: "no position" every 15 minutes for a week, and nobody was told. */
    @Test fun noPositionInTheBackgroundWithoutAllTheTimeIsAProblemToTell() {
        val blind = base.copy(lat = null, lon = null, background = false, foreground = false)
        assertEquals(AutoCheck.BlindWithoutAllTheTime, AutoCheckRules.decide(blind))
        // With "all the time", or on screen, a missing position is only bad luck.
        assertEquals(AutoCheck.Unknown, AutoCheckRules.decide(blind.copy(background = true)))
        assertEquals(AutoCheck.Unknown, AutoCheckRules.decide(blind.copy(foreground = true)))
        val noon = java.time.LocalDateTime.of(2026, 12, 14, 12, 0)
        assertEquals(true, AutoCheckRules.blindNoticeDue("", noon))
        assertEquals(false, AutoCheckRules.blindNoticeDue("2026-12-08", noon))
        assertEquals(true, AutoCheckRules.blindNoticeDue("2026-12-07", noon))
        assertEquals(false, AutoCheckRules.blindNoticeDue("", noon.withHour(3)))
        // Home, 10 km away.
        assertEquals(AutoCheck.NotNear, AutoCheckRules.decide(base.copy(lat = 45.19)))
    }

    @Test fun beforeTheHoursOrAfterTheLiftsCloseItHolds() {
        assertEquals(AutoCheck.Held(peak), AutoCheckRules.decide(base.copy(now = at(6, 30))))
        assertEquals(AutoCheck.Held(peak), AutoCheckRules.decide(base.copy(now = at(17))))
        // Held comes before the permission question: nothing to tell at night.
        assertEquals(AutoCheck.Held(peak), AutoCheckRules.decide(base.copy(now = at(2), background = false, foreground = false)))
    }

    @Test fun aCachedPositionOlderThanStaleAfterIsRefreshed() {
        val now = at(10)
        assertTrue(AutoCheckRules.positionStale(null, now, tun))
        assertFalse(AutoCheckRules.positionStale(now - 60_000, now, tun))
        assertTrue(AutoCheckRules.positionStale(now - tun.staleAfterS * 1000 - 1, now, tun))
    }

    @Test fun noticesAreOnceADay() {
        assertTrue(AutoCheckRules.noticeDue("", "2026-12-07"))
        assertFalse(AutoCheckRules.noticeDue("2026-12-07", "2026-12-07"))
        assertTrue(AutoCheckRules.noticeDue("2026-12-06", "2026-12-07"))
    }

    @Test fun theLogGoesEveryHalfHourOrAtOnceForAFault() {
        val now = 10_000_000_000L
        assertTrue(DeviceLogRules.due(0, now, fault = false))
        assertFalse(DeviceLogRules.due(now - 29 * 60_000, now, fault = false))
        assertTrue(DeviceLogRules.due(now - 30 * 60_000, now, fault = false))
        assertTrue(DeviceLogRules.due(now - 3 * 60_000, now, fault = true))
        assertFalse(DeviceLogRules.due(now - 60_000, now, fault = true))
        assertTrue("a clock set back doesn't hold it forever", DeviceLogRules.due(now + 60_000, now, fault = false))
    }

    @Test fun theLogKeepsItsNewestWholeLinesWithinTheLimit() {
        val header = "Hesh 0.4.8\n----\n"
        assertEquals(header + "a\nb\n", DeviceLogRules.body(header, "a\nb\n"))
        val log = (1..100).joinToString("") { "line $it\n" }
        val body = DeviceLogRules.body(header, log, maxBytes = 60)
        assertTrue(body.startsWith(header))
        assertTrue(body.toByteArray().size <= 60)
        assertTrue(body.endsWith("line 100\n"))
        val kept = body.removePrefix(header)
        assertTrue("starts at a whole line: $kept", kept.startsWith("line "))
        // Non-ASCII never splits a character.
        val wide = DeviceLogRules.body("", "é".repeat(50), maxBytes = 11)
        assertTrue(wide.all { it == 'é' })
        assertTrue(wide.toByteArray().size <= 11)
        // The full limit holds for a log twice its size.
        val big = DeviceLogRules.body(header, "x".repeat(99) + "\n".repeat(1) + "y\n".repeat(600_000))
        assertTrue(big.toByteArray().size <= DeviceLogRules.MAX_BYTES)
    }
}
