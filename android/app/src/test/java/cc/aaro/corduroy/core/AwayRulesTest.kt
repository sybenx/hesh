package cc.aaro.corduroy.core

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AwayRulesTest {
    private val tun = Tunables()
    private val t0 = 1_700_000_000_000L
    private val dayOver = t0 + 6 * 3_600_000L
    private val ok = Battery(80, false)

    private fun at(t: Long, lat: Double = 45.0, lon: Double = -115.0, acc: Double = 100.0) = Fix(t = t, lat = lat, lon = lon, acc = acc)

    @Test fun contractDefaultsAndParsing() {
        assertEquals(240000L, tun.awayPingIntervalMs)
        assertEquals(2000.0, tun.awayMaxAccuracyM, 0.0)
        assertEquals(400.0, tun.awayStillM, 0.0)
        assertEquals(30L, tun.awayStillMin)
        val p = Json.parseTunables(JSONObject("""{"away_ping_interval_ms":300000,"away_max_accuracy_m":1500,"away_still_m":250,"away_still_min":20}"""))
        assertEquals(300000L, p.awayPingIntervalMs)
        assertEquals(1500.0, p.awayMaxAccuracyM, 0.0)
        assertEquals(250.0, p.awayStillM, 0.0)
        assertEquals(20L, p.awayStillMin)
    }

    @Test fun beginsOnlyBeforeDayOver() {
        val s = AwayRules.begin(t0, dayOver, tun)!!
        assertEquals(t0 + tun.awayPingIntervalMs, s.nextAt)
        assertEquals(dayOver, s.endsAt)
        assertNull(AwayRules.begin(dayOver, dayOver, tun))
    }

    @Test fun pingsWhileMovingAndSkipsRoughFixes() {
        var s = AwayRules.begin(t0, dayOver, tun)!!
        var now = t0
        for (i in 0 until 20) {
            now += tun.awayPingIntervalMs
            val step = AwayRules.onLocation(s, at(now, lon = -115.0 + i * 0.02), now, ok, tun)
            assertTrue(step is AwayStep.Ping)
            s = (step as AwayStep.Ping).state
            assertEquals(now + tun.awayPingIntervalMs, s.nextAt)
        }
        now += tun.awayPingIntervalMs
        val rough = AwayRules.onLocation(s, at(now, acc = 2500.0), now, ok, tun)
        assertTrue(rough is AwayStep.Skip)
        assertTrue(AwayRules.onLocation(s, null, now, ok, tun) is AwayStep.Skip)
    }

    @Test fun stayingInOneSpotEndsIt() {
        var s = AwayRules.begin(t0, dayOver, tun)!!
        var now = t0
        var end: AwayStep.End? = null
        var pings = 0
        while (end == null && now < dayOver) {
            now += tun.awayPingIntervalMs
            // Wanders within 300 m of the hotel.
            when (val step = AwayRules.onLocation(s, at(now, lat = 45.0 + (pings % 2) * 0.0027), now, ok, tun)) {
                is AwayStep.Ping -> { s = step.state; pings++ }
                is AwayStep.Skip -> s = step.state
                is AwayStep.End -> end = step
            }
        }
        assertEquals(AwayEnd.STILL, end!!.why)
        assertTrue(now - t0 >= tun.awayStillMin * 60_000)
        assertTrue(now - t0 <= tun.awayStillMin * 60_000 + 2 * tun.awayPingIntervalMs)
    }

    @Test fun dayOverAndLowBatteryEndIt() {
        val s = AwayRules.begin(t0, dayOver, tun)!!
        assertEquals(AwayEnd.DAY_OVER, (AwayRules.onLocation(s, at(dayOver), dayOver, ok, tun) as AwayStep.End).why)
        assertEquals(AwayEnd.LOW_BATTERY, AwayRules.endBefore(s, t0, Battery(tun.batteryLowPct, false), tun))
        assertNull("charging is fine", AwayRules.endBefore(s, t0, Battery(5, true), tun))
        assertNull(AwayRules.endBefore(s, t0, null, tun))
    }

    @Test fun pingStateAndRiding() {
        assertEquals(TrackerState.WAITING to null, AwayRules.pingState(TrackerState.WAITING))
        assertEquals(TrackerState.STOPPED to StopReason.BOUNDARY, AwayRules.pingState(TrackerState.OFF))
        assertEquals(TrackerState.STOPPED to StopReason.BOUNDARY, AwayRules.pingState(TrackerState.STOPPED))
        assertTrue(AwayRules.endedByRiding(TrackerState.RIDING))
        assertFalse(AwayRules.endedByRiding(TrackerState.WAITING))
    }

    @Test fun wireAndSavedState() {
        val p = Json.live(LivePing(t = t0, batt = 50, state = TrackerState.STOPPED, reason = StopReason.BOUNDARY, lowPower = false, fix = null, away = at(t0)))
        assertEquals(45.0, p.getJSONObject("away").getDouble("lat"), 0.0)
        assertEquals("boundary", p.getString("reason"))
        val none = Json.live(LivePing(t = t0, batt = 50, state = TrackerState.RIDING, reason = null, lowPower = false, fix = at(t0), away = at(t0)))
        assertFalse("never with fix", none.has("away"))
        val s = AwayState(endsAt = dayOver, nextAt = t0, spot = at(t0), spotSince = t0, last = at(t0 + 5))
        assertEquals(s, Json.parseAway(Json.away(s)))
        assertEquals(at(t0 + 5), AwayRules.recent(s, t0 + 10, tun))
        assertNull(AwayRules.recent(s, t0 + 3 * tun.awayPingIntervalMs, tun))
    }

    @Test fun linkPath() {
        assertEquals("/link/abcdefghij_KLMNOP-123", Bridge.linkPath("hesh://link/abcdefghij_KLMNOP-123"))
        assertNull(Bridge.linkPath("hesh://link/short"))
        assertNull(Bridge.linkPath("hesh://link/abcdefghijklmnopq/../x"))
        assertNull(Bridge.linkPath("https://evil.example/link/abcdefghijklmnopq"))
        assertNull(Bridge.linkPath(null))
    }
}
