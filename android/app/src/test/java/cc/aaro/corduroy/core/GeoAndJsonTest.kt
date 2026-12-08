package cc.aaro.corduroy.core

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class GeoAndJsonTest {

    private val square = """
        {"type":"Polygon","coordinates":[[[-115.215,45.090],[-115.185,45.090],[-115.185,45.110],[-115.215,45.110],[-115.215,45.090]]]}
    """.trimIndent()

    @Test fun polygonInsideAndDistance() {
        val a = Json.parseArea(JSONObject(square))
        assertTrue(a.contains(45.1, -115.2))
        assertEquals(0.0, a.distanceOutsideM(45.1, -115.2), 0.0)
        // 0.01 deg of longitude at 45 N is about 787 m.
        val d = a.distanceOutsideM(45.1, -115.175)
        assertTrue("$d", d in 770.0..800.0)
        assertFalse(a.contains(45.1, -115.175))
    }

    @Test fun multiPolygonWithHole() {
        val mp = """
            {"type":"MultiPolygon","coordinates":[
              [[[0,0],[0.02,0],[0.02,0.02],[0,0.02],[0,0]], [[0.005,0.005],[0.015,0.005],[0.015,0.015],[0.005,0.015],[0.005,0.005]]],
              [[[1,1],[1.01,1],[1.01,1.01],[1,1.01],[1,1]]]
            ]}
        """.trimIndent()
        val a = Json.parseArea(JSONObject(mp))
        assertTrue(a.contains(0.002, 0.002))
        assertFalse("inside the hole is outside", a.contains(0.01, 0.01))
        assertTrue(a.distanceOutsideM(0.01, 0.01) > 500)
        assertTrue(a.contains(1.005, 1.005))
    }

    @Test fun configParsesTheResortList() {
        val text = """
            {"rider_id":"r1","server_time":1765000000000,
             "resorts":[
               {"resort":{"id":"x","name":"Test Peak","timezone":"America/Boise","lifts_close":"16:00","buffer_m":500,"package_version":"1"},
                "boundary":$square},
               {"resort":{"id":"y","name":"Broken","timezone":"America/Boise","lifts_close":"16:00","buffer_m":0,"package_version":"1"},
                "boundary":{"type":"Polygon","coordinates":"nope"}}],
             "trip":{"id":"t1","group_id":"g1","start_date":"2026-12-06","end_date":"2026-12-06","days":["2026-12-06"],"status":"current",
               "resort":{"id":"x","name":"Test Peak","timezone":"America/Boise","lifts_close":"16:00","buffer_m":500,"package_version":"1"}},
             "tunables":{"fix_interval_ms":1000,"pause_after_still_s":120,"outside_stop_s":300,"outside_min_accuracy_m":50,
               "day_over_after_min":90,"live_interval_s":45,"stale_after_s":180,"battery_low_pct":20,
               "battery_low_fix_interval_ms":30000,"battery_stop_pct":10,"jump_min_airtime_ms":250,
               "batch_max_points":3600,"max_chunk_bytes":8388608,"paused_check_max_s":600}}
        """.trimIndent()
        val c = Json.parseConfig(text)
        assertEquals("r1", c.riderId)
        assertEquals(2, c.resorts.size)
        val peak = c.resorts[0]
        assertEquals("Test Peak", peak.name)
        assertEquals(500.0, peak.bufferM, 0.0)
        assertNotNull(peak.area)
        assertTrue(peak.usable)
        assertNull("a boundary that can't be read leaves that resort unusable", c.resorts[1].area)
        assertEquals(600L, c.tunables.pausedCheckMaxS)
        assertEquals("optional ones fall back to the contract default", 30.0, c.tunables.moveRadiusM, 0.0)
        assertEquals(20L, c.tunables.startFixTimeoutS)
        // The session resort saves and loads with its boundary.
        val back = Json.parseResort(Json.resort(peak))!!
        assertEquals(peak.id, back.id)
        assertTrue(back.area!!.contains(45.1, -115.2))
    }

    @Test fun configWithoutResorts() {
        val c = Json.parseConfig("""{"rider_id":"r1","server_time":1,"tunables":{"fix_interval_ms":1000}}""")
        assertTrue(c.resorts.isEmpty())
    }

    @Test fun outgoingShapesFollowTheContract() {
        val f = Fix(t = 1, lat = 45.1, lon = -115.2, alt = null, spd = -1.0, acc = 4.0, p = null)
        val p = Json.point(f)
        assertFalse("no placeholder altitude", p.has("alt"))
        assertFalse("negative speed omitted", p.has("spd"))
        assertFalse(p.has("p"))
        val ping = Json.live(LivePing(5, 50, TrackerState.PAUSED, StopReason.USER, false, null, TrackerFault.LOCATION_OFF))
        assertEquals("location_off", ping.getString("fault"))
        assertEquals("paused", ping.getString("state"))
        assertFalse("reason only when stopped", ping.has("reason"))
        assertFalse(ping.has("fix"))
        val stop = Json.live(LivePing(5, 50, TrackerState.STOPPED, StopReason.DAY_OVER, true, f))
        assertFalse(stop.has("fault"))
        assertEquals("day_over", stop.getString("reason"))
        assertTrue(stop.getBoolean("low_power"))
        val ev = Json.event(StateEvent("e1", 9, TrackerState.STOPPED, StopReason.BOUNDARY, false, resortId = "x"))
        assertEquals("state", ev.getString("type"))
        assertEquals("boundary", ev.getString("reason"))
        assertEquals("x", ev.getString("resort_id"))
        assertEquals("x", Json.live(LivePing(5, 50, TrackerState.RIDING, null, false, f, resortId = "x")).getString("resort_id"))
    }

    @Test fun pressureOnPings() {
        val now = 1_000_000_000L
        val r = PressureReading(now - 300_000, 751.25)
        val paused = LivePing(now, 50, TrackerState.PAUSED, null, false, null).withPressure(r, 420, now)
        val wire = Json.live(paused)
        assertFalse("no fix indoors", wire.has("fix"))
        assertEquals(now - 300_000, wire.getJSONObject("pressure").getLong("t"))
        assertEquals(751.25, wire.getJSONObject("pressure").getDouble("p"), 1e-9)
        val riding = LivePing(now, 50, TrackerState.RIDING, null, false, null)
        assertEquals(r, riding.withPressure(r, 420, now).pressure)
        assertNull("too old", riding.withPressure(r, 299, now).pressure)
        assertNull("not while waiting", LivePing(now, 50, TrackerState.WAITING, null, false, null).withPressure(r, 420, now).pressure)
        assertNull("not while stopped", LivePing(now, 50, TrackerState.STOPPED, StopReason.USER, false, null).withPressure(r, 420, now).pressure)
        assertNull("no barometer", riding.withPressure(null, 420, now).pressure)
        assertNull("nonsense", riding.withPressure(PressureReading(now, 5.0), 420, now).pressure)
        assertFalse(Json.live(riding).has("pressure"))
        assertEquals(420L, Json.parseTunables(JSONObject()).heightRecentS)
        assertEquals(600L, Json.parseTunables(JSONObject().put("height_recent_s", 600)).heightRecentS)
    }

    @Test fun newTunablesParseWithDefaults() {
        val d = Json.parseTunables(JSONObject())
        assertEquals(60L, d.moveDriftWindowS)
        assertEquals(2.0, d.moveDriftSigmas, 0.0)
        assertEquals(0.4, d.pressureMoveHpa, 0.0)
        assertEquals(600L, d.quickResumeS)
        assertEquals(3, d.quickResumeMotionN)
        assertEquals(120L, d.quickResumeMotionS)
        assertEquals(0L, d.waitAfterCloseMin)
        val o = Json.parseTunables(JSONObject().put("move_drift_window_s", 90).put("pressure_move_hpa", 0.6).put("quick_resume_s", 0).put("wait_after_close_min", 15))
        assertEquals(90L, o.moveDriftWindowS)
        assertEquals(0.6, o.pressureMoveHpa, 0.0)
        assertEquals(0L, o.quickResumeS)
        assertEquals(15L, o.waitAfterCloseMin)
    }

    @Test fun moveRulesDrift() {
        // Four fixes a side, 80 m accuracy, 200 m apart: moved. 40 m apart: noise.
        fun f(t: Long, dLatM: Double) = Fix(t, 45.0 + dLatM / 111_000, -115.0, acc = 80.0)
        val far = (0 until 8).map { f(it * 8_000L, if (it < 4) 0.0 else 200.0) }
        assertNotNull(MoveRules.drift(far, 60_000, 2.0, 30.0, 100.0))
        val near = (0 until 8).map { f(it * 8_000L, if (it < 4) 0.0 else 40.0) }
        assertNull(MoveRules.drift(near, 60_000, 2.0, 30.0, 100.0))
        assertNull("too few", MoveRules.drift(far.take(3), 60_000, 2.0, 30.0, 100.0))
        val trail = MoveRules.PressureTrail()
        for (i in 0..70) trail.add(i * 1000L, 750.0 - i * 0.01)
        assertEquals(0.6, trail.change(60_000)!!, 0.05)
        assertNull("not a full window yet", MoveRules.PressureTrail().apply { add(0, 750.0); add(10_000, 749.0) }.change(60_000))
        assertTrue(MoveRules.steadyMotion(listOf(0L, 50_000L, 100_000L), 110_000L, 3, 120_000L))
        assertFalse(MoveRules.steadyMotion(listOf(0L, 50_000L, 100_000L), 130_000L, 3, 120_000L))
    }

    @Test fun sessionRoundTrip() {
        val s = Session(
            state = TrackerState.PAUSED, reason = "x", since = 5, dayOverAt = 99, lowPower = true,
            ref = Fix(1, 45.0, -115.0, acc = 3.0), outsideSince = 7, outsideConfirmed = true, lastFix = Fix(2, 45.1, -115.1),
            lastBattery = 44, checking = true, nextCheckAt = 1234, checkGapS = 120, pausedNoFix = true,
            checkPressure = 751.5, fault = TrackerFault.APPROXIMATE_LOCATION, skiDate = "2026-12-07",
            resortId = "resort-peak", resortName = "Test Peak",
        )
        assertEquals(s, Json.parseSession(Json.session(s)))
    }
}
