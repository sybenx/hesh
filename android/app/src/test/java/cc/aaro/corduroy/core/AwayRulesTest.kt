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
        assertEquals(10000L, tun.awayPingIntervalMs)
        assertEquals(2000.0, tun.awayMaxAccuracyM, 0.0)
        assertEquals(400.0, tun.awayStillM, 0.0)
        assertEquals(15L, tun.awayStillMin)
        assertEquals(12.0, tun.awayNearZoneKm, 0.0)
        assertEquals(420L, tun.awayFarCheckS)
        assertEquals(250.0, tun.lodgingRadiusM, 0.0)
        assertEquals(60L, tun.awayEndAfterCloseMin)
        assertEquals(60000L, tun.awayRoadIntervalMs)
        assertEquals(20.0, tun.awayRoadSpeedMps, 0.0)
        assertEquals(3.0, tun.awayNearKm, 0.0)
        val p = Json.parseTunables(JSONObject("""{"away_ping_interval_ms":300000,"away_max_accuracy_m":1500,"away_still_m":250,"away_still_min":20,"away_near_zone_km":8,"away_road_interval_ms":90000}"""))
        assertEquals(300000L, p.awayPingIntervalMs)
        assertEquals(1500.0, p.awayMaxAccuracyM, 0.0)
        assertEquals(250.0, p.awayStillM, 0.0)
        assertEquals(20L, p.awayStillMin)
        assertEquals(8.0, p.awayNearZoneKm, 0.0)
        assertEquals(90000L, p.awayRoadIntervalMs)
    }

    @Test fun endsAnHourAfterLiftsClose() {
        // Day over is 90 min after close by default; away ends 60 min after close.
        assertEquals(dayOver - 30 * 60_000, AwayRules.endsAt(dayOver, tun))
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
                is AwayStep.Far -> s = step.state
            }
        }
        assertEquals(AwayEnd.STILL, end!!.why)
        assertTrue(now - t0 >= tun.awayStillMin * 60_000)
        assertTrue(now - t0 <= tun.awayStillMin * 60_000 + 2 * tun.awayPingIntervalMs)
    }

    @Test fun dayOverAndLowBatteryEndIt() {
        val s = AwayRules.begin(t0, dayOver, tun)!!
        assertEquals(AwayEnd.TIME_UP, (AwayRules.onLocation(s, at(dayOver), dayOver, ok, tun) as AwayStep.End).why)
        assertEquals(AwayEnd.LOW_BATTERY, AwayRules.endBefore(s, t0, Battery(tun.batteryLowPct, false), tun))
        assertNull("charging is fine", AwayRules.endBefore(s, t0, Battery(5, true), tun))
        assertNull(AwayRules.endBefore(s, t0, null, tun))
    }

    /** A 0.02 degree square around 45, -115 with no buffer. */
    private val left: ResortInfo = run {
        val ring = listOf(doubleArrayOf(-115.01, 44.99), doubleArrayOf(-114.99, 44.99), doubleArrayOf(-114.99, 45.01), doubleArrayOf(-115.01, 45.01), doubleArrayOf(-115.01, 44.99))
        ResortInfo("r", "Peak", "America/Boise", "16:00", 0.0, "{}", Area(listOf(listOf(ring))))
    }

    /** Degrees of longitude for [km] at latitude 45. */
    private fun dLon(km: Double) = km / (111.32 * Math.cos(Math.toRadians(45.0)))

    @Test fun nearZoneDotFarZoneDistancesOnly() {
        val s = AwayRules.begin(t0, dayOver, tun)!!
        val home = Lodging(45.0, -114.99 + dLon(40.0), "2023-11-14")
        val near = AwayRules.onLocation(s, at(t0 + 1, lon = -114.99 + dLon(11.0)), t0 + 1, ok, tun, left, home)
        assertTrue(near is AwayStep.Ping)
        val far = AwayRules.onLocation(s, at(t0 + 1, lon = -114.99 + dLon(13.0)), t0 + 1, ok, tun, left, home) as AwayStep.Far
        assertEquals("r", far.report.resortId)
        assertEquals(13_000.0, far.report.resortM, 200.0)
        assertEquals(27_000.0, far.report.lodgingM!!, 300.0)
        assertEquals(tun.awayFarCheckS * 1000, far.state.intervalMs)
        assertTrue(far.state.far)
        assertNull("no dot from the far zone", far.state.last)
        val wire = Json.live(LivePing(t0, 50, TrackerState.STOPPED, StopReason.BOUNDARY, false, null, away = at(t0), far = far.report))
        assertTrue(wire.has("far"))
        assertFalse("never both", wire.has("away"))
        // Back inside the near zone: the dot again, at the fast pace.
        val back = AwayRules.onLocation(far.state, at(t0 + 2, lon = -114.99 + dLon(5.0)), t0 + 2, ok, tun, left, home) as AwayStep.Ping
        assertFalse(back.state.far)
        assertEquals(tun.awayPingIntervalMs, back.state.intervalMs)
        assertTrue("no boundary, no zones", AwayRules.onLocation(s, at(t0 + 1, lon = -114.99 + dLon(31.0)), t0 + 1, ok, tun, null) is AwayStep.Ping)
    }

    @Test fun backAtTheLodgingEndsIt() {
        val s = AwayRules.begin(t0, dayOver, tun)!!
        val home = Lodging(45.0, -114.99 + dLon(20.0), "2023-11-14")
        val there = AwayRules.onLocation(s, at(t0 + 1, lon = -114.99 + dLon(20.1)), t0 + 1, ok, tun, left, home) as AwayStep.End
        assertEquals(AwayEnd.BACK_HOME, there.why)
        assertTrue(AwayRules.onLocation(s, at(t0 + 1, lon = -114.99 + dLon(20.5)), t0 + 1, ok, tun, left, home) !is AwayStep.End)
        val wire = Json.live(LivePing(t0, 50, TrackerState.STOPPED, StopReason.BOUNDARY, false, null, away = at(t0), backHome = true))
        assertTrue(wire.getBoolean("back_home"))
        assertFalse(wire.has("away"))
    }

    @Test fun lodgingIsTheDaysFirstGoodLocationOutsideEveryResort() {
        val outside = at(t0, lon = -114.99 + dLon(20.0), acc = 50.0)
        val l = LodgingRules.learn(null, outside, "2023-11-14", listOf(left), tun)!!
        assertEquals(outside.lon, l.lon, 0.0)
        assertEquals("kept for the day", l, LodgingRules.learn(l, at(t0, lon = -114.99 + dLon(5.0)), "2023-11-14", listOf(left), tun))
        assertEquals("not at a resort", l, LodgingRules.learn(l, at(t0, acc = 20.0), "2023-11-15", listOf(left), tun))
        assertEquals("not a rough one", l, LodgingRules.learn(l, at(t0, lon = -114.99 + dLon(9.0), acc = 900.0), "2023-11-15", listOf(left), tun))
        val next = LodgingRules.learn(l, at(t0, lon = -114.99 + dLon(9.0), acc = 30.0), "2023-11-15", listOf(left), tun)!!
        assertEquals("2023-11-15", next.date)
        assertEquals(l.copy(lat = l.lat), Json.parseLodging(Json.lodging(l)))
    }

    /** 2026-12-07: ridden today before any lodging was found, so the first location after leaving is not one. */
    @Test fun noLodgingIsLearnedAfterRidingToday() {
        val outside = at(t0, lon = -114.99 + dLon(20.0), acc = 50.0)
        assertNull(LodgingRules.learn(null, outside, "2023-11-14", listOf(left), tun, rodeToday = true))
        val old = Lodging(45.0, -115.0, "2023-11-13", rode = true)
        assertEquals("yesterday's stays", old, LodgingRules.learn(old, outside, "2023-11-14", listOf(left), tun, rodeToday = true))
        val todays = Lodging(45.0, -115.0, "2023-11-14", rode = true)
        assertEquals(todays, LodgingRules.learn(todays, outside, "2023-11-14", listOf(left), tun, rodeToday = true))
    }

    private fun drive(km0: Double, mps: Double?, n: Int, stepS: Long = 10): List<Long> {
        var s = AwayRules.begin(t0, dayOver, tun)!!
        var now = t0
        var km = km0
        val periods = mutableListOf<Long>()
        repeat(n) {
            val f = Fix(t = now, lat = 45.0, lon = -114.99 + dLon(km), spd = mps, acc = 50.0)
            val step = AwayRules.onLocation(s, f, now, ok, tun, left) as AwayStep.Ping
            s = step.state
            periods += s.intervalMs
            now += stepS * 1000
            km += (mps ?: 25.0) * stepS / 1000.0
        }
        return periods
    }

    @Test fun openRoadSlowsThePace() {
        // Fast and far: the second location in a row switches to the road pace.
        assertEquals(listOf(10000L, 60000L, 60000L), drive(5.0, 25.0, 3))
        // Speed from the two locations when the phone gives none.
        assertEquals(listOf(10000L, 10000L, 60000L), drive(5.0, null, 3))
        // Near the area: always the fast pace.
        assertEquals(listOf(10000L, 10000L, 10000L), drive(0.5, 25.0, 3))
        // Slow (a town): fast pace.
        assertEquals(listOf(10000L, 10000L, 10000L), drive(5.0, 10.0, 3))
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
        assertNull(AwayRules.recent(s, t0 + 3 * tun.awayRoadIntervalMs, tun))
    }

    @Test fun linkPath() {
        assertEquals("/link/abcdefghij_KLMNOP-123", Bridge.linkPath("hesh://link/abcdefghij_KLMNOP-123"))
        assertNull(Bridge.linkPath("hesh://link/short"))
        assertNull(Bridge.linkPath("hesh://link/abcdefghijklmnopq/../x"))
        assertNull(Bridge.linkPath("https://evil.example/link/abcdefghijklmnopq"))
        assertNull(Bridge.linkPath(null))
    }

    // ------------------------------------------------------------ around town (0.9.24)

    @Test fun aroundDefaultsAndParsing() {
        assertEquals(45L, tun.aroundIntervalS)
        assertEquals(100.0, tun.aroundStillM, 0.0)
        assertEquals(5L, tun.aroundSettleMin)
        assertEquals(900L, tun.aroundHeartbeatS)
        val p = Json.parseTunables(JSONObject("""{"around_interval_s":60,"around_still_m":80,"around_settle_min":3,"around_heartbeat_s":600}"""))
        assertEquals(60L, p.aroundIntervalS)
        assertEquals(80.0, p.aroundStillM, 0.0)
        assertEquals(3L, p.aroundSettleMin)
        assertEquals(600L, p.aroundHeartbeatS)
        val s = AwayRules.beginAround(t0, tun).copy(settled = true)
        assertEquals(s, Json.parseAway(Json.away(s)))
    }

    @Test fun aroundNeverEndsByItself() {
        val s = AwayRules.beginAround(t0, tun)
        assertNull(AwayRules.endBefore(s, t0 + 48 * 3_600_000L, Battery(5, false), tun))
        // Back at the lodging: still a ping, the dot shows they're back.
        val lodging = Lodging(45.02, -115.0, "2026-12-09")
        val step = AwayRules.onLocation(s, at(t0, lat = 45.02, acc = 30.0), t0, ok, tun, left, lodging)
        assertTrue(step is AwayStep.Ping)
        // Low battery: no stream, but pings keep coming at the heartbeat.
        assertFalse(AwayRules.streams(s, Battery(tun.batteryLowPct, false), tun))
        assertTrue(AwayRules.streams(s, Battery(tun.batteryLowPct, true), tun))
        val low = AwayRules.onLocation(s, at(t0, lat = 45.02, acc = 30.0), t0, Battery(10, false), tun, left) as AwayStep.Ping
        assertEquals(tun.aroundHeartbeatS * 1000, low.state.intervalMs)
    }

    @Test fun aroundSettlesInARoomAndWakesWalkingToTheClubhouse() {
        var s = AwayRules.beginAround(t0, tun)
        var now = t0
        val room = 45.02
        // Five minutes in the room, wifi jitter of 40 m: moving pace, then settled on the spot.
        var last: AwayStep.Ping? = null
        for (i in 0..7) {
            now = t0 + i * 45_000L
            val jitter = if (i % 2 == 0) 0.0003 else -0.0003
            last = AwayRules.onLocation(s, at(now, lat = room + jitter, acc = 40.0), now, ok, tun, left) as AwayStep.Ping
            s = last.state
        }
        assertTrue(s.settled)
        assertFalse(AwayRules.streams(s, ok, tun))
        assertEquals(tun.aroundHeartbeatS * 1000, s.intervalMs)
        assertEquals("the dot stays on the spot", s.spot!!.lat, last!!.at.lat, 0.0)
        assertEquals(now, last.at.t)
        // The clubhouse, 250 m away: moving again, at the clubhouse.
        now += 60_000
        val walk = AwayRules.onLocation(s, at(now, lat = room + 0.00225, acc = 40.0), now, ok, tun, left) as AwayStep.Ping
        assertFalse(walk.state.settled)
        assertEquals(tun.aroundIntervalS * 1000, walk.state.intervalMs)
        assertEquals(room + 0.00225, walk.at.lat, 1e-9)
    }

    @Test fun aroundFarOutSendsOnlyDistances() {
        val s = AwayRules.beginAround(t0, tun)
        val step = AwayRules.onLocation(s, at(t0, lat = 45.3, acc = 500.0), t0, ok, tun, left)
        assertTrue(step is AwayStep.Far)
        assertEquals(tun.awayFarCheckS * 1000, (step as AwayStep.Far).state.intervalMs)
    }

    @Test fun aroundMeasuresFromTheNearestResort() {
        val ring = listOf(doubleArrayOf(-116.01, 44.99), doubleArrayOf(-115.99, 44.99), doubleArrayOf(-115.99, 45.01), doubleArrayOf(-116.01, 45.01), doubleArrayOf(-116.01, 44.99))
        val other = ResortInfo("o", "Other", "America/Boise", "16:00", 0.0, "{}", Area(listOf(listOf(ring))))
        assertEquals("r", AwayRules.nearest(listOf(other, left), at(t0, lat = 45.03))!!.id)
        assertEquals("o", AwayRules.nearest(listOf(other, left), at(t0, lat = 45.0, lon = -115.9))!!.id)
    }
}
