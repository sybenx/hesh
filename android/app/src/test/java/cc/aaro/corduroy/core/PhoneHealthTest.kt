package cc.aaro.corduroy.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PhoneHealthTest {
    private val fine = PhoneHealth.Input(
        locationOn = true, fine = true, coarse = true, background = true, keepRunning = true, notifications = true, autoTrack = true,
    )

    @Test fun nothingInTheWay() = assertEquals(emptyList<String>(), PhoneHealth.problems(fine))

    @Test fun oneLocationProblemAtATimeThenTheRest() {
        assertEquals(listOf("only_while_open"), PhoneHealth.problems(fine.copy(background = false)))
        assertEquals(listOf("approximate_location"), PhoneHealth.problems(fine.copy(fine = false, background = false)))
        assertEquals(listOf("no_permission"), PhoneHealth.problems(fine.copy(fine = false, coarse = false, background = false)))
        assertEquals(
            listOf("location_off", "background_limited", "notifications_off", "auto_off"),
            PhoneHealth.problems(fine.copy(locationOn = false, background = false, keepRunning = false, notifications = false, autoTrack = false)),
        )
    }

    @Test fun sentOnAChangeOrEveryHalfHour() {
        assertTrue(PhoneHealth.due("", 0, "0.6.1:", 1_000))
        assertFalse(PhoneHealth.due("0.6.1:", 1_000, "0.6.1:", 60_000))
        assertTrue(PhoneHealth.due("0.6.1:", 1_000, "0.6.1:only_while_open", 60_000))
        assertTrue(PhoneHealth.due("0.6.1:", 1_000, "0.6.1:", 1_000 + DeviceLogRules.EVERY_MS))
    }

    @Test fun jsonIsTheContracts() {
        val o = PhoneHealth.json(5, "0.6.1", listOf("only_while_open"))
        assertEquals(setOf("t", "app_version", "problems"), o.keys().asSequence().toSet())
        assertEquals("only_while_open", o.getJSONArray("problems").getString(0))
    }
}
