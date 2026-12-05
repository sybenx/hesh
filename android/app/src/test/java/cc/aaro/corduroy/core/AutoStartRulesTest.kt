package cc.aaro.corduroy.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZonedDateTime

/** Auto start all day (contract 0.9.1): the hours rule and which resort a spot is near. */
class AutoStartRulesTest {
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

    @Test fun startsFromSevenUntilTheLiftsClose() {
        assertEquals(420, tun.autoStartFromMin)
        assertFalse("a night arrival waits for the morning", AutoStartRules.inHours(peak, at(2), tun))
        assertFalse(AutoStartRules.inHours(peak, at(6, 59), tun))
        assertTrue(AutoStartRules.inHours(peak, at(7), tun))
        assertTrue(AutoStartRules.inHours(peak, at(15, 59), tun))
        assertFalse("lifts closed", AutoStartRules.inHours(peak, at(16), tun))
        assertFalse(AutoStartRules.inHours(peak, at(22), tun))
        assertTrue(AutoStartRules.inHours(peak, at(6), tun.copy(autoStartFromMin = 360)))
    }

    @Test fun anUnreadableResortHoldsNothingBack() {
        assertTrue(AutoStartRules.inHours(peak.copy(timezone = "Mars/Olympus"), at(2), tun))
        assertTrue(AutoStartRules.inHours(peak.copy(liftsClose = "late"), at(22), tun))
    }

    @Test fun nearMeansInsideTheAutoStartGeofence() {
        // The village 3 km north of the middle: inside the circle (about 1.6 km + 500 m buffer + 3 km margin).
        assertEquals("resort-peak", AutoStartRules.near(config, 45.127, -115.2)?.id)
        // Home, 10 km north: not near.
        assertNull(AutoStartRules.near(config, 45.19, -115.2))
        assertNull(AutoStartRules.near(config.copy(tunables = tun.copy(autoStartMarginM = 0.0)), 45.127, -115.2))
    }
}
