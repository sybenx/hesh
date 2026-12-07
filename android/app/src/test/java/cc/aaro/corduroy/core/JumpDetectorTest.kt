package cc.aaro.corduroy.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class JumpDetectorTest {
    private val jumps = mutableListOf<Pair<Long, Long>>()
    private var params = JumpParams() // contract 0.3.3 defaults
    private val d = JumpDetector({ params }) { t, air -> jumps += t to air }
    private var t = 1_000_000L

    /** 50 Hz samples of the given magnitude (in g), straight down the y axis. */
    private fun run(ms: Long, g: Double) {
        val end = t + ms
        while (t < end) {
            d.onSample(t, 0f, (g * JumpDetector.G).toFloat(), 0f)
            t += 20
        }
    }

    @Test fun aJumpIsFreeFallEndedByALanding() {
        run(2000, 1.0) // skiing along
        val takeoff = t
        run(600, 0.05) // in the air
        run(100, 3.0) // landing
        run(1000, 1.0)
        assertEquals(1, jumps.size)
        assertEquals(takeoff, jumps[0].first)
        assertEquals(600L, jumps[0].second)
    }

    @Test fun aBlipAboveContactShorterThan60MsDoesNotEndTheJump() {
        run(500, 1.0)
        run(300, 0.1)
        run(40, 0.8) // an arm swing: above contact, but only 40 ms
        run(300, 0.1)
        run(100, 2.5)
        assertEquals(1, jumps.size)
        assertEquals(640L, jumps[0].second)
    }

    @Test fun betweenFreeFallAndContactStillCountsAsAir() {
        run(500, 1.0)
        run(200, 0.1)
        run(200, 0.5) // above free fall, below contact: still in the air
        run(100, 1.5)
        assertEquals(400L, jumps.single().second)
    }

    @Test fun tooShortOrTooLongIsNotAJump() {
        run(500, 1.0)
        run(200, 0.1) // a bump in the snow: under jump_min_airtime_ms
        run(500, 1.0)
        run(5000, 0.0) // longer than jump_max_airtime_ms: a dropped phone
        run(200, 3.0)
        assertTrue(jumps.isEmpty())
    }

    @Test fun thresholdsComeFromTheTunables() {
        params = JumpParams(freefallG = 0.45, contactG = 0.7, minAirtimeMs = 100, maxAirtimeMs = 1000)
        run(500, 1.0)
        run(300, 0.4) // free fall only with the looser 0.45 g threshold
        run(100, 2.0)
        run(500, 1.0)
        run(1500, 0.1) // over this config's 1000 ms maximum
        run(100, 2.0)
        assertEquals(listOf(300L), jumps.map { it.second })
        // The detector reports down to the hop minimum (0.9.7); jumpCounts decides by speed.
        assertEquals(JumpParams(0.35, 0.6, 150, 4000), JumpParams.from(Tunables()))
    }

    // Contract 0.9.7: board hops at walking pace count, a phone in the lift line doesn't.
    @Test fun hopsCountAtWalkingPace() {
        val tun = Tunables()
        assertTrue(jumpCounts(200, 1.0, tun)) // hopping the board across the flats
        assertTrue(!jumpCounts(120, 1.0, tun)) // too short even for a hop
        assertTrue(!jumpCounts(200, 0.2, tun)) // standing in the lift line
        assertTrue(!jumpCounts(400, null, tun)) // no recent speed
        assertTrue(!jumpCounts(200, 8.0, tun)) // riding: short airs are not jumps
        assertTrue(jumpCounts(600, 8.0, tun))
        assertTrue(!jumpCounts(5000, 8.0, tun)) // a dropped phone
        assertEquals(150L, JumpParams.from(tun).minAirtimeMs)
    }
}
