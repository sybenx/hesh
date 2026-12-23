package cc.aaro.corduroy.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PageLoadTest {
    private val home = "https://ski.example/#token=abc"

    @Test fun aNormalOpenIsNeverCovered() {
        val p = PageLoad()
        p.asked(home, 0)
        assertNull(p.look(500))
        p.answered()
        assertNull(p.look(600_000))
        assertFalse(p.covered)
    }

    @Test fun noSignalCoversAtOnceAndAsksAgainUntilItComes() {
        val p = PageLoad()
        p.asked(home, 0)
        p.failed("https://ski.example/", 100)
        assertTrue(p.covered)
        assertNull(p.look(5_000))
        assertEquals("with the token still in it", home, p.look(5_100))
        p.asked(home, 5_100)
        assertTrue("stays up while trying again", p.covered)
        p.failed("https://ski.example/", 5_200)
        assertNull(p.look(10_100))
        assertEquals(home, p.look(10_200))
        p.asked(home, 10_200)
        p.answered()
        assertFalse(p.covered)
        assertNull(p.look(60_000))
    }

    @Test fun anAnswerFromThePageBeforeIsNotTheNewPage() {
        val p = PageLoad()
        p.asked(home, 0)
        p.answered()
        // A tapped chat alert, with the signal gone since.
        p.asked("https://ski.example/?chat=1", 1_000)
        p.failed("https://ski.example/?chat=1", 1_100)
        p.answered()
        assertTrue(p.covered)
        assertEquals("https://ski.example/?chat=1", p.look(6_100))
    }

    @Test fun aHungFirstOpenIsCoveredThenStartedOver() {
        val p = PageLoad()
        p.asked(home, 0)
        assertNull(p.look(9_999))
        assertFalse(p.covered)
        assertNull(p.look(10_000))
        assertTrue(p.covered)
        assertNull("not cut off while it may still come", p.look(29_999))
        assertEquals(home, p.look(30_000))
    }

    @Test fun aSlowPageStillComingInIsNotStartedOver() {
        val p = PageLoad()
        p.asked(home, 0)
        for (t in 0L..120_000L step 8_000L) {
            p.progress(t)
            assertNull(p.look(t + 7_000))
        }
        p.answered()
        assertFalse(p.covered)
    }

    @Test fun aSlowPageOpenedFromTheMapDoesNotCoverTheMap() {
        val p = PageLoad()
        p.asked(home, 0)
        p.answered()
        p.asked("https://ski.example/?chat=1", 1_000)
        assertNull(p.look(60_000))
        assertFalse("the map is still on screen until the new page starts", p.covered)
    }
}
