package cc.aaro.corduroy.core

import org.json.JSONArray
import org.json.JSONObject

/** Contract JSON in and out (org.json: built into Android, a plain jar in tests). */
object Json {

    // ------------------------------------------------------------------ config

    fun parseConfig(text: String): TrackerConfig {
        val o = JSONObject(text)
        val list = o.optJSONArray("resorts") ?: JSONArray()
        val resorts = (0 until list.length()).mapNotNull { i ->
            val tr = list.optJSONObject(i) ?: return@mapNotNull null
            val r = tr.optJSONObject("resort") ?: return@mapNotNull null
            val boundary = tr.optJSONObject("boundary") ?: JSONObject()
            resort(r, boundary)
        }
        return TrackerConfig(
            riderId = o.optString("rider_id"),
            serverTime = o.optLong("server_time"),
            resorts = resorts,
            tunables = parseTunables(o.optJSONObject("tunables") ?: JSONObject()),
        )
    }

    private fun resort(r: JSONObject, boundary: JSONObject) = ResortInfo(
        id = r.optString("id"),
        name = r.optString("name"),
        timezone = r.optString("timezone"),
        liftsClose = r.optString("lifts_close"),
        bufferM = r.optDouble("buffer_m", 0.0),
        boundaryJson = boundary.toString(),
        area = runCatching { parseArea(boundary) }.getOrNull(),
        statusUrl = if (r.isNull("status_url")) null else r.optString("status_url").trim().ifEmpty { null },
    )

    /** The session resort, saved beside the session (contract shape: ResortSummary fields plus boundary). */
    fun resort(r: ResortInfo): String = JSONObject().apply {
        put("id", r.id)
        put("name", r.name)
        put("timezone", r.timezone)
        put("lifts_close", r.liftsClose)
        put("buffer_m", r.bufferM)
        r.statusUrl?.let { put("status_url", it) }
        put("boundary", JSONObject(r.boundaryJson))
    }.toString()

    fun parseResort(text: String): ResortInfo? = runCatching {
        val o = JSONObject(text)
        resort(o, o.optJSONObject("boundary") ?: JSONObject())
    }.getOrNull()

    fun parseTunables(o: JSONObject): Tunables {
        val d = Tunables()
        return Tunables(
            fixIntervalMs = o.optLong("fix_interval_ms", d.fixIntervalMs).coerceAtLeast(200),
            pauseAfterStillS = o.optLong("pause_after_still_s", d.pauseAfterStillS).coerceAtLeast(5),
            outsideStopS = o.optLong("outside_stop_s", d.outsideStopS).coerceAtLeast(5),
            outsideMinAccuracyM = o.optDouble("outside_min_accuracy_m", d.outsideMinAccuracyM),
            dayOverAfterMin = o.optLong("day_over_after_min", d.dayOverAfterMin),
            liveIntervalS = o.optLong("live_interval_s", d.liveIntervalS).coerceAtLeast(5),
            staleAfterS = o.optLong("stale_after_s", d.staleAfterS),
            batteryLowPct = o.optInt("battery_low_pct", d.batteryLowPct),
            batteryLowFixIntervalMs = o.optLong("battery_low_fix_interval_ms", d.batteryLowFixIntervalMs).coerceAtLeast(200),
            offAreaFixIntervalMs = o.optLong("off_area_fix_interval_ms", d.offAreaFixIntervalMs).coerceAtLeast(200),
            batteryStopPct = o.optInt("battery_stop_pct", d.batteryStopPct),
            jumpMinAirtimeMs = o.optLong("jump_min_airtime_ms", d.jumpMinAirtimeMs),
            jumpFreefallG = o.optDouble("jump_freefall_g", d.jumpFreefallG),
            jumpContactG = o.optDouble("jump_contact_g", d.jumpContactG),
            jumpMaxAirtimeMs = o.optLong("jump_max_airtime_ms", d.jumpMaxAirtimeMs),
            jumpMinSpeedMps = o.optDouble("jump_min_speed_mps", d.jumpMinSpeedMps),
            hopMinAirtimeMs = o.optLong("hop_min_airtime_ms", d.hopMinAirtimeMs),
            batchMaxPoints = o.optInt("batch_max_points", d.batchMaxPoints).coerceIn(1, 100_000),
            maxChunkBytes = o.optLong("max_chunk_bytes", d.maxChunkBytes).coerceAtLeast(64 * 1024),
            moveRadiusM = o.optDouble("move_radius_m", d.moveRadiusM),
            moveSpeedMps = o.optDouble("move_speed_mps", d.moveSpeedMps),
            goodFixAccuracyM = o.optDouble("good_fix_accuracy_m", d.goodFixAccuracyM),
            recordMaxAccuracyM = o.optDouble("record_max_accuracy_m", d.recordMaxAccuracyM),
            pausedCheckMinS = o.optLong("paused_check_min_s", d.pausedCheckMinS).coerceAtLeast(5),
            pausedCheckMaxS = o.optLong("paused_check_max_s", d.pausedCheckMaxS).coerceAtLeast(5),
            gpsWindowS = o.optLong("gps_window_s", d.gpsWindowS).coerceAtLeast(5),
            startFixTimeoutS = o.optLong("start_fix_timeout_s", d.startFixTimeoutS).coerceIn(5, 120),
            waitingCheckS = o.optLong("waiting_check_s", d.waitingCheckS).coerceAtLeast(15),
            driveByClimbM = o.optDouble("drive_by_climb_m", d.driveByClimbM).takeIf { it.isFinite() } ?: d.driveByClimbM,
            driveByDwellS = o.optLong("drive_by_dwell_s", d.driveByDwellS).coerceAtLeast(0),
            autoStartMarginM = o.optDouble("auto_start_margin_m", d.autoStartMarginM).takeIf { it.isFinite() && it >= 0 } ?: d.autoStartMarginM,
            autoStartFromMin = o.optInt("auto_start_from_min", d.autoStartFromMin).coerceIn(0, 1439),
            autoStartMoveM = o.optDouble("auto_start_move_m", d.autoStartMoveM).takeIf { it.isFinite() && it >= 100 } ?: d.autoStartMoveM,
            watchdogS = o.optLong("watchdog_s", d.watchdogS).coerceAtLeast(60),
            awayPingIntervalMs = o.optLong("away_ping_interval_ms", d.awayPingIntervalMs).coerceAtLeast(5_000),
            awayMaxAccuracyM = o.optDouble("away_max_accuracy_m", d.awayMaxAccuracyM).takeIf { it.isFinite() && it > 0 } ?: d.awayMaxAccuracyM,
            awayStillM = o.optDouble("away_still_m", d.awayStillM).takeIf { it.isFinite() && it > 0 } ?: d.awayStillM,
            awayStillMin = o.optLong("away_still_min", d.awayStillMin).coerceAtLeast(1),
            awayNearZoneKm = o.optDouble("away_near_zone_km", d.awayNearZoneKm).takeIf { it.isFinite() && it >= 0 } ?: d.awayNearZoneKm,
            awayFarCheckS = o.optLong("away_far_check_s", d.awayFarCheckS).coerceAtLeast(30),
            lodgingRadiusM = o.optDouble("lodging_radius_m", d.lodgingRadiusM).takeIf { it.isFinite() && it > 0 } ?: d.lodgingRadiusM,
            awayEndAfterCloseMin = o.optLong("away_end_after_close_min", d.awayEndAfterCloseMin).coerceAtLeast(0),
            awayRoadIntervalMs = o.optLong("away_road_interval_ms", d.awayRoadIntervalMs).coerceAtLeast(5_000),
            awayRoadSpeedMps = o.optDouble("away_road_speed_mps", d.awayRoadSpeedMps).takeIf { it.isFinite() && it > 0 } ?: d.awayRoadSpeedMps,
            awayNearKm = o.optDouble("away_near_km", d.awayNearKm).takeIf { it.isFinite() && it >= 0 } ?: d.awayNearKm,
            aroundIntervalS = o.optLong("around_interval_s", d.aroundIntervalS).coerceAtLeast(10),
            aroundStillM = o.optDouble("around_still_m", d.aroundStillM).takeIf { it.isFinite() && it > 0 } ?: d.aroundStillM,
            aroundSettleMin = o.optLong("around_settle_min", d.aroundSettleMin).coerceAtLeast(1),
            aroundHeartbeatS = o.optLong("around_heartbeat_s", d.aroundHeartbeatS).coerceAtLeast(300),
            heightRecentS = o.optLong("height_recent_s", d.heightRecentS).coerceAtLeast(1),
            moveDriftWindowS = o.optLong("move_drift_window_s", d.moveDriftWindowS).coerceAtLeast(10),
            moveDriftSigmas = o.optDouble("move_drift_sigmas", d.moveDriftSigmas).takeIf { it.isFinite() && it >= 0 } ?: d.moveDriftSigmas,
            pressureMoveHpa = o.optDouble("pressure_move_hpa", d.pressureMoveHpa).takeIf { it.isFinite() && it > 0 } ?: d.pressureMoveHpa,
            quickResumeS = o.optLong("quick_resume_s", d.quickResumeS).coerceAtLeast(0),
            quickResumeMotionN = o.optInt("quick_resume_motion_n", d.quickResumeMotionN).coerceAtLeast(1),
            quickResumeMotionS = o.optLong("quick_resume_motion_s", d.quickResumeMotionS).coerceAtLeast(1),
            waitAfterCloseMin = o.optLong("wait_after_close_min", d.waitAfterCloseMin).coerceAtLeast(0),
            motion = MotionSettings.from(o),
        )
    }

    fun parseArea(o: JSONObject): Area {
        val coords = o.getJSONArray("coordinates")
        val polys = when (o.getString("type")) {
            "Polygon" -> listOf(rings(coords))
            "MultiPolygon" -> (0 until coords.length()).map { rings(coords.getJSONArray(it)) }
            else -> error("unknown boundary type")
        }
        return Area(polys)
    }

    private fun rings(a: JSONArray): List<List<DoubleArray>> = (0 until a.length()).map { i ->
        val ring = a.getJSONArray(i)
        (0 until ring.length()).map { j ->
            val p = ring.getJSONArray(j)
            doubleArrayOf(p.getDouble(0), p.getDouble(1))
        }
    }

    // ------------------------------------------------------------------ outgoing

    fun point(f: Fix): JSONObject = JSONObject().apply {
        put("t", f.t)
        put("lat", f.lat)
        put("lon", f.lon)
        f.alt?.takeIf { it.isFinite() }?.let { put("alt", it) }
        f.p?.takeIf { it.isFinite() && it > 0 }?.let { put("p", it) }
        f.spd?.takeIf { it.isFinite() && it >= 0 }?.let { put("spd", it) }
        f.acc?.takeIf { it.isFinite() && it >= 0 }?.let { put("acc", it) }
    }

    fun live(p: LivePing): JSONObject = JSONObject().apply {
        put("t", p.t)
        put("batt", p.batt)
        put("state", p.state.wire)
        if (p.state == TrackerState.STOPPED) p.reason?.let { put("reason", it.wire) }
        put("low_power", p.lowPower)
        p.fault?.let { put("fault", it.wire) }
        p.resortId?.let { put("resort_id", it) }
        p.fix?.let { put("fix", point(it)) }
        p.pressure?.let { put("pressure", JSONObject().apply { put("t", it.t); put("p", it.p) }) }
        val off = p.fix == null && (p.state == TrackerState.WAITING || p.state == TrackerState.STOPPED)
        when {
            !off -> Unit
            p.backHome -> put("back_home", true)
            p.far != null -> put("far", JSONObject().apply {
                put("t", p.far.t)
                put("resort_id", p.far.resortId)
                put("resort_m", p.far.resortM.coerceAtLeast(0.0))
                p.far.lodgingM?.takeIf { it.isFinite() }?.let { put("lodging_m", it.coerceAtLeast(0.0)) }
            })
            p.away != null -> put("away", point(p.away))
        }
    }

    fun lodging(l: Lodging): String = JSONObject().apply {
        put("lat", l.lat); put("lon", l.lon); put("date", l.date); put("rode", l.rode)
    }.toString()

    fun parseLodging(text: String): Lodging? = runCatching {
        val o = JSONObject(text)
        Lodging(o.getDouble("lat"), o.getDouble("lon"), o.getString("date"), o.optBoolean("rode", false))
    }.getOrNull()

    fun away(a: AwayState): String = JSONObject().apply {
        put("ends_at", a.endsAt)
        put("next_at", a.nextAt)
        a.spot?.let { put("spot", point(it)) }
        put("spot_since", a.spotSince)
        a.last?.let { put("last", point(it)) }
        a.prev?.let { put("prev", point(it)) }
        put("prev_road", a.prevRoad)
        put("interval_ms", a.intervalMs)
        put("far", a.far)
        put("around", a.around)
        put("settled", a.settled)
        a.resortJson?.let { put("resort", it) }
    }.toString()

    fun parseAway(text: String): AwayState? = runCatching {
        val o = JSONObject(text)
        fun fix(k: String) = o.optJSONObject(k)?.let {
            Fix(
                it.getLong("t"), it.getDouble("lat"), it.getDouble("lon"),
                spd = if (it.has("spd")) it.getDouble("spd") else null,
                acc = if (it.has("acc")) it.getDouble("acc") else null,
            )
        }
        AwayState(
            endsAt = o.getLong("ends_at"),
            nextAt = o.optLong("next_at", 0),
            spot = fix("spot"),
            spotSince = o.optLong("spot_since", 0),
            last = fix("last"),
            resortJson = if (o.has("resort")) o.getString("resort") else null,
            prev = fix("prev"),
            prevRoad = o.optBoolean("prev_road", false),
            intervalMs = o.optLong("interval_ms", 0),
            far = o.optBoolean("far", false),
            around = o.optBoolean("around", false),
            settled = o.optBoolean("settled", false),
        )
    }.getOrNull()

    fun event(e: StateEvent): JSONObject = JSONObject().apply {
        put("id", e.id)
        put("t", e.t)
        put("type", "state")
        put("state", e.state.wire)
        if (e.state == TrackerState.STOPPED) e.reason?.let { put("reason", it.wire) }
        put("low_power", e.lowPower)
        e.fault?.let { put("fault", it.wire) }
        e.resortId?.let { put("resort_id", it) }
    }

    // ------------------------------------------------------------------ session (local only)

    fun session(s: Session): String = JSONObject().apply {
        put("state", s.state.name)
        put("reason", s.reason)
        s.stopReason?.let { put("stopReason", it.wire) }
        put("since", s.since)
        put("startedAt", s.startedAt)
        s.resortId?.let { put("resortId", it) }
        put("resortName", s.resortName)
        put("skiDate", s.skiDate)
        put("dayOverAt", s.dayOverAt)
        put("lowPower", s.lowPower)
        put("lastMoveAt", s.lastMoveAt)
        s.ref?.let { put("ref", point(it)) }
        put("beyond", s.beyond)
        put("lastGoodFixAt", s.lastGoodFixAt)
        s.outsideSince?.let { put("outsideSince", it) }
        put("outsideConfirmed", s.outsideConfirmed)
        s.lastFix?.let { put("lastFix", point(it)) }
        put("lastFixAt", s.lastFixAt)
        put("lastLiveAt", s.lastLiveAt)
        s.lastBattery?.let { put("lastBattery", it) }
        put("checking", s.checking)
        put("checkStartedAt", s.checkStartedAt)
        put("checkSawGood", s.checkSawGood)
        put("checkGoodFixes", s.checkGoodFixes)
        put("checkByMotion", s.checkByMotion)
        put("nextCheckAt", s.nextCheckAt)
        put("checkGapS", s.checkGapS)
        put("lastCheckEndAt", s.lastCheckEndAt)
        put("pausedNoFix", s.pausedNoFix)
        put("fixlessChecks", s.fixlessChecks)
        s.checkPressure?.let { put("checkPressure", it) }
        s.fault?.let { put("fault", it.wire) }
        put("faultSince", s.faultSince)
        put("waitEndsAt", s.waitEndsAt)
        put("waitCloseAt", s.waitCloseAt)
        put("checkStirred", s.checkStirred)
        put("quickResumed", s.quickResumed)
        put("fromWaiting", s.fromWaiting)
        put("rodeLift", s.rodeLift)
        s.lowBaroM?.takeIf { it.isFinite() }?.let { put("lowBaroM", it) }
        s.lowGpsM?.takeIf { it.isFinite() }?.let { put("lowGpsM", it) }
        put("dwellMs", s.dwellMs)
        put("dwellAt", s.dwellAt)
        put("heldStart", s.heldStart)
        put("batteryOkDate", s.batteryOkDate)
        put("rodeDate", s.rodeDate)
    }.toString()

    fun parseSession(text: String): Session {
        val o = JSONObject(text)
        return Session(
            state = runCatching { TrackerState.valueOf(o.getString("state")) }.getOrDefault(TrackerState.OFF),
            reason = o.optString("reason"),
            stopReason = StopReason.fromWire(o.optString("stopReason", "")),
            since = o.optLong("since"),
            startedAt = o.optLong("startedAt"),
            resortId = if (o.has("resortId")) o.getString("resortId") else null,
            resortName = o.optString("resortName"),
            skiDate = o.optString("skiDate", o.optString("localDate")),
            dayOverAt = o.optLong("dayOverAt"),
            lowPower = o.optBoolean("lowPower"),
            lastMoveAt = o.optLong("lastMoveAt"),
            ref = (o.optJSONObject("ref") ?: o.optJSONObject("anchor"))?.let(::parseFix),
            beyond = o.optInt("beyond"),
            lastGoodFixAt = o.optLong("lastGoodFixAt"),
            outsideSince = if (o.has("outsideSince")) o.getLong("outsideSince") else null,
            outsideConfirmed = o.optBoolean("outsideConfirmed"),
            lastFix = o.optJSONObject("lastFix")?.let(::parseFix),
            lastFixAt = o.optLong("lastFixAt"),
            lastLiveAt = o.optLong("lastLiveAt"),
            lastBattery = if (o.has("lastBattery")) o.getInt("lastBattery") else null,
            checking = o.optBoolean("checking"),
            checkStartedAt = o.optLong("checkStartedAt"),
            checkSawGood = o.optBoolean("checkSawGood"),
            checkGoodFixes = o.optInt("checkGoodFixes"),
            checkByMotion = o.optBoolean("checkByMotion"),
            nextCheckAt = o.optLong("nextCheckAt"),
            checkGapS = o.optLong("checkGapS"),
            lastCheckEndAt = o.optLong("lastCheckEndAt"),
            pausedNoFix = o.optBoolean("pausedNoFix"),
            fixlessChecks = o.optInt("fixlessChecks"),
            checkPressure = if (o.has("checkPressure")) o.getDouble("checkPressure") else null,
            fault = TrackerFault.fromWire(o.optString("fault", "")),
            faultSince = o.optLong("faultSince"),
            waitEndsAt = o.optLong("waitEndsAt"),
            waitCloseAt = o.optLong("waitCloseAt"),
            checkStirred = o.optBoolean("checkStirred"),
            quickResumed = o.optBoolean("quickResumed"),
            fromWaiting = o.optBoolean("fromWaiting"),
            rodeLift = o.optBoolean("rodeLift"),
            lowBaroM = if (o.has("lowBaroM")) o.getDouble("lowBaroM") else null,
            lowGpsM = if (o.has("lowGpsM")) o.getDouble("lowGpsM") else null,
            dwellMs = o.optLong("dwellMs"),
            dwellAt = o.optLong("dwellAt"),
            heldStart = o.optString("heldStart"),
            batteryOkDate = o.optString("batteryOkDate"),
            rodeDate = o.optString("rodeDate"),
        )
    }

    fun parseFix(o: JSONObject): Fix = Fix(
        t = o.getLong("t"),
        lat = o.getDouble("lat"),
        lon = o.getDouble("lon"),
        alt = if (o.has("alt")) o.getDouble("alt") else null,
        spd = if (o.has("spd")) o.getDouble("spd") else null,
        acc = if (o.has("acc")) o.getDouble("acc") else null,
        p = if (o.has("p")) o.getDouble("p") else null,
    )
}
