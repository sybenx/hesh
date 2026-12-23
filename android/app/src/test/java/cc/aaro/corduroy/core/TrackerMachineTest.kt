package cc.aaro.corduroy.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZonedDateTime
import kotlin.math.min

/** A made-up resort far from anyone's home: a 2 km square in a wilderness. */
private const val CLAT = 45.100
private const val CLON = -115.200
private const val EAST_EDGE = -115.185
private const val TZ = "America/Boise"

/** The phone's own zone is Boise too unless a test says otherwise, so tests never depend on the build machine's zone. */
class FakeClock(var t: Long, var z: ZoneId = ZoneId.of(TZ)) : Clock {
    override fun now() = t
    override fun zone(): ZoneId = z
    fun advance(ms: Long) {
        t += ms
    }
}

class FakeBattery(var percent: Int? = 80, var charging: Boolean = false) : BatterySource {
    override fun read() = percent?.let { Battery(it, charging) }
}

class FakePorts : TrackerPorts {
    var gpsOn = false
    var gpsInterval = 0L
    var gpsStarts = 0
    var motionArmed = false
    val recorded = mutableListOf<Fix>()
    val lives = mutableListOf<LivePing>()
    val events = mutableListOf<StateEvent>()
    val notices = mutableListOf<Pair<StopReason, String>>()
    var saved: Session? = null
    var wake: Long? = null
    var finishedCount = 0
    val logs = mutableListOf<String>()
    private var ids = 0

    override fun gps(on: Boolean, intervalMs: Long) {
        if (on && !gpsOn) gpsStarts++
        gpsOn = on
        if (on) gpsInterval = intervalMs
    }
    override fun motion(armed: Boolean) {
        motionArmed = armed
    }
    override fun record(fix: Fix) {
        recorded += fix
    }
    override fun live(ping: LivePing) {
        lives += ping
    }

    /** Hold the answers to [liveThen] pings in [answers] (run them to answer), instead of answering at once. */
    var holdAnswers = false
    val answers = mutableListOf<() -> Unit>()
    override fun liveThen(ping: LivePing, then: () -> Unit) {
        lives += ping
        if (holdAnswers) answers += then else then()
    }
    override fun event(e: StateEvent) {
        events += e
    }
    override fun notifyStopped(reason: StopReason, title: String, text: String) {
        notices += reason to title
        noticeTexts += text
    }
    val noticeTexts = mutableListOf<String>()
    /** Auto start is on: leaving the resort waits for the way back up. */
    var waitAgain = false
    override fun waitAfterLeaving() = waitAgain
    /** This wait is auto start's: leaving the area around every resort ends it. */
    var endsOnLeaving = false
    override fun waitEndsOnLeaving() = endsOnLeaving
    override fun save(s: Session) {
        saved = s
    }
    var savedResort: ResortInfo? = null
    override fun saveResort(r: ResortInfo?) {
        savedResort = r
    }
    override fun wakeAt(t: Long?) {
        wake = t
    }
    var waitingChecks = 0
    override fun waitingCheck() {
        waitingChecks++
    }
    override fun finished() {
        finishedCount++
    }
    val awayBegins = mutableListOf<Long>()
    val awayEnds = mutableListOf<Boolean>()
    var lodgingNow: Lodging? = null
    override fun lodging() = lodgingNow
    override fun saveLodging(l: Lodging) {
        lodgingNow = l
    }
    var awayLeft: ResortInfo? = null
    override fun awayBegin(endsAt: Long, left: ResortInfo?) {
        awayBegins += endsAt
        awayLeft = left
    }
    var lodgingReturns = 0
    override fun backAtLodging() {
        lodgingReturns++
    }
    override fun awayEnd(lastPing: Boolean, riding: Boolean) {
        awayEnds += lastPing
    }
    override fun log(msg: String) {
        logs += msg
    }
    override fun newId() = "id-${ids++}"
}

/** A copy of this boundary moved east by [dLon] degrees. */
fun Area.shifted(dLon: Double) = Area(polygons.map { poly -> poly.map { ring -> ring.map { doubleArrayOf(it[0] + dLon, it[1]) } } })

class TrackerMachineTest {

    private val area = Area(
        listOf(
            listOf(
                listOf(
                    doubleArrayOf(-115.215, 45.090), doubleArrayOf(-115.185, 45.090),
                    doubleArrayOf(-115.185, 45.110), doubleArrayOf(-115.215, 45.110),
                    doubleArrayOf(-115.215, 45.090),
                ),
            ),
        ),
    )
    private val tunables = Tunables() // contract defaults
    private val today = LocalDate.of(2026, 12, 7)
    private val peakJson =
        """{"type":"Polygon","coordinates":[[[-115.215,45.09],[-115.185,45.09],[-115.185,45.11],[-115.215,45.11],[-115.215,45.09]]]}"""
    private val peak = ResortInfo("resort-peak", "Test Peak", TZ, "16:00", 500.0, peakJson, area)

    /** A second made-up resort 50 km north, in another zone. */
    private val ridgeJson =
        """{"type":"Polygon","coordinates":[[[-115.215,45.54],[-115.185,45.54],[-115.185,45.56],[-115.215,45.56],[-115.215,45.54]]]}"""
    private val ridge = ResortInfo(
        "resort-ridge", "Other Ridge", "America/Los_Angeles", "16:00", 200.0, ridgeJson,
        Json.parseArea(org.json.JSONObject(ridgeJson)),
    )
    private val config = TrackerConfig("rider-1", 0, listOf(peak), tunables)

    /** 9:00 am resort time on the test day. */
    private val nineAm = ZonedDateTime.of(today.atTime(9, 0), ZoneId.of(TZ)).toInstant().toEpochMilli()

    /** Day over at each resort on the test day: lifts close at 4:00 pm, plus 90 min, in the resort's own zone. */
    private val peakOver = ZonedDateTime.of(today.atTime(17, 30), ZoneId.of(TZ)).toInstant().toEpochMilli()
    private val ridgeOver = ZonedDateTime.of(today.atTime(17, 30), ZoneId.of("America/Los_Angeles")).toInstant().toEpochMilli()

    private lateinit var clock: FakeClock
    private lateinit var battery: FakeBattery
    private lateinit var ports: FakePorts
    private lateinit var m: TrackerMachine

    @Before
    fun setUp() {
        clock = FakeClock(nineAm)
        battery = FakeBattery()
        ports = FakePorts()
        m = TrackerMachine(clock, battery, ports)
    }

    private fun fix(
        lat: Double = CLAT,
        lon: Double = CLON,
        acc: Double? = 5.0,
        spd: Double? = 0.0,
        spdAcc: Double? = null,
        alt: Double? = 2500.0,
        p: Double? = 750.0,
    ) = Fix(t = clock.now(), lat = lat, lon = lon, alt = alt, spd = spd, acc = acc, p = p, spdAcc = spdAcc)

    /** One fix per second for [seconds] (null = no fix that second), ticking like the service does. */
    private fun feed(seconds: Int, make: (Int) -> Fix?) {
        for (i in 0 until seconds) {
            clock.advance(1000)
            make(i)?.let { m.onFix(it) }
            m.tick()
        }
    }

    private fun started(cfg: TrackerConfig = config): TrackerMachine {
        assertEquals(StartResult.Started, m.start(cfg, fix()))
        return m
    }

    private fun pausedStill(): TrackerMachine {
        started()
        feed(125) { fix() }
        assertEquals(TrackerState.PAUSED, m.session.state)
        return m
    }

    /** Runs the clock to the machine's next wake-up and ticks. */
    private fun wake() {
        clock.t = ports.wake!!
        m.tick()
    }

    // ---------------------------------------------------------------- START

    @Test fun startInsideGoesRiding() {
        started()
        assertEquals(TrackerState.RIDING, m.session.state)
        assertTrue(ports.gpsOn)
        assertEquals(1000L, ports.gpsInterval)
        assertFalse(ports.motionArmed)
        assertEquals(1, ports.recorded.size)
        assertEquals(TrackerState.RIDING, ports.events.single().state)
        val ping = ports.lives.single()
        assertEquals(TrackerState.RIDING, ping.state)
        assertNotNull(ping.fix)
        assertEquals(TrackerState.RIDING, ports.saved!!.state)
        assertNotNull(ports.wake)
    }

    @Test fun startOutsideEveryResortWaits() {
        // Contract 0.8.0: no longer refused. Waits, with GPS off between checks.
        val r = m.start(config, fix(lon = EAST_EDGE + 0.03)) // about 2.4 km east of the edge
        assertEquals(StartResult.Waiting, r)
        assertEquals(TrackerState.WAITING, m.session.state)
        assertNull(m.session.resortId)
        assertNull(m.resort)
        assertFalse(ports.gpsOn)
        assertFalse(ports.motionArmed)
        assertTrue(ports.recorded.isEmpty())
        assertTrue("waiting goes by live ping only", ports.events.isEmpty())
        val ping = ports.lives.single()
        assertEquals(TrackerState.WAITING, ping.state)
        assertNull(ping.fix)
        assertNull(ping.resortId)
        val json = Json.live(ping)
        assertEquals("waiting", json.getString("state"))
        assertFalse(json.has("fix") || json.has("resort_id") || json.has("reason"))
        assertEquals(nineAm + tunables.waitingCheckS * 1000, m.session.nextCheckAt)
        assertEquals("gives up when Test Peak's day is over", peakOver, m.session.waitEndsAt)
        assertEquals(nineAm + tunables.waitingCheckS * 1000, ports.wake)
        assertEquals(TrackerState.WAITING, ports.saved!!.state)
        assertEquals(0, ports.finishedCount)
    }

    @Test fun startInsideBufferWorks() {
        assertEquals(StartResult.Started, m.start(config, fix(lon = EAST_EDGE + 0.0038))) // 300 m out, buffer 500 m
    }

    @Test fun roughStartFixRidesOnlyWithinItsAccuracyAndCountsAsFromWaiting() {
        // 100 m past boundary plus buffer, accuracy 150 m: could be inside, so START goes ahead...
        val near = fix(lon = EAST_EDGE + 0.0076, acc = 150.0)
        assertEquals(StartResult.Started, m.start(config, near))
        assertEquals(TrackerState.RIDING, m.session.state)
        // ...as if begun from Waiting (0.8.5), so leaving before it counts as real is a drive-by.
        assertTrue(m.session.fromWaiting)
        // That position is never recorded or sent. The server hears a waiting ping first, then the riding event.
        assertTrue(ports.recorded.isEmpty())
        val first = ports.lives.single()
        assertEquals(TrackerState.WAITING, first.state)
        assertNull(first.fix)
        assertNull(first.resortId)
        assertEquals(TrackerState.RIDING, ports.events.single().state)
        assertEquals("resort-peak", ports.events.single().resortId)
        // The riding ping waits for an inside fix.
        clock.advance(1000)
        m.onFix(fix())
        assertEquals(2, ports.lives.size)
        assertEquals(TrackerState.RIDING, ports.lives.last().state)
        assertNotNull(ports.lives.last().fix)
        // A rough fix 1 km out with 150 m accuracy counts as outside: it waits for a resort.
        val m2 = TrackerMachine(clock, battery, FakePorts())
        assertEquals(StartResult.Waiting, m2.start(config, fix(lon = EAST_EDGE + 0.019, acc = 150.0)))
        // A rough fix whose center is inside is an ordinary START.
        val ports3 = FakePorts()
        val m3 = TrackerMachine(clock, battery, ports3)
        assertEquals(StartResult.Started, m3.start(config, fix(lon = EAST_EDGE + 0.003, acc = 80.0)))
        assertFalse(m3.session.fromWaiting)
        assertEquals(listOf(TrackerState.RIDING), ports3.lives.map { it.state })
        assertEquals(listOf(TrackerState.RIDING), ports3.events.map { it.state })
    }

    @Test fun anAutoStartInsideCountsAsFromWaiting() {
        // 0.8.6: a geofence started it, so a pass on a nearby road stays a drive-by.
        assertEquals(StartResult.Started, m.start(config, fix(), auto = true))
        assertEquals(TrackerState.RIDING, m.session.state)
        assertTrue(m.session.fromWaiting)
        assertTrue(m.session.reason.startsWith("Arrived at"))
        // On the wire it arrives the way a waiting tracker does: a waiting ping, then riding.
        assertEquals(TrackerState.WAITING, ports.lives.first().state)
        assertEquals(TrackerState.RIDING, ports.events.single().state)
        // Outside every resort it waits, like START.
        val m2 = TrackerMachine(clock, battery, FakePorts())
        assertEquals(StartResult.Waiting, m2.start(config, fix(lon = EAST_EDGE + 0.019), auto = true))
    }

    @Test fun aRoughFixStartRidesOnTheWireOnlyOnceTheWaitingPingIsAnswered() {
        ports.holdAnswers = true
        assertEquals(StartResult.Started, m.start(config, fix(lon = EAST_EDGE + 0.0076, acc = 150.0)))
        assertEquals(TrackerState.WAITING, ports.lives.single().state)
        assertTrue("no state event before the answer", ports.events.isEmpty())
        // It records from the first inside fix, but nothing more goes out until the answer.
        feed(20) { i -> fix(lat = CLAT + i * 0.0003, spd = 5.0, spdAcc = 1.0) }
        battery.percent = 15
        m.onBattery(battery.read()!!)
        assertTrue(m.session.lowPower)
        assertEquals(20, ports.recorded.size)
        assertEquals(1, ports.lives.size)
        assertTrue(ports.events.isEmpty())
        // Answered: the riding event with the session resort, then the riding ping with its fix.
        ports.answers.single().invoke()
        val ev = ports.events.single()
        assertEquals(TrackerState.RIDING, ev.state)
        assertEquals("resort-peak", ev.resortId)
        assertTrue("as things are now", ev.lowPower)
        assertEquals(2, ports.lives.size)
        val ping = ports.lives.last()
        assertEquals(TrackerState.RIDING, ping.state)
        assertEquals("resort-peak", ping.resortId)
        assertEquals(ports.recorded.last(), ping.fix)
        assertEquals("", ports.saved!!.heldStart)
        // From here it is an ordinary session.
        feed(60) { i -> fix(lat = CLAT + 0.006 - i * 0.0001, spd = 5.0, spdAcc = 1.0) }
        assertTrue(ports.lives.size > 2)
    }

    @Test fun aStopBeforeTheWaitingPingIsAnsweredSendsOnlyTheStoppedPing() {
        ports.holdAnswers = true
        m.start(config, fix(lon = EAST_EDGE + 0.0076, acc = 150.0))
        m.stopByUser()
        assertEquals(TrackerState.STOPPED, m.session.state)
        assertEquals(listOf(TrackerState.WAITING, TrackerState.STOPPED), ports.lives.map { it.state })
        assertTrue("to the server it was a stop from waiting", ports.events.isEmpty())
        // A late answer changes nothing, not even for the next START's own wait.
        m.start(config, fix(lon = EAST_EDGE + 0.0076, acc = 150.0))
        ports.answers.first().invoke()
        assertTrue(ports.events.isEmpty())
        assertEquals(TrackerState.WAITING, ports.lives.last().state)
        ports.answers.last().invoke()
        assertEquals(TrackerState.RIDING, ports.events.single().state)
    }

    @Test fun aHeldStartGoesOutAfterARestart() {
        ports.holdAnswers = true
        m.start(config, fix(lon = EAST_EDGE + 0.0076, acc = 150.0))
        feed(15) { i -> fix(lat = CLAT + i * 0.0003, spd = 5.0, spdAcc = 1.0) }
        val saved = Json.parseSession(Json.session(ports.saved!!))
        assertTrue(saved.heldStart.isNotEmpty())
        assertNotNull(saved.lastFix)
        // The process died before the answer came. Picked up, the waiting ping is not sent again.
        val ports2 = FakePorts()
        clock.advance(5000)
        TrackerMachine(clock, battery, ports2).restore(config, saved, savedResort = peak)
        assertEquals(TrackerState.RIDING, ports2.events.single().state)
        assertEquals(listOf(TrackerState.RIDING), ports2.lives.map { it.state })
        assertEquals("", ports2.saved!!.heldStart)
    }

    @Test fun startNeedsNoMapsOrTripButOpenLifts() {
        // Contract 0.8.0: no settings or no maps yet is no refusal; it waits for them.
        assertEquals(StartResult.Waiting, TrackerMachine(clock, battery, FakePorts()).start(null, fix()))
        assertEquals(StartResult.Waiting, TrackerMachine(clock, battery, FakePorts()).start(config.copy(resorts = emptyList()), fix()))
        // Contract 0.5: no trip to set up. Any resort with a map works, any day.
        assertEquals(StartResult.Started, TrackerMachine(clock, battery, FakePorts()).start(config, fix()))
        clock.t = nineAm + (8 * 60 + 31) * 60_000L // 5:31 pm: lifts closed at 4:00 plus 90 min, at every resort
        val r2 = m.start(config, fix()) as StartResult.Refused
        assertTrue(r2.why, r2.why.contains("closed"))
        assertEquals(StopReason.DAY_OVER, r2.reason)
        assertEquals(TrackerState.OFF, m.session.state)
        assertTrue(ports.lives.isEmpty() && ports.events.isEmpty())
    }

    @Test fun startRefusedWhenClosingTimeOrZoneCannotBeRead() {
        // Contract 0.3.2: no fallback to UTC or 4 pm.
        val badClose = config.copy(resorts = listOf(peak.copy(liftsClose = "4pm")))
        assertTrue(m.start(badClose, fix()) is StartResult.Refused)
        val badZone = config.copy(resorts = listOf(peak.copy(timezone = "Mountain/Nowhere")))
        assertTrue(m.start(badZone, fix()) is StartResult.Refused)
        assertEquals(TrackerState.OFF, m.session.state)
    }

    // ---------------------------------------------------------------- session resort (contract 0.5)

    private val both = TrackerConfig("rider-1", 0, listOf(peak, ridge), tunables)

    @Test fun startPicksTheResortTheRiderIsAt() {
        assertEquals(StartResult.Started, m.start(both, fix(lat = 45.55, lon = -115.2)))
        assertEquals("resort-ridge", m.session.resortId)
        assertEquals("Other Ridge", m.session.resortName)
        assertEquals(ridge, ports.savedResort)
        // Day over in that resort's own zone: 4:00 pm plus 90 min, Los Angeles time.
        val over = ZonedDateTime.of(today.atTime(17, 30), ZoneId.of("America/Los_Angeles")).toInstant().toEpochMilli()
        assertEquals(over, m.session.dayOverAt)
    }

    @Test fun overlappingResortsPickTheNearestBoundary() {
        // Inside Test Peak, and within a wide buffer of a neighbour whose edge is 1.2 km away.
        val neighbour = ridge.copy(id = "resort-next", bufferM = 5000.0, area = area.shifted(0.03))
        val cfg = TrackerConfig("rider-1", 0, listOf(neighbour, peak), tunables)
        assertEquals(StartResult.Started, m.start(cfg, fix()))
        assertEquals("resort-peak", m.session.resortId)
    }

    @Test fun resortIdGoesOnEveryPingAndEvent() {
        m.start(both, fix())
        feed(130) { fix() } // paused
        m.onMotion()
        clock.advance(1000); m.onFix(fix(lat = CLAT + 0.003)) // riding again
        battery.percent = 15; m.onBattery(battery.read()!!) // low power: same-state event
        m.stopByUser()
        assertTrue(ports.lives.size >= 4 && ports.lives.all { it.resortId == "resort-peak" })
        assertTrue(ports.events.size >= 5 && ports.events.all { it.resortId == "resort-peak" })
        assertEquals("resort-peak", Json.live(ports.lives.last()).getString("resort_id"))
        assertEquals("resort-peak", Json.event(ports.events.last()).getString("resort_id"))
    }

    @Test fun theSessionResortGovernsTheOutsideRule() {
        m.start(both, fix()) // at Test Peak
        // Drives to Other Ridge, which has a map too: still outside the session resort, so it stops.
        feed(70) { i -> fix(lat = 45.53 + i * 0.0002) }
        feed(400) { i -> fix(lat = 45.55, lon = -115.2 + (i % 2) * 0.0001) }
        assertEquals(StopReason.BOUNDARY, m.session.stopReason)
        assertTrue("nothing at the other resort was recorded", ports.recorded.all { it.lat < 45.2 })
    }

    @Test fun theSessionResortSurvivesARestartEvenIfTheMapsChange() {
        m.start(both, fix(lat = 45.55, lon = -115.2))
        val saved = Json.parseSession(Json.session(ports.saved!!))
        val savedResort = Json.parseResort(Json.resort(ports.savedResort!!))!!
        assertEquals("resort-ridge", savedResort.id)
        // The server no longer lists Other Ridge; the session keeps the copy saved at START.
        val ports2 = FakePorts()
        val m2 = TrackerMachine(clock, battery, ports2)
        m2.restore(config, saved, savedResort)
        assertEquals("resort-ridge", m2.resort?.id)
        clock.advance(1000); m2.onFix(fix(lat = 45.55, lon = -115.2))
        assertEquals(1, ports2.recorded.size)
        // A new config without it keeps it too, and still only takes the tunables.
        m2.updateConfig(config.copy(tunables = tunables.copy(liveIntervalS = 20)))
        assertEquals("resort-ridge", m2.resort?.id)
        assertEquals(20L, m2.config!!.tunables.liveIntervalS)
    }

    @Test fun startWithoutAFixLooksAgainAtOnce() {
        // No fix within start_fix_timeout_s (slow GPS at the lift): it waits (contract 0.8.0), and the
        // first check runs right away instead of waiting_check_s later.
        assertEquals(StartResult.Waiting, m.start(config, null))
        assertEquals(TrackerState.WAITING, m.session.state)
        assertEquals(nineAm, m.session.nextCheckAt)
        assertEquals(nineAm, ports.wake)
        m.tick()
        assertTrue(m.session.checking)
        assertTrue(ports.gpsOn)
        assertEquals(1, ports.waitingChecks)
        clock.advance(2000); m.onFix(fix())
        assertEquals(TrackerState.RIDING, m.session.state)
        assertEquals("resort-peak", m.session.resortId)
        // Clearly outside every resort keeps the full gap (startOutsideEveryResortWaits), and so does a
        // drive-by (aDriveByWaitsTheFullGap).
    }

    @Test fun startNeedsBatteryButNoLocation() {
        battery.percent = 10 // at the stop percent counts
        val r = m.start(config, fix()) as StartResult.Refused
        assertEquals(StopReason.LOW_BATTERY, r.reason)
        assertEquals(TrackerState.OFF, m.session.state)
        battery.charging = true
        assertEquals(StartResult.Started, m.start(config, fix()))
    }

    // ---------------------------------------------------------------- movement and pause

    @Test fun stillForPauseWindowGoesPaused() {
        started()
        feed(118) { i -> fix(lat = CLAT + (i % 3) * 0.00003) } // a few meters of jitter
        assertEquals(TrackerState.RIDING, m.session.state)
        feed(3) { fix() }
        assertEquals(TrackerState.PAUSED, m.session.state)
        assertFalse(ports.gpsOn)
        assertTrue(ports.motionArmed)
        assertEquals(TrackerState.PAUSED, ports.events.last().state)
        assertEquals(TrackerState.PAUSED, ports.lives.last().state)
        assertTrue(m.session.reason, m.session.reason.startsWith("No movement for 2 min"))
    }

    @Test fun noFixesAtAllAlsoPausesAndSaysSo() {
        started()
        feed(121) { null } // indoors, GPS finds nothing
        assertEquals(TrackerState.PAUSED, m.session.state)
        assertTrue(m.session.reason, m.session.reason.startsWith("Lost your location"))
        assertTrue(m.session.pausedNoFix)
    }

    @Test fun movingKeepsRiding() {
        started()
        feed(600) { i -> fix(lat = 45.095 + i * 0.00001) } // about 1 m/s down the hill, inside
        assertEquals(TrackerState.RIDING, m.session.state)
        assertEquals(601, ports.recorded.size)
    }

    @Test fun speedWithGoodAccuracyCountsAsMovement() {
        started()
        // On a slow lift that barely moves 30 m per pause window, a trustworthy speed keeps it Riding.
        feed(300) { i -> fix(lat = CLAT + i * 0.0000005, spd = 2.0, spdAcc = 0.5, acc = 8.0) }
        assertEquals(TrackerState.RIDING, m.session.state)
        // The same speed on a rough fix (worse than good_fix_accuracy_m) does not count.
        val m2 = TrackerMachine(clock, battery, FakePorts())
        m2.start(config, fix())
        for (i in 0 until 130) {
            clock.advance(1000)
            m2.onFix(fix(spd = 2.0, spdAcc = 0.5, acc = 35.0)); m2.tick()
        }
        assertEquals(TrackerState.PAUSED, m2.session.state)
    }

    @Test fun badFixesAreNotRecorded() {
        started()
        val before = ports.recorded.size
        clock.advance(1000); m.onFix(fix(acc = 150.0)) // worse than record_max_accuracy_m
        clock.advance(1000); m.onFix(fix(acc = 60.0)) // rough but recordable
        assertEquals(before + 1, ports.recorded.size)
        assertEquals(60.0, ports.recorded.last().acc!!, 0.0)
    }

    // ---------------------------------------------------------------- paused checks

    @Test fun motionWhilePausedTriggersACheckNotADirectResume() {
        pausedStill()
        clock.advance(5_000)
        m.onMotion()
        assertEquals("still paused: a motion signal only starts a GPS check", TrackerState.PAUSED, m.session.state)
        assertTrue(ports.gpsOn)
        assertTrue(m.session.checking)
        clock.advance(1000)
        m.onFix(fix(lat = CLAT + 0.002)) // 220 m from the pause spot, sharp fix
        assertEquals(TrackerState.RIDING, m.session.state)
        assertEquals("Moving again", m.session.reason)
        assertNotNull(ports.lives.last().fix)
        assertFalse(ports.motionArmed)
    }

    @Test fun checksDoubleWhileTheRiderStaysPutAndPingEachTime() {
        pausedStill()
        val pausedAt = m.session.since
        val gaps = mutableListOf<Long>()
        var lastEnd = pausedAt
        repeat(6) {
            wake() // check starts
            assertTrue(m.session.checking)
            gaps += (clock.now() - lastEnd) / 1000
            val pings = ports.lives.size
            clock.advance(2000)
            m.onFix(fix()) // sharp fix at the same spot ends the check early
            assertFalse(m.session.checking)
            assertFalse(ports.gpsOn)
            assertTrue(ports.motionArmed)
            assertEquals("a live ping after each check", pings + 1, ports.lives.size)
            assertEquals(TrackerState.PAUSED, ports.lives.last().state)
            lastEnd = clock.now()
        }
        assertEquals(listOf(30L, 60L, 120L, 240L, 300L, 300L), gaps)
        // A motion signal right after a check does not start another one at once: the next comes at the minimum gap.
        m.onMotion()
        assertFalse(m.session.checking)
        assertEquals(lastEnd + tunables.pausedCheckMinS * 1000, m.session.nextCheckAt)
        // Later, a motion signal starts a check right away and resets the gap to the minimum.
        clock.advance(tunables.pausedCheckMinS * 1000 - 5000)
        m.onMotion()
        assertFalse(m.session.checking)
        clock.advance(5000)
        m.onMotion()
        assertTrue(m.session.checking)
        repeat(10) { clock.advance(1000); m.onFix(fix()) }
        assertFalse(m.session.checking)
        // 0.9.19: the check saw the rider in the same spot, so fidgeting keeps the gap where it was.
        assertEquals("a motion check that finds no real move keeps the gap", 300L, m.session.checkGapS)
    }

    // ---------------------------------------------------------------- 0.9.19 reliability

    /** Rough fixes (battery saver, 60-100 m) along a slow run: Riding holds, no false pause. */
    @Test fun roughFixesThatDriftCountAsMoving() {
        started()
        val noise = listOf(0.0, 0.0006, -0.0005, 0.0003, -0.0007, 0.0004)
        // 3 m/s north, a fix every 6 s at 80 m accuracy, wandering up to 75 m either way.
        feed(300) { i -> if (i % 6 != 0) null else fix(lat = CLAT - 0.005 + i * 3.0 / 111_000 + noise[(i / 6) % noise.size], acc = 80.0) }
        assertEquals(TrackerState.RIDING, m.session.state)
        assertTrue(ports.logs.any { it.startsWith("Rough fixes drifted") })
    }

    /** The same rough fixes around one spot are no movement: the pause still comes. */
    @Test fun roughFixesAroundOneSpotStillPause() {
        started()
        val noise = listOf(0.0, 0.0006, -0.0005, 0.0003, -0.0007, 0.0004)
        feed(180) { i -> if (i % 6 != 0) null else fix(lat = CLAT + noise[(i / 6) % noise.size], lon = CLON + noise[(i / 6 + 2) % noise.size], acc = 80.0) }
        assertEquals(TrackerState.PAUSED, m.session.state)
    }

    /** A gondola with no usable fixes: the barometer climbing keeps it Riding. */
    @Test fun barometerClimbCountsAsMovingWhileRiding() {
        started()
        var p = 760.0
        feed(400) { p -= 0.1; m.onPressure(p); null }
        assertEquals(TrackerState.RIDING, m.session.state)
        // At the top it steadies: paused once nothing moved for the pause window.
        feed(200) { m.onPressure(p); null }
        assertEquals(TrackerState.PAUSED, m.session.state)
    }

    /** A pause older than quick_resume_s: a barometer change starts a check at once instead of waiting for the next one. */
    @Test fun barometerChangeWhilePausedStartsACheck() {
        started(config.copy(tunables = tunables.copy(quickResumeS = 0)))
        m.onPressure(750.0)
        feed(125) { fix() }
        assertEquals(TrackerState.PAUSED, m.session.state)
        wake(); clock.advance(2000); m.onFix(fix()) // a check in the same spot
        assertFalse(m.session.checking)
        clock.advance(5000); m.onPressure(750.1)
        assertFalse("small changes are weather", m.session.checking)
        clock.advance(6000); m.onPressure(749.5)
        assertTrue(m.session.checking)
        assertTrue(ports.gpsOn)
        assertEquals(TrackerState.PAUSED, m.session.state)
        // That check ends with the gap back at the minimum: the barometer moved.
        clock.advance(tunables.gpsWindowS * 1000L); m.tick()
        assertEquals(tunables.pausedCheckMinS, m.session.checkGapS)
    }

    /** A young pause resumes on the barometer at once, but only once until a fix shows movement. */
    @Test fun youngPauseResumesOnTheBarometerOnce() {
        m.onPressure(750.0)
        pausedStill()
        clock.advance(10_000); m.onPressure(749.5) // on the chair: 4 m up
        assertEquals(TrackerState.RIDING, m.session.state)
        assertTrue(m.session.quickResumed)
        assertTrue(ports.gpsOn)
        // Only the stairs in the lodge: paused again, and the next stairs only start a check.
        feed(125) { m.onPressure(749.5); fix() }
        assertEquals(TrackerState.PAUSED, m.session.state)
        clock.advance(10_000); m.onPressure(749.0)
        assertEquals(TrackerState.PAUSED, m.session.state)
        assertTrue(m.session.checking)
    }

    @Test fun steadyMotionResumesAYoungPause() {
        pausedStill()
        m.onMotion()
        assertEquals(TrackerState.PAUSED, m.session.state)
        clock.advance(20_000); m.onMotion()
        assertEquals(TrackerState.PAUSED, m.session.state)
        clock.advance(20_000); m.onMotion()
        assertEquals(TrackerState.RIDING, m.session.state)
        assertTrue(m.session.quickResumed)
        // A fix that moves confirms it.
        feed(20) { i -> fix(lat = CLAT + i * 10.0 / 111_000, spd = 10.0, spdAcc = 1.0) }
        assertFalse(m.session.quickResumed)
    }

    @Test fun steadyMotionInAnOldPauseOnlyChecks() {
        pausedStill()
        clock.advance((tunables.quickResumeS + 1) * 1000)
        repeat(3) { clock.advance(20_000); m.onMotion() }
        assertEquals(TrackerState.PAUSED, m.session.state)
    }

    /** A motion check that sees a move farther than the fix's own accuracy (but not out of the spot) looks again soon. */
    @Test fun aRealSmallMoveResetsTheGapButFidgetingDoesNot() {
        pausedStill()
        wake(); clock.advance(2000); m.onFix(fix())
        assertEquals(60L, m.session.checkGapS)
        clock.advance(31_000); m.onMotion()
        assertTrue(m.session.checking)
        repeat(12) { clock.advance(1000); m.onFix(fix(lat = CLAT + 20.0 / 111_000)) } // 20 m over, accuracy 5 m
        assertEquals(TrackerState.PAUSED, m.session.state)
        assertFalse(m.session.checking)
        assertEquals(tunables.pausedCheckMinS, m.session.checkGapS)
    }

    @Test fun aFixHandedOverTwiceIsRecordedOnce() {
        started()
        clock.advance(1000)
        val f = fix(lat = CLAT + 0.0001)
        m.onFix(f)
        m.onFix(f)
        clock.advance(1000)
        m.onFix(f)
        assertEquals(2, ports.recorded.size) // the start fix and this one
    }

    /** 0.9.19: leaving at 3:50 pm waits only until the lifts close at 4:00, not until every resort's day is over. */
    @Test fun waitingAfterLeavingEndsWhenTheLiftsClose() {
        ports.waitAgain = true
        clock.t = ZonedDateTime.of(today.atTime(15, 40), ZoneId.of(TZ)).toInstant().toEpochMilli()
        started()
        feed(301) { i -> fix(lon = farEast + i * 0.00001) }
        assertEquals(TrackerState.WAITING, m.session.state)
        val close = ZonedDateTime.of(today.atTime(16, 0), ZoneId.of(TZ)).toInstant().toEpochMilli()
        assertEquals(close, m.session.waitEndsAt)
        clock.t = close
        m.tick()
        assertEquals(TrackerState.STOPPED, m.session.state)
        assertEquals(StopReason.DAY_OVER, m.session.stopReason)
    }

    @Test fun leavingAfterTheLiftsClosedDoesNotWait() {
        ports.waitAgain = true
        clock.t = ZonedDateTime.of(today.atTime(16, 10), ZoneId.of(TZ)).toInstant().toEpochMilli()
        started()
        feed(301) { i -> fix(lon = farEast + i * 0.00001) }
        assertEquals(TrackerState.STOPPED, m.session.state)
        assertEquals(StopReason.BOUNDARY, m.session.stopReason)
    }

    @Test fun twoHourLunchNeverStopsTracking() {
        pausedStill()
        val lunchEnd = clock.now() + 2 * 3_600_000L
        while (clock.now() < lunchEnd) {
            wake()
            if (m.session.checking) {
                clock.advance(3000); m.onFix(fix())
            }
        }
        assertEquals(TrackerState.PAUSED, m.session.state)
        assertTrue(ports.notices.isEmpty())
    }

    @Test fun checkWithoutAGoodFixTimesOut() {
        pausedStill()
        wake()
        assertTrue(ports.gpsOn)
        clock.advance(1000); m.onFix(fix(acc = 200.0)) // too rough to judge
        assertTrue(ports.gpsOn)
        clock.advance(tunables.gpsWindowS * 1000)
        m.tick()
        assertFalse(ports.gpsOn)
        assertEquals(TrackerState.PAUSED, m.session.state)
    }

    // ---------------------------------------------------------------- boundary

    /** In the buffer, about 160 m past the boundary itself: the village. */
    private val village = EAST_EDGE + 0.002

    @Test fun offTheSkiAreaGpsRunsSlowAndComesBackOnIt() {
        started()
        assertEquals(tunables.fixIntervalMs, ports.gpsInterval)
        val before = ports.recorded.size
        feed(3) { fix(lon = village) }
        assertTrue(m.session.offArea)
        assertEquals(tunables.offAreaFixIntervalMs, ports.gpsInterval)
        assertEquals(TrackerState.RIDING, m.session.state)
        assertTrue("still recorded, just slower", ports.recorded.size > before)
        // A rough fix near the edge doesn't count as leaving.
        feed(1) { fix() }
        assertFalse(m.session.offArea)
        feed(1) { fix(lon = EAST_EDGE + 0.0004, acc = 45.0) }
        assertFalse(m.session.offArea)
        assertEquals(tunables.fixIntervalMs, ports.gpsInterval)
    }

    @Test fun offTheSkiAreaOnLowBatteryTakesTheSlowerRate() {
        started()
        battery.percent = 15
        m.onBattery(battery.read()!!)
        feed(2) { fix(lon = village) }
        assertEquals(maxOf(tunables.offAreaFixIntervalMs, tunables.batteryLowFixIntervalMs), ports.gpsInterval)
    }


    private val farEast = EAST_EDGE + 0.02 // about 1.1 km past boundary plus buffer

    @Test fun outsideFiveMinutesStopsWithNotification() {
        started()
        val before = ports.recorded.size
        feed(299) { i -> fix(lon = farEast + i * 0.00001) }
        assertEquals(TrackerState.RIDING, m.session.state)
        feed(2) { i -> fix(lon = farEast + i * 0.00001) }
        assertEquals(TrackerState.STOPPED, m.session.state)
        assertEquals(StopReason.BOUNDARY, m.session.stopReason)
        assertEquals(StopReason.BOUNDARY, ports.notices.single().first)
        assertFalse(ports.gpsOn)
        assertFalse(ports.motionArmed)
        assertEquals(1, ports.finishedCount)
        assertNull(ports.wake)
        assertEquals("nothing from outside is recorded", before, ports.recorded.size)
        assertTrue(ports.lives.all { it.fix == null || area.distanceOutsideM(it.fix!!.lat, it.fix!!.lon) <= 500 })
        val last = ports.lives.last()
        assertEquals(TrackerState.STOPPED, last.state)
        assertEquals(StopReason.BOUNDARY, last.reason)
        assertEquals(StopReason.BOUNDARY, ports.events.last().reason)
        // 0.9.4: away pings until an hour after the left resort's lifts close, measured from its boundary.
        assertEquals(listOf(AwayRules.endsAt(m.session.dayOverAt, tunables)), ports.awayBegins)
        assertEquals(m.session.dayOverAt - 30 * 60_000, ports.awayBegins.single())
        assertNotNull(ports.awayLeft?.area)
    }

    @Test fun stopByTheRiderEndsAwayWithTheTrackersOwnPing() {
        started()
        assertEquals("starting to ride ends away silently", listOf(false), ports.awayEnds)
        ports.awayEnds.clear()
        m.stopByUser()
        assertEquals(listOf(false), ports.awayEnds)
        assertTrue(ports.awayBegins.isEmpty())
        // Nothing running: the away side sends its own last ping.
        m.stopByUser()
        assertEquals(listOf(false, true), ports.awayEnds)
        // Auto start's wait ended by leaving the area is not the rider.
        m.stopByUser(byRider = false)
        assertEquals(2, ports.awayEnds.size)
    }

    @Test fun leavingWithAutoStartWaitsForTheWayBackUp() {
        ports.waitAgain = true
        started()
        feed(301) { i -> fix(lon = farEast + i * 0.00001) }
        // The day still ends for that stretch: the stop, its event and its notice, then Waiting.
        assertEquals(StopReason.BOUNDARY, ports.events.last().reason)
        assertEquals(StopReason.BOUNDARY, ports.notices.single().first)
        assertEquals("Head back up and Hesh starts again.", ports.noticeTexts.single())
        assertEquals(TrackerState.WAITING, m.session.state)
        assertEquals(TrackerState.WAITING, ports.lives.last().state)
        // Back on the mountain: recording again by itself.
        clock.advance(tunables.waitingCheckS * 1000L)
        m.tick()
        m.onFix(fix())
        assertTrue(m.session.state.active)
        assertEquals(1, ports.awayBegins.size)
        assertEquals("riding again ends away silently", false, ports.awayEnds.last())
    }

    @Test fun badAccuracyFixesOutsideDoNothing() {
        started()
        feed(600) { i -> fix(lon = farEast + i * 0.00001, acc = 80.0) }
        assertTrue(m.session.state.active)
        assertNull(m.session.outsideSince)
        assertTrue(ports.notices.isEmpty())
    }

    @Test fun oneBadFixDoesNothingAndGoodInsideResets() {
        started()
        clock.advance(1000); m.onFix(fix(lon = farEast, acc = 120.0))
        assertNull(m.session.outsideSince)
        feed(240) { i -> fix(lon = farEast + i * 0.00001) }
        assertNotNull(m.session.outsideSince)
        clock.advance(1000); m.onFix(fix(lon = CLON + 0.001))
        assertNull(m.session.outsideSince)
        feed(240) { i -> fix(lon = farEast + i * 0.00001) }
        assertEquals(TrackerState.RIDING, m.session.state)
        feed(70) { i -> fix(lon = farEast + 0.003 + i * 0.00001) }
        assertEquals(StopReason.BOUNDARY, m.session.stopReason)
    }

    @Test fun badFixesInsideDoNotResetTheOutsideTimer() {
        started()
        feed(100) { i -> fix(lon = farEast + i * 0.00001) }
        val since = m.session.outsideSince
        assertNotNull(since)
        feed(100) { i -> fix(lon = CLON + i * 0.00001, acc = 90.0) }
        assertEquals(since, m.session.outsideSince)
        feed(101) { i -> fix(lon = farEast + i * 0.00001) }
        assertEquals(StopReason.BOUNDARY, m.session.stopReason)
    }

    @Test fun outsideThenStillStillStops() {
        started()
        // Drives out of the area and parks: Paused, then stopped by the outside rule.
        feed(70) { i -> fix(lon = farEast + i * 0.0002) }
        feed(130) { fix(lon = farEast + 0.014) }
        assertEquals(TrackerState.PAUSED, m.session.state)
        var guard = 0
        while (m.session.state.active && guard++ < 50) {
            wake()
            if (m.session.checking) {
                clock.advance(2000); m.onFix(fix(lon = farEast + 0.014))
            }
        }
        assertEquals(StopReason.BOUNDARY, m.session.stopReason)
        assertEquals(1, ports.notices.size)
    }

    @Test fun lowBatteryDropsRateAndFlags() {
        started()
        battery.percent = 20 // at the low percent counts
        m.onBattery(battery.read()!!)
        assertTrue(m.session.lowPower)
        assertEquals(30_000L, ports.gpsInterval)
        assertTrue(ports.lives.last().lowPower)
        assertTrue(ports.events.last().lowPower)
        assertEquals("same-state event", TrackerState.RIDING, ports.events.last().state)
        battery.charging = true
        m.onBattery(battery.read()!!)
        assertFalse(m.session.lowPower)
        assertEquals(1000L, ports.gpsInterval)
    }

    @Test fun batteryAtStopEndsTrackingWithNotification() {
        started()
        battery.percent = 10
        m.onBattery(battery.read()!!)
        assertEquals(TrackerState.STOPPED, m.session.state)
        assertEquals(StopReason.LOW_BATTERY, m.session.stopReason)
        assertEquals(StopReason.LOW_BATTERY, ports.notices.single().first)
        assertFalse(ports.gpsOn)
    }

    @Test fun batteryChecksRunWhilePausedToo() {
        pausedStill()
        battery.percent = 5
        clock.advance(10_000)
        m.tick()
        assertEquals(StopReason.LOW_BATTERY, m.session.stopReason)
    }

    @Test fun startingLowSetsLowPowerRightAway() {
        battery.percent = 15
        started()
        assertTrue(m.session.lowPower)
        assertEquals(30_000L, ports.gpsInterval)
        assertTrue(ports.lives.single().lowPower)
    }

    // ---------------------------------------------------------------- day over

    @Test fun dayOverStopsRidingByResortClock() {
        started()
        val over = ZonedDateTime.of(today.atTime(17, 30), ZoneId.of(TZ)).toInstant().toEpochMilli()
        assertEquals(over, m.session.dayOverAt)
        clock.t = over - 1000
        m.onFix(fix(lat = CLAT + 0.001)); m.tick()
        assertTrue("not stopped a second early", m.session.state.active)
        clock.t = over
        m.tick()
        assertEquals(StopReason.DAY_OVER, m.session.stopReason)
        assertEquals(StopReason.DAY_OVER, ports.notices.single().first)
    }

    @Test fun lateDayOverReportsTheDayOverMoment() {
        started()
        val over = m.session.dayOverAt
        clock.t = over + 40 * 60_000L // the phone only notices 40 min later
        m.tick()
        assertEquals(over, ports.events.last().t)
        assertEquals(clock.now(), ports.lives.last().t)
    }

    @Test fun dayOverStopsPausedThroughTheWakeAlarm() {
        pausedStill()
        var guard = 0
        while (m.session.state.active && guard++ < 1000) {
            wake()
            if (m.session.checking) {
                clock.advance(2000); m.onFix(fix())
            }
        }
        assertEquals(StopReason.DAY_OVER, m.session.stopReason)
        assertEquals(1, ports.notices.size)
    }

    @Test fun nightSkiingDayOverAfterMidnightKeepsTheRightDay() {
        val night = config.copy(resorts = listOf(peak.copy(liftsClose = "23:30")))
        // 0:30 am on Dec 8: still Dec 7's ski day, which ends at 1:00 am.
        clock.t = ZonedDateTime.of(LocalDate.of(2026, 12, 8).atTime(0, 30), ZoneId.of(TZ)).toInstant().toEpochMilli()
        started(night)
        val oneAm = ZonedDateTime.of(LocalDate.of(2026, 12, 8).atTime(1, 0), ZoneId.of(TZ)).toInstant().toEpochMilli()
        assertEquals(oneAm, m.session.dayOverAt)
        assertEquals("2026-12-07", m.session.skiDate)
    }

    @Test fun dayOverIgnoresThePhonesOwnZone() {
        val ny = ZoneId.of("America/New_York")
        val over = DayRules.dayOverAt(today, DayRules.close("16:00")!!, ny, 90)
        assertEquals(ZonedDateTime.of(today.atTime(17, 30), ny).toInstant().toEpochMilli(), over)
        assertEquals(LocalDate.of(2026, 12, 7), DayRules.localDate(nineAm, ZoneId.of(TZ)))
    }

    // ---------------------------------------------------------------- STOP, live, faults, restart

    @Test fun stopTappedEndsWithoutNotification() {
        started()
        m.stopByUser()
        assertEquals(StopReason.USER, m.session.stopReason)
        assertTrue(ports.notices.isEmpty())
        assertEquals(StopReason.USER, ports.lives.last().reason)
        assertEquals(1, ports.finishedCount)
        m.onMotion(); m.tick()
        assertEquals(TrackerState.STOPPED, m.session.state)
        assertEquals(StartResult.Started, m.start(config, fix()))
        assertEquals(TrackerState.RIDING, m.session.state)
    }

    @Test fun livePingsFollowTheInterval() {
        started()
        feed(450) { i -> fix(lat = 45.095 + i * 0.00001) }
        assertEquals(1 + 450 / 45, ports.lives.size)
        assertTrue(ports.lives.all { it.state == TrackerState.RIDING && it.fix != null })
    }

    @Test fun pausedPingsCarryOnlyAYoungFix() {
        pausedStill()
        // stale_after_s is 180: an hour later the paused ping has no fix.
        clock.advance(3_600_000)
        m.setFault(TrackerFault.LOCATION_OFF)
        assertNull(ports.lives.last().fix)
    }

    @Test fun faultGoesOutOnceAndClearsWithTheNextPing() {
        started()
        m.setFault(TrackerFault.LOCATION_OFF)
        val ev = ports.events.last()
        assertEquals(TrackerFault.LOCATION_OFF, ev.fault)
        assertEquals("same state", TrackerState.RIDING, ev.state)
        assertEquals(TrackerFault.LOCATION_OFF, ports.lives.last().fault)
        val events = ports.events.size
        m.setFault(TrackerFault.LOCATION_OFF) // same fault again: nothing new
        assertEquals(events, ports.events.size)
        feed(50) { i -> fix(lat = 45.095 + i * 0.00002) }
        assertTrue("pings keep the fault while it lasts", ports.lives.last().fault == TrackerFault.LOCATION_OFF)
        m.setFault(null)
        assertNull(ports.lives.last().fault)
    }

    @Test fun everyTransitionSendsAnEventAndAPing() {
        pausedStill()
        m.onMotion()
        clock.advance(1000); m.onFix(fix(lat = CLAT + 0.003))
        m.stopByUser()
        assertEquals(
            listOf(TrackerState.RIDING, TrackerState.PAUSED, TrackerState.RIDING, TrackerState.STOPPED),
            ports.events.map { it.state },
        )
        assertEquals(ports.events.size, ports.events.map { it.id }.toSet().size)
        assertTrue(ports.lives.map { it.state }.containsAll(listOf(TrackerState.PAUSED, TrackerState.STOPPED)))
    }

    @Test fun restoreAfterProcessDeathKeepsGoing() {
        started()
        feed(10) { i -> fix(lat = CLAT + i * 0.0003) }
        val saved = Json.parseSession(Json.session(ports.saved!!))
        val ports2 = FakePorts()
        val m2 = TrackerMachine(clock, battery, ports2)
        clock.advance(30_000)
        m2.restore(config, saved)
        assertEquals(TrackerState.RIDING, m2.session.state)
        assertTrue(ports2.gpsOn)
        assertNotNull(ports2.wake)
    }

    @Test fun restoreAfterTheDayEndedStopsAndTells() {
        started()
        val saved = ports.saved!!
        clock.t = saved.dayOverAt + 3_600_000
        val ports2 = FakePorts()
        TrackerMachine(clock, battery, ports2).restore(config, saved)
        assertEquals(StopReason.DAY_OVER, ports2.saved!!.stopReason)
        assertEquals(StopReason.DAY_OVER, ports2.notices.single().first)
        assertEquals(saved.dayOverAt, ports2.events.last().t)
    }

    @Test fun restorePausedLooksRightAway() {
        pausedStill()
        val saved = ports.saved!!
        val ports2 = FakePorts()
        val m2 = TrackerMachine(clock, battery, ports2)
        m2.restore(config, saved)
        assertTrue(ports2.motionArmed)
        assertFalse(ports2.gpsOn)
        m2.tick()
        assertTrue("a check starts at once", ports2.gpsOn)
    }

    /**
     * Precise location taken away mid-day: STOP still ends the day. The
     * service picks the saved session up only to stop it, so it never turns
     * on GPS or the motion sensor, and the stop goes out as usual.
     */
    @Test fun stopWorksWithoutLocationAccess() {
        for (state in listOf(TrackerState.RIDING, TrackerState.PAUSED, TrackerState.WAITING)) {
            setUp()
            when (state) {
                TrackerState.RIDING -> started()
                TrackerState.PAUSED -> pausedStill()
                else -> assertEquals(StartResult.Waiting, m.start(config, between()))
            }
            val saved = Json.parseSession(Json.session(ports.saved!!))
            assertEquals(state, saved.state)
            val ports2 = FakePorts()
            val m2 = TrackerMachine(clock, battery, ports2)
            clock.advance(60_000)
            m2.restore(config, saved, savedResort = peak, look = false)
            assertEquals(state, m2.session.state)
            m2.stopByUser()
            val s = ports2.saved!!
            assertEquals("$state", TrackerState.STOPPED, s.state)
            assertEquals("$state", StopReason.USER, s.stopReason)
            assertEquals("$state: no GPS", 0, ports2.gpsStarts)
            assertFalse("$state: no motion sensor", ports2.motionArmed)
            assertEquals("$state", listOf(TrackerState.STOPPED), ports2.lives.map { it.state })
            // Waiting ends by ping alone (contract 0.8.3); a day at a resort gets its stopped event.
            val events = if (state == TrackerState.WAITING) emptyList() else listOf(TrackerState.STOPPED)
            assertEquals("$state", events, ports2.events.map { it.state })
            assertTrue("$state: a stop by choice needs no notice", ports2.notices.isEmpty())
            assertEquals("$state", 1, ports2.finishedCount)
            assertNull("$state: no wake-up left", ports2.wake)
        }
    }

    @Test fun newTunablesApplyMidDay() {
        started()
        m.updateConfig(config.copy(tunables = tunables.copy(fixIntervalMs = 2000, dayOverAfterMin = 30)))
        assertEquals(2000L, ports.gpsInterval)
        val over = ZonedDateTime.of(today.atTime(16, 30), ZoneId.of(TZ)).toInstant().toEpochMilli()
        assertEquals(over, m.session.dayOverAt)
    }

    @Test fun theWakeAlarmNeverWaitsLongerThanTheWatchdog() {
        pausedStill()
        repeat(8) {
            val now = clock.now()
            assertTrue(ports.wake!! - now <= tunables.watchdogS * 1000)
            wake()
            if (m.session.checking) {
                clock.advance(2000); m.onFix(fix())
            }
        }
    }

    // ---------------------------------------------------------------- review fixes

    /** Review fix 1: a pause that came from missing fixes (a gondola cabin) keeps checking at the minimum. */
    @Test fun checksStayFrequentWhenThePauseCameFromMissingFixes() {
        started()
        feed(121) { null }
        assertTrue(m.session.pausedNoFix)
        repeat(4) {
            wake()
            assertTrue(m.session.checking)
            clock.advance(tunables.gpsWindowS * 1000)
            m.tick() // no fix in the whole window
            assertFalse(m.session.checking)
            assertEquals(tunables.pausedCheckMinS, m.session.checkGapS)
        }
        // Out of the cabin: a check sees the rider 600 m on and goes back to Riding.
        wake()
        clock.advance(1000)
        m.onFix(fix(lat = CLAT + 0.0055))
        assertEquals(TrackerState.RIDING, m.session.state)
    }

    /** Review fix 1, lodge side: no fixes but a steady barometer lets the gap grow. */
    @Test fun steadyBarometerLetsNoFixChecksBackOff() {
        started(config.copy(tunables = tunables.copy(quickResumeS = 0)))
        m.onPressure(750.0)
        feed(121) { null }
        wake(); m.onPressure(750.1); clock.advance(tunables.gpsWindowS * 1000); m.tick()
        assertEquals(60L, m.session.checkGapS)
        wake(); m.onPressure(749.4); clock.advance(tunables.gpsWindowS * 1000); m.tick() // climbing: a lift
        assertEquals(tunables.pausedCheckMinS, m.session.checkGapS)
    }

    /** Review fix 2: GPS wandering indoors does not keep the tracker Riding all lunch. */
    @Test fun indoorWanderDoesNotCountAsMovement() {
        started()
        // Fixes hop 45 m away and back (accuracy 15 m), with noisy speeds of poor accuracy.
        feed(125) { i ->
            val hop = when (i % 4) { 1 -> 0.0004; 3 -> -0.0004; else -> 0.0 }
            fix(lat = CLAT + hop, acc = 15.0, spd = 2.0, spdAcc = 1.8)
        }
        assertEquals(TrackerState.PAUSED, m.session.state)
        // Two hops in a row beyond the radius are still not movement.
        val m2 = TrackerMachine(clock, battery, FakePorts())
        m2.start(config, fix())
        for (i in 0 until 125) {
            clock.advance(1000)
            m2.onFix(fix(lat = CLAT + if (i % 3 == 2) 0.0 else 0.0004, acc = 15.0)); m2.tick()
        }
        assertEquals(TrackerState.PAUSED, m2.session.state)
    }

    /** Review fix 3: one good outside outlier followed by silence never stops tracking. */
    @Test fun oneOutsideOutlierThenSilenceDoesNotStop() {
        started()
        clock.advance(1000); m.onFix(fix(lon = farEast)) // one wild but "good" fix
        assertNotNull(m.session.outsideSince)
        assertFalse(m.session.outsideConfirmed)
        // Then nothing for an hour: Paused, checks find nothing.
        val end = clock.now() + 3_600_000L
        while (clock.now() < end) {
            clock.advance(1000); m.tick()
            if (m.session.state == TrackerState.PAUSED) wake()
        }
        assertTrue(m.session.state.active)
        assertTrue(ports.notices.isEmpty())
        // A check that sees the rider inside clears the timer.
        while (!m.session.checking) wake()
        clock.advance(1000); m.onFix(fix())
        assertNull(m.session.outsideSince)
    }

    @Test fun outsideNeedsASecondGoodFixAMinuteLater() {
        started()
        feed(50) { i -> fix(lon = farEast + i * 0.00001) }
        assertFalse("50 s of outside fixes is not confirmation yet", m.session.outsideConfirmed)
        feed(15) { i -> fix(lon = farEast + 0.001 + i * 0.00001) }
        assertTrue(m.session.outsideConfirmed)
    }

    /** Review fix 4: while tracking, a config without a usable session resort is ignored; no area means nothing is recordable. */
    @Test fun configWithoutAreaIsIgnoredWhileTracking() {
        started()
        m.updateConfig(config.copy(resorts = emptyList(), tunables = tunables.copy(liveIntervalS = 20)))
        assertNotNull(m.resort?.area)
        assertEquals("tunables still taken", 20L, m.config!!.tunables.liveIntervalS)
        val before = ports.recorded.size
        clock.advance(1000); m.onFix(fix(lon = farEast))
        assertEquals("the old boundary still guards recording", before, ports.recorded.size)
        assertNotNull(m.session.outsideSince)
        // A garbled closing time is ignored the same way.
        m.updateConfig(config.copy(resorts = listOf(peak.copy(liftsClose = "late"))))
        assertEquals("16:00", m.resort!!.liftsClose)
    }

    @Test fun noAreaMeansNothingIsRecorded() {
        started()
        val saved = ports.saved!!
        val ports2 = FakePorts()
        val m2 = TrackerMachine(clock, battery, ports2)
        m2.restore(config.copy(resorts = listOf(peak.copy(area = null))), saved)
        clock.advance(1000); m2.onFix(fix())
        assertTrue(ports2.recorded.isEmpty())
    }

    /** Review fix (GO round): a motion check gives a starting move a few seconds before settling. */
    @Test fun motionCheckLooksLongerAndKeepsTheNextCheckSoon() {
        pausedStill()
        m.onMotion()
        val started = clock.now()
        clock.advance(1000); m.onFix(fix())
        assertTrue("a motion check does not end on its first near fix", m.session.checking)
        while (m.session.checking && clock.now() - started < 20_000) {
            clock.advance(1000); m.onFix(fix())
        }
        assertFalse(m.session.checking)
        assertTrue(clock.now() - started >= Rules.MOTION_CHECK_MIN_MS)
        // 0.9.19: it saw the rider in the same spot, so the gap doubles as after any check.
        assertEquals(2 * tunables.pausedCheckMinS, m.session.checkGapS)
        assertEquals(clock.now() + 2 * tunables.pausedCheckMinS * 1000, m.session.nextCheckAt)
        // A check without a motion signal still settles on its first sharp near fix.
        wake()
        clock.advance(1000); m.onFix(fix())
        assertFalse(m.session.checking)
    }

    /** Review fix (GO round): pulling out of a parking spot resumes in the first check, no 30-60 s hole. */
    @Test fun pullingOutOfAParkingSpotResumesInTheFirstCheck() {
        pausedStill()
        m.onMotion()
        for (d in listOf(0.0, 2.0, 6.0, 12.0, 20.0, 30.0, 42.0, 56.0)) {
            clock.advance(1000)
            m.onFix(fix(lat = CLAT + d / 111_000))
            if (m.session.state == TrackerState.RIDING) break
        }
        assertEquals(TrackerState.RIDING, m.session.state)
    }

    /** Review fix (GO round): a phone without a barometer indoors stops checking every 30 s after a while. */
    @Test fun fixlessChecksWithoutABarometerBackOffAfterAWhile() {
        started()
        feed(121) { null }
        val gaps = mutableListOf<Long>()
        repeat(13) {
            wake()
            assertTrue(m.session.checking)
            clock.advance(tunables.gpsWindowS * 1000)
            m.tick()
            gaps += m.session.checkGapS
        }
        assertEquals(List(Rules.FIXLESS_MIN_CHECKS) { 30L } + listOf(60L, 120L, 240L), gaps)
    }

    /** Review fix (GO round): the boundary guard holds across a restart too. */
    @Test fun restoreWithAnUnusableConfigRecordsNothingUntilAUsableOneArrives() {
        started()
        val saved = ports.saved!!
        val ports2 = FakePorts()
        val m2 = TrackerMachine(clock, battery, ports2)
        m2.restore(config.copy(resorts = emptyList()), saved)
        assertEquals(TrackerState.RIDING, m2.session.state)
        clock.advance(1000); m2.onFix(fix())
        assertTrue(ports2.recorded.isEmpty())
        m2.updateConfig(config)
        clock.advance(1000); m2.onFix(fix())
        assertEquals(1, ports2.recorded.size)
    }

    @Test fun onlyUsableConfigsAreSavedWhileTracking() {
        assertTrue(ConfigRules.usable(config))
        assertFalse(ConfigRules.usable(config.copy(resorts = listOf(peak.copy(area = null)))))
        assertFalse(ConfigRules.usable(config.copy(resorts = emptyList())))
        assertFalse(ConfigRules.usable(config.copy(resorts = listOf(peak.copy(liftsClose = "4pm")))))
        assertFalse(ConfigRules.usable(config.copy(resorts = listOf(peak.copy(timezone = "Nowhere/Else")))))
        assertFalse(ConfigRules.mayPersist(running = true, cfg = config.copy(resorts = emptyList())))
        assertTrue(ConfigRules.mayPersist(running = true, cfg = config))
        assertTrue("idle: saved anyway, START explains what's wrong", ConfigRules.mayPersist(running = false, cfg = config.copy(resorts = emptyList())))
    }

    // ---------------------------------------------------------------- nits

    @Test fun liveIsSkippedWhenBatteryIsUnknown() {
        battery.percent = null
        started()
        assertTrue("no made-up battery level", ports.lives.isEmpty())
        battery.percent = 50
        clock.advance(1000); m.onFix(fix(lat = CLAT + 0.0001))
        assertEquals(50, ports.lives.single().batt)
    }

    // ---------------------------------------------------------------- waiting (contract 0.8.0)

    /** Between the two resorts, about 22 km from each. */
    private fun between() = fix(lat = 45.3, lon = -115.2)

    /** Inside Other Ridge. */
    private fun atRidge() = fix(lat = 45.55, lon = -115.2)

    @Test fun waitingChecksReportFarAndLearnTheLodging() {
        m.start(config, between())
        val l = ports.lodgingNow!!
        assertEquals(today.toString(), l.date)
        assertFalse(l.rode)
        wake()
        assertTrue(m.session.checking)
        m.onFix(between())
        assertEquals(TrackerState.WAITING, m.session.state)
        val far = ports.lives.last().far!!
        assertEquals("resort-peak", far.resortId)
        assertTrue(far.resortM > 10_000)
        assertEquals(0.0, far.lodgingM!!, 1.0)
        assertNull(ports.lives.last().away)
        assertTrue(Json.live(ports.lives.last()).has("far"))
    }

    @Test fun waitingBackAtTheLodgingAfterRidingIsDoneForTheDay() {
        ports.lodgingNow = Lodging(45.3, -115.2, today.toString(), rode = true)
        m.start(config, between())
        wake()
        m.onFix(between())
        assertEquals(TrackerState.STOPPED, m.session.state)
        assertEquals(StopReason.DAY_OVER, m.session.stopReason)
        val last = ports.lives.last()
        assertTrue(last.backHome)
        assertNull(last.far)
        assertTrue(Json.live(last).getBoolean("back_home"))
        assertTrue("no notification", ports.notices.isEmpty())
        assertEquals("watched for heading out again", 1, ports.lodgingReturns)
        assertEquals(1, ports.finishedCount)
    }

    @Test fun ridingMarksTheLodging() {
        ports.lodgingNow = Lodging(45.3, -115.2, today.toString())
        started()
        assertTrue(ports.lodgingNow!!.rode)
    }

    /** One waiting check: its GPS window opens at the next wake-up and sees [f]; a rough one waits out the window. */
    private fun checkSees(f: Fix) {
        wake()
        assertTrue(m.session.checking)
        clock.advance(2000); m.onFix(f)
        if (m.session.checking) {
            clock.advance(tunables.gpsWindowS * 1000L); m.tick()
        }
    }

    /**
     * 2026-12-07: the day's first location was at the resort (auto start there, no lodging yet).
     * The first one outside after leaving is on the way somewhere, not where the rider stays:
     * learned as the lodging, it was "back home" at once and Waiting never ended there.
     */
    @Test fun noLodgingIsLearnedOnTheWayOutAfterRidingToday() {
        ports.waitAgain = true
        started()
        assertNull("the first location was at the resort", ports.lodgingNow)
        assertEquals(today.toString(), m.session.rodeDate)
        assertEquals(today.toString(), Json.parseSession(Json.session(m.session)).rodeDate)
        feed(301) { i -> fix(lon = farEast + i * 0.00001) }
        assertEquals(TrackerState.WAITING, m.session.state)
        assertEquals("kept across the wait", today.toString(), m.session.rodeDate)
        checkSees(fix(lon = farEast + 0.01))
        assertNull("not learned on the way out", ports.lodgingNow)
        assertEquals(TrackerState.WAITING, m.session.state)
        // The next morning's first location outside every resort is.
        m.stopByUser()
        clock.t = nineAm + 24 * 3_600_000L
        m.start(config, between())
        assertEquals(today.plusDays(1).toString(), ports.lodgingNow!!.date)
    }

    /**
     * 2026-12-11: the geofence exit leaving the resort was missed (crossed while still
     * recording), so auto start's wait went on 180 km away until the lifts closed. Each waiting
     * check now looks: clear of every resort's geofence, the wait ends as that exit would.
     * The rule is ready but off in 0.6.2 (TrackerService.waitEndsOnLeaving), so this turns it on.
     */
    @Test fun autoStartsWaitEndsAtACheckClearOfEveryResortsGeofence() {
        ports.waitAgain = true
        ports.endsOnLeaving = true
        started()
        feed(301) { i -> fix(lon = farEast + i * 0.00001) }
        assertEquals(TrackerState.WAITING, m.session.state)
        // Still inside the area the geofence draws (about 2.8 km from the middle, geofence 5.1 km): heading back up starts again.
        checkSees(fix(lon = farEast + 0.01))
        assertEquals(TrackerState.WAITING, m.session.state)
        // Just outside it, but a rough fix that could be inside: still waiting.
        checkSees(fix(lon = CLON + 0.072, acc = 1000.0))
        assertEquals(TrackerState.WAITING, m.session.state)
        // Back up the mountain while waiting still records.
        wake(); clock.advance(2000); m.onFix(fix())
        assertTrue(m.session.state.active)
        feed(301) { i -> fix(lon = farEast + i * 0.00001) }
        assertEquals(TrackerState.WAITING, m.session.state)
        // Well clear of it: the wait ends, quietly.
        val notices = ports.notices.size
        checkSees(between())
        assertEquals(TrackerState.STOPPED, m.session.state)
        assertEquals(StopReason.USER, m.session.stopReason)
        assertEquals("Hesh stopped", m.session.reason)
        assertEquals("no notice", notices, ports.notices.size)
        assertFalse(ports.gpsOn)
        assertNull(ports.wake)
    }

    /** "You stopped" only when the rider did: leaving the area (the geofence's exit) is Hesh stopping. */
    @Test fun aWaitSaysWhoEndedIt() {
        m.start(config, between())
        assertEquals(TrackerState.WAITING, m.session.state)
        m.stopByUser(byRider = false)
        assertEquals("Hesh stopped", m.session.reason)
        assertEquals("the map hears the same reason as before", StopReason.USER, m.session.stopReason)
        m.start(config, between())
        m.stopByUser()
        assertEquals("You stopped", m.session.reason)
    }

    @Test fun aWaitThatIsNotAutoStartsKeepsGoingFarAway() {
        ports.waitAgain = true
        started()
        feed(301) { i -> fix(lon = farEast + i * 0.00001) }
        checkSees(between())
        assertEquals(TrackerState.WAITING, m.session.state)
    }

    /** Runs waiting checks until the machine leaves Waiting; each check sees [where]. */
    private fun waitUntilNotWaiting(where: () -> Fix, max: Int = 500) {
        var guard = 0
        while (m.session.state == TrackerState.WAITING && guard++ < max) {
            wake()
            if (m.session.checking) {
                clock.advance(2000); m.onFix(where())
            }
        }
    }

    @Test fun waitingChecksEveryFewMinutesAndPingsAfterEachCheck() {
        assertEquals(StartResult.Waiting, m.start(both, between()))
        wake()
        assertEquals("the first check comes waiting_check_s after START", nineAm + 300_000, clock.now())
        assertTrue(m.session.checking)
        assertTrue(ports.gpsOn)
        assertEquals("each check is the moment to fetch new settings", 1, ports.waitingChecks)
        assertEquals(tunables.fixIntervalMs, ports.gpsInterval)
        clock.advance(3000); m.onFix(between()) // a sharp fix away from every resort ends the check early
        assertFalse(m.session.checking)
        assertFalse(ports.gpsOn)
        assertEquals(2, ports.lives.size)
        assertEquals(TrackerState.WAITING, ports.lives.last().state)
        assertNull(ports.lives.last().fix)
        assertNull(ports.lives.last().resortId)
        assertEquals("checks are waiting_check_s apart, start to start", nineAm + 600_000, m.session.nextCheckAt)
        // A check that finds no fix at all ends after gps_window_s.
        wake()
        assertTrue(m.session.checking)
        assertEquals(2, ports.waitingChecks)
        clock.advance(tunables.gpsWindowS * 1000 - 1000); m.tick()
        assertTrue(m.session.checking)
        clock.advance(1000); m.tick()
        assertFalse(m.session.checking)
        assertFalse(ports.gpsOn)
        assertEquals(3, ports.lives.size)
        // Nothing recorded, no state events, no motion sensor, no outside rule.
        assertTrue(ports.recorded.isEmpty())
        assertTrue(ports.events.isEmpty())
        assertFalse(ports.motionArmed)
        m.onMotion()
        assertFalse("motion never starts a waiting check", m.session.checking)
        assertNull(m.session.outsideSince)
    }

    @Test fun reachingAResortStartsRidingThere() {
        m.start(both, between())
        val arrivedAt = nineAm + tunables.waitingCheckS * 1000 + 2000 // 2 s into the first check
        waitUntilNotWaiting(::atRidge)
        assertEquals(TrackerState.RIDING, m.session.state)
        assertEquals("resort-ridge", m.session.resortId)
        assertEquals("Other Ridge", m.resort?.name)
        assertEquals(ridge, ports.savedResort)
        assertTrue(m.session.fromWaiting)
        assertEquals(arrivedAt, m.session.startedAt)
        assertEquals("day over in Other Ridge's own zone", ridgeOver, m.session.dayOverAt)
        assertEquals("2026-12-07", m.session.skiDate)
        assertEquals("the arrival fix is the first point", 1, ports.recorded.size)
        val ev = ports.events.single()
        assertEquals(TrackerState.RIDING, ev.state)
        assertEquals("resort-ridge", ev.resortId)
        assertEquals(TrackerState.RIDING, ports.lives.last().state)
        assertEquals("resort-ridge", ports.lives.last().resortId)
        assertNotNull(ports.lives.last().fix)
        assertTrue(ports.gpsOn)
        assertEquals(1000L, ports.gpsInterval)
        // It records like any session from here on.
        feed(30) { i -> atRidge().copy(lat = 45.55 + i * 0.0001) }
        assertEquals(31, ports.recorded.size)
    }

    @Test fun onlyAGoodFixCountsAsArriving() {
        m.start(config, between())
        wake()
        clock.advance(1000); m.onFix(fix(lon = EAST_EDGE + 0.003, acc = 80.0)) // inside the buffer, but rough
        assertEquals(TrackerState.WAITING, m.session.state)
        assertTrue("a rough fix doesn't end the check", m.session.checking)
        clock.advance(1000); m.onFix(fix(lon = EAST_EDGE + 0.003, acc = 50.0)) // 0.8.5: good is outside_min_accuracy_m
        assertEquals(TrackerState.RIDING, m.session.state)
        assertEquals("resort-peak", m.session.resortId)
    }

    @Test fun aGoodFixArrivesBetweenChecksToo() {
        m.start(config, between())
        assertFalse(m.session.checking)
        // Away from every resort, a fix between checks changes nothing.
        clock.advance(60_000); m.onFix(between())
        assertEquals(TrackerState.WAITING, m.session.state)
        assertFalse(m.session.checking)
        assertEquals(1, ports.lives.size)
        // Inside the buffer at 35 m (worse than good_fix_accuracy_m, no worse than outside_min_accuracy_m): arrived.
        clock.advance(1000); m.onFix(fix(lon = EAST_EDGE + 0.003, acc = 35.0))
        assertEquals(TrackerState.RIDING, m.session.state)
        assertEquals("resort-peak", m.session.resortId)
        assertTrue(m.session.fromWaiting)
        assertEquals(TrackerState.RIDING, ports.events.single().state)
    }

    @Test fun startAtAResortWhoseDayIsOverWaitsForAnother() {
        // 5:45 pm in Boise: Test Peak's day is over; Other Ridge (Los Angeles, an hour behind) is still open.
        clock.t = ZonedDateTime.of(today.atTime(17, 45), ZoneId.of(TZ)).toInstant().toEpochMilli()
        assertEquals(StartResult.Waiting, m.start(both, fix()))
        assertTrue(m.session.reason, m.session.reason.contains("Test Peak"))
        assertEquals(ridgeOver, m.session.waitEndsAt)
        wake()
        clock.advance(1000); m.onFix(fix()) // still at Test Peak
        assertEquals(TrackerState.WAITING, m.session.state)
        assertFalse("a sharp fix ends the check", m.session.checking)
        waitUntilNotWaiting(::atRidge)
        assertEquals("resort-ridge", m.session.resortId)
    }

    @Test fun waitingEndsOnceEveryResortsDayIsOver() {
        m.start(both, between())
        assertEquals("the resort that closes last", ridgeOver, m.session.waitEndsAt)
        waitUntilNotWaiting(::between)
        assertEquals(TrackerState.STOPPED, m.session.state)
        assertEquals(StopReason.DAY_OVER, m.session.stopReason)
        assertEquals(ridgeOver, m.session.since)
        assertEquals(StopReason.DAY_OVER, ports.notices.single().first)
        assertTrue("a stop from waiting sends no state event (0.8.3)", ports.events.isEmpty())
        val last = ports.lives.last()
        assertEquals(TrackerState.STOPPED, last.state)
        assertEquals(StopReason.DAY_OVER, last.reason)
        assertNull(last.resortId)
        assertNull(last.fix)
        assertFalse(ports.gpsOn)
        assertNull(ports.wake)
        assertEquals(1, ports.finishedCount)
        assertTrue(ports.recorded.isEmpty())
    }

    @Test fun cancelWhileWaitingSendsOnlyTheStoppedPing() {
        m.start(config, between())
        wake()
        assertTrue(ports.gpsOn)
        m.stopByUser()
        assertEquals(TrackerState.STOPPED, m.session.state)
        assertEquals(StopReason.USER, m.session.stopReason)
        assertFalse(ports.gpsOn)
        assertTrue(ports.events.isEmpty())
        assertTrue(ports.notices.isEmpty())
        assertEquals(StopReason.USER, ports.lives.last().reason)
        assertNull(ports.lives.last().resortId)
        assertEquals(1, ports.finishedCount)
        assertNull(ports.wake)
        // START works again right after.
        assertEquals(StartResult.Started, m.start(config, fix()))
    }

    @Test fun batteryWhileWaitingGoesByPingAndStopsAtTheStopLevel() {
        m.start(config, between())
        battery.percent = 18
        m.onBattery(battery.read()!!)
        assertTrue(m.session.lowPower)
        assertTrue(ports.lives.last().lowPower)
        assertTrue("waiting goes by live ping only", ports.events.isEmpty())
        battery.percent = 10
        m.onBattery(battery.read()!!)
        assertEquals(StopReason.LOW_BATTERY, m.session.stopReason)
        assertEquals(StopReason.LOW_BATTERY, ports.notices.single().first)
        assertTrue(ports.events.isEmpty())
        assertEquals(StopReason.LOW_BATTERY, ports.lives.last().reason)
        assertEquals(1, ports.finishedCount)
    }

    @Test fun waitingWithoutSettingsGivesUpAtMidnightUntilSettingsCome() {
        val ports2 = FakePorts()
        val m2 = TrackerMachine(clock, battery, ports2)
        assertEquals(StartResult.Waiting, m2.start(null, fix()))
        val midnight = ZonedDateTime.of(today.plusDays(1).atStartOfDay(), ZoneId.of(TZ)).toInstant().toEpochMilli()
        assertEquals("no resort to go by: the end of the phone's day", midnight, m2.session.waitEndsAt)
        clock.t = ports2.wake!!; m2.tick()
        assertTrue(m2.session.checking)
        clock.advance(1000); m2.onFix(fix())
        assertEquals("no map yet: can't tell it's a resort", TrackerState.WAITING, m2.session.state)
        m2.updateConfig(config)
        assertEquals(peakOver, m2.session.waitEndsAt)
        clock.t = ports2.wake!!; m2.tick()
        clock.advance(1000); m2.onFix(fix())
        assertEquals(TrackerState.RIDING, m2.session.state)
    }

    @Test fun newSettingsWhileWaitingMoveWhenItGivesUp() {
        m.start(config, between())
        assertEquals(peakOver, m.session.waitEndsAt)
        m.updateConfig(both)
        assertEquals(ridgeOver, m.session.waitEndsAt)
        assertEquals(ridgeOver, ports.saved!!.waitEndsAt)
    }

    @Test fun theWakeAlarmNeverWaitsLongerThanTheWatchdogWhileWaiting() {
        val slow = config.copy(tunables = tunables.copy(waitingCheckS = 900))
        m.start(slow, between())
        assertEquals(nineAm + tunables.watchdogS * 1000, ports.wake)
        wake()
        assertFalse("the watchdog wake-up only reschedules", m.session.checking)
        assertEquals(nineAm + 900_000, ports.wake)
    }

    @Test fun restoreWhileWaitingRunsACutShortCheckAgain() {
        m.start(config, between())
        wake()
        val saved = Json.parseSession(Json.session(ports.saved!!))
        assertEquals(TrackerState.WAITING, saved.state)
        assertTrue(saved.checking)
        val ports2 = FakePorts()
        val m2 = TrackerMachine(clock, battery, ports2)
        clock.advance(5_000)
        m2.restore(config, saved, savedResort = peak)
        assertNull("no session resort while waiting", m2.resort)
        assertFalse(ports2.gpsOn)
        assertEquals(clock.now(), m2.session.nextCheckAt)
        m2.tick()
        assertTrue(m2.session.checking)
        clock.advance(1000); m2.onFix(fix())
        assertEquals(TrackerState.RIDING, m2.session.state)
        assertEquals("resort-peak", m2.session.resortId)
    }

    @Test fun restoreWaitingAfterEveryDayEndedStopsAtThatMoment() {
        m.start(config, between())
        val saved = ports.saved!!
        clock.t = saved.waitEndsAt + 3_600_000
        val ports2 = FakePorts()
        TrackerMachine(clock, battery, ports2).restore(config, saved)
        assertEquals(StopReason.DAY_OVER, ports2.saved!!.stopReason)
        assertEquals(saved.waitEndsAt, ports2.saved!!.since)
        assertEquals(StopReason.DAY_OVER, ports2.notices.single().first)
        assertTrue(ports2.events.isEmpty())
        assertEquals(TrackerState.STOPPED, ports2.lives.single().state)
    }

    @Test fun aFaultWhileWaitingGoesByPingAndClearingItLooksAtOnce() {
        m.start(config, between())
        clock.advance(60_000)
        m.setFault(TrackerFault.LOCATION_OFF)
        assertEquals(clock.now(), m.session.faultSince)
        assertTrue(ports.events.isEmpty())
        assertEquals(TrackerFault.LOCATION_OFF, ports.lives.last().fault)
        clock.advance(60_000)
        m.setFault(null)
        assertNull(ports.lives.last().fault)
        assertEquals(0L, m.session.faultSince)
        m.tick()
        assertTrue("looks right away", m.session.checking)
        assertTrue(ports.events.isEmpty())
    }

    // ---------------------------------------------------------------- drive-by (contract 0.8.1, 0.8.3)

    /** From Waiting, arrive at Test Peak's east edge (inside the buffer) on the road. */
    private fun arriveAtPeakEdge(p: Double? = 750.0, alt: Double? = 2500.0) {
        assertEquals(StartResult.Waiting, m.start(both, between()))
        wake()
        clock.advance(1000); m.onFix(fix(lon = EAST_EDGE + 0.003, p = p, alt = alt))
        assertEquals(TrackerState.RIDING, m.session.state)
        assertEquals("resort-peak", m.session.resortId)
        assertTrue(m.session.fromWaiting)
    }

    @Test fun drivingPastAResortGoesBackToWaiting() {
        arriveAtPeakEdge()
        // Drives on east at about 55 km/h on a flat road and never rides a lift.
        feed(400) { i -> fix(lon = EAST_EDGE + 0.003 + i * 0.0002) }
        assertEquals(TrackerState.WAITING, m.session.state)
        assertEquals(listOf(TrackerState.RIDING, TrackerState.WAITING), ports.events.map { it.state })
        val ev = ports.events.last()
        assertEquals("the drive-by event carries the resort it left", "resort-peak", ev.resortId)
        assertEquals("resort-peak", Json.event(ev).getString("resort_id"))
        assertNull(ev.reason)
        val ping = ports.lives.last()
        assertEquals(TrackerState.WAITING, ping.state)
        assertNull("the waiting ping after it has none", ping.resortId)
        assertNull(ping.fix)
        assertTrue(ports.notices.isEmpty())
        assertEquals(0, ports.finishedCount)
        assertFalse(ports.gpsOn)
        assertNull(m.resort)
        assertNull(m.session.resortId)
        assertEquals("a drive-by starts away pings too", 1, ports.awayBegins.size)
        assertTrue("nothing from outside is recorded", ports.recorded.all { (peak.pastEdgeM(it.lat, it.lon) ?: 1.0) <= 0 })
        // On to Other Ridge: the session resort is chosen again on arrival.
        waitUntilNotWaiting(::atRidge, max = 50)
        assertEquals("resort-ridge", m.session.resortId)
        assertTrue(m.session.fromWaiting)
        assertFalse(m.session.rodeLift)
    }

    @Test fun aDriveByWaitsTheFullGap() {
        arriveAtPeakEdge()
        var i = 0
        while (m.session.state != TrackerState.WAITING && i < 400) {
            clock.advance(1000); m.onFix(fix(lon = EAST_EDGE + 0.003 + i * 0.0002)); m.tick()
            i++
        }
        assertEquals(TrackerState.WAITING, m.session.state)
        assertEquals("only a START with no fix looks at once", m.session.since + tunables.waitingCheckS * 1000, m.session.nextCheckAt)
        assertFalse(m.session.checking)
    }

    @Test fun aLiftRideMakesLeavingStopAsBefore() {
        arriveAtPeakEdge()
        // Rides a lift: 11 hPa less pressure, about 120 m up, inside the resort.
        feed(240) { i -> fix(lat = CLAT + i * 0.00002, p = 750.0 - i * 11.0 / 240) }
        assertTrue(m.session.rodeLift)
        // Then drives away: the outside rule stops tracking with boundary.
        feed(70) { i -> fix(lon = farEast + i * 0.0002) }
        feed(300) { i -> fix(lon = farEast + 0.014 + i * 0.0002) }
        assertEquals(TrackerState.STOPPED, m.session.state)
        assertEquals(StopReason.BOUNDARY, m.session.stopReason)
        assertEquals(StopReason.BOUNDARY, ports.notices.single().first)
        assertFalse(ports.events.any { it.state == TrackerState.WAITING })
    }

    @Test fun aClimbOutsideTheResortIsNoLiftRide() {
        arriveAtPeakEdge()
        // The road climbs 200 m over a pass right after the resort (0.8.3: only inside fixes count).
        feed(400) { i -> fix(lon = EAST_EDGE + 0.003 + i * 0.0002, p = 750.0 - min(i, 200) * 0.1) }
        assertFalse(m.session.rodeLift)
        assertEquals(TrackerState.WAITING, m.session.state)
        assertFalse(ports.events.any { it.state == TrackerState.STOPPED })
    }

    @Test fun withoutABarometerGpsAltitudeCountsTheClimb() {
        arriveAtPeakEdge(p = null)
        feed(240) { i -> fix(lat = CLAT + i * 0.00002, p = null, alt = 2500.0 + i * 0.5) }
        assertTrue(m.session.rodeLift)
        // With a barometer, GPS altitude is not used: noisy GPS heights don't count as a lift.
        val m2 = TrackerMachine(clock, battery, FakePorts())
        m2.start(both, between())
        clock.advance(300_000); m2.tick()
        clock.advance(1000); m2.onFix(fix(lon = EAST_EDGE + 0.003))
        for (i in 0 until 60) {
            clock.advance(1000); m2.onFix(fix(lat = CLAT + i * 0.00002, alt = 2500.0 + i * 5.0)); m2.tick()
        }
        assertFalse(m2.session.rodeLift)
    }

    @Test fun aStartInsideAResortStopsWhenLeavingAsBefore() {
        started()
        assertFalse(m.session.fromWaiting)
        feed(400) { i -> fix(lon = EAST_EDGE + 0.003 + i * 0.0002) }
        assertEquals(StopReason.BOUNDARY, m.session.stopReason)
    }

    @Test fun theBatteryStopWinsOverADriveBy() {
        arriveAtPeakEdge()
        var i = 0
        while (true) {
            clock.advance(1000); m.onFix(fix(lon = EAST_EDGE + 0.003 + i++ * 0.0002)); m.tick()
            val out = m.session.outsideSince
            if (out != null && m.session.outsideConfirmed && clock.now() - out >= tunables.outsideStopS * 1000 - 1000) break
        }
        battery.percent = 10
        clock.advance(1000); m.tick()
        assertEquals(StopReason.LOW_BATTERY, m.session.stopReason)
        assertFalse(ports.events.any { it.state == TrackerState.WAITING })
    }

    @Test fun theClimbCountsEveryGoodFixNotOnlySharpOnes() {
        arriveAtPeakEdge()
        // 0.8.5: a lift ride seen through 35 m fixes counts (good = no worse than outside_min_accuracy_m).
        feed(240) { i -> fix(lat = CLAT + i * 0.00002, acc = 35.0, p = 750.0 - i * 11.0 / 240) }
        assertTrue(m.session.rodeLift)
        // Rougher fixes don't.
        val m2 = TrackerMachine(clock, battery, FakePorts())
        m2.start(both, between())
        clock.advance(300_000); m2.tick()
        clock.advance(1000); m2.onFix(fix(lon = EAST_EDGE + 0.003))
        for (i in 0 until 240) {
            clock.advance(1000); m2.onFix(fix(lat = CLAT + i * 0.00002, acc = 60.0, p = 750.0 - i * 11.0 / 240)); m2.tick()
        }
        assertFalse(m2.session.rodeLift)
    }

    // ---------------------------------------------------------------- drive-by dwell (contract 0.8.5)

    /** Riding around the base area, flat, for [seconds]. */
    private fun rideTheBase(seconds: Int) = feed(seconds) { i -> fix(lat = CLAT + (i % 60) * 0.0002, spd = 3.0, spdAcc = 1.0) }

    @Test fun fifteenMinutesInsideMakeLeavingStopAsBefore() {
        arriveAtPeakEdge()
        // A day on the magic carpet: never climbs. Riding, then Paused, 15 min in all.
        rideTheBase(300)
        feed(600) { fix() }
        assertEquals(TrackerState.PAUSED, m.session.state)
        assertFalse(m.session.rodeLift)
        assertEquals(tunables.driveByDwellS * 1000, m.session.dwellMs)
        // Then drives away: the outside rule stops tracking with boundary, not a drive-by.
        feed(900) { i -> fix(lon = farEast + i * 0.0002) }
        assertEquals(TrackerState.STOPPED, m.session.state)
        assertEquals(StopReason.BOUNDARY, m.session.stopReason)
        assertFalse(ports.events.any { it.state == TrackerState.WAITING })
    }

    @Test fun timeWithTheOutsideTimerRunningIsNoDwell() {
        arriveAtPeakEdge()
        // 10 min inside, 4 min at a gas station past the buffer, 4 min inside again: 18 min, but only 14 inside.
        rideTheBase(600)
        feed(240) { fix(lon = farEast, spd = 3.0, spdAcc = 1.0) }
        assertNotNull(m.session.outsideSince)
        rideTheBase(240)
        assertNull(m.session.outsideSince)
        assertTrue(m.session.dwellMs < tunables.driveByDwellS * 1000)
        // Leaving now is still a drive-by.
        feed(400) { i -> fix(lon = EAST_EDGE + 0.003 + i * 0.0002) }
        assertEquals(TrackerState.WAITING, m.session.state)
        assertEquals("resort-peak", ports.events.last().resortId)
    }

    @Test fun dwellCountsTimeThePhoneWasDownInside() {
        arriveAtPeakEdge()
        rideTheBase(300)
        val saved = Json.parseSession(Json.session(ports.saved!!))
        assertTrue(saved.dwellMs in 1 until tunables.driveByDwellS * 1000)
        // Off for 15 min with the outside timer not running: a real day lost matters more than a drive-by.
        clock.advance(900_000)
        val m2 = TrackerMachine(clock, battery, FakePorts())
        m2.restore(both, saved, savedResort = peak)
        assertTrue(m2.session.dwellMs >= tunables.driveByDwellS * 1000)
    }

    // ---------------------------------------------------------------- Start anyway (contract 0.8.1)

    @Test fun startAnywayKeepsRecordingBelowTheStopLevelForTheRestOfTheDay() {
        started()
        battery.percent = 9
        m.onBattery(battery.read()!!)
        assertEquals(StopReason.LOW_BATTERY, m.session.stopReason)
        assertEquals(StopReason.LOW_BATTERY, (m.start(config, fix()) as StartResult.Refused).reason)
        m.allowLowBattery()
        assertEquals("2026-12-07", ports.saved!!.batteryOkDate)
        assertEquals(StartResult.Started, m.start(config, fix()))
        assertTrue("the saver still applies", m.session.lowPower)
        assertEquals(tunables.batteryLowFixIntervalMs, ports.gpsInterval)
        battery.percent = 5
        m.onBattery(battery.read()!!)
        feed(20) { i -> fix(lat = CLAT + i * 0.0003) }
        assertEquals(TrackerState.RIDING, m.session.state)
        // Stopped and started again later that day: no asking again.
        m.stopByUser()
        clock.advance(3_600_000)
        assertEquals(StartResult.Started, m.start(config, fix()))
        m.stopByUser()
        // The next morning the stop level applies again.
        clock.t = nineAm + 24 * 3_600_000L
        assertEquals(StopReason.LOW_BATTERY, (m.start(config, fix()) as StartResult.Refused).reason)
        assertEquals(1, ports.notices.size)
    }

    @Test fun startAnywayAfterARefusedStartWaitsAndRecordsToo() {
        battery.percent = 8
        assertEquals(StopReason.LOW_BATTERY, (m.start(config, between()) as StartResult.Refused).reason)
        m.allowLowBattery()
        assertEquals(StartResult.Waiting, m.start(config, between()))
        wake(); clock.advance(1000); m.onFix(between())
        assertEquals("waiting at 8% keeps going", TrackerState.WAITING, m.session.state)
        waitUntilNotWaiting(::fix)
        assertEquals(TrackerState.RIDING, m.session.state)
        feed(30) { i -> fix(lat = CLAT + i * 0.0003) }
        assertEquals(TrackerState.RIDING, m.session.state)
        assertTrue(ports.notices.isEmpty())
    }

    /** [hour]:[min] on [day] of December 2026, at the test resort (Boise). */
    private fun boise(day: Int, hour: Int, min: Int = 0) =
        ZonedDateTime.of(LocalDate.of(2026, 12, day).atTime(hour, min), ZoneId.of(TZ)).toInstant().toEpochMilli()

    @Test fun startAnywayWhileTrackingGoesByTheResortsClock() {
        // Night skiing until 11:30 pm (day over 1:00 am), with the phone set to Honolulu, 3 hours behind.
        clock.z = ZoneId.of("Pacific/Honolulu")
        val night = config.copy(resorts = listOf(peak.copy(liftsClose = "23:30")))
        clock.t = boise(7, 23)
        started(night)
        battery.percent = 9
        m.allowLowBattery()
        assertEquals("the resort's date while tracking", "2026-12-07", ports.saved!!.batteryOkDate)
        clock.t = boise(7, 23, 59)
        m.onBattery(battery.read()!!); m.tick()
        assertTrue(m.session.state.active)
        // Midnight at the resort, 9 pm on the phone: the rider's day is over, so the stop level applies again.
        clock.t = boise(8, 0, 1)
        m.tick()
        assertEquals(StopReason.LOW_BATTERY, m.session.stopReason)
    }

    @Test fun startAnywayOtherwiseGoesByThePhonesClockAndCarriesOverOnArrival() {
        // 1:00 am in Boise is 10:00 pm the evening before on a phone set to Honolulu.
        clock.z = ZoneId.of("Pacific/Honolulu")
        clock.t = boise(8, 1)
        battery.percent = 9
        assertEquals(StopReason.LOW_BATTERY, (m.start(config, fix()) as StartResult.Refused).reason)
        m.allowLowBattery()
        assertEquals("the phone's date before a session", "2026-12-07", ports.saved!!.batteryOkDate)
        // At the resort it is already Dec 8: Start anyway stays on, now on the resort's clock.
        assertEquals(StartResult.Started, m.start(config, fix()))
        assertEquals("2026-12-08", m.session.batteryOkDate)
        feed(30) { i -> fix(lat = CLAT + i * 0.0003) }
        assertEquals(TrackerState.RIDING, m.session.state)
        // Stopped, it is back on the phone's clock, so a START later that evening doesn't ask again.
        m.stopByUser()
        assertEquals("2026-12-07", m.session.batteryOkDate)
        clock.t = boise(8, 2)
        assertEquals(StartResult.Waiting, m.start(config, between()))
        clock.t = boise(8, 2, 59); m.tick()
        assertEquals(TrackerState.WAITING, m.session.state)
        // Waiting goes by the phone's clock: its midnight (3:00 am in Boise) ends Start anyway.
        clock.t = boise(8, 3, 1); m.tick()
        assertEquals(StopReason.LOW_BATTERY, m.session.stopReason)
    }

    // ---------------------------------------------------------------- faults and saving

    @Test fun faultSinceIsWhenThePhoneStoppedRecording() {
        started()
        clock.advance(60_000)
        m.setFault(TrackerFault.LOCATION_OFF)
        val at = clock.now()
        assertEquals(at, m.session.faultSince)
        clock.advance(5_000)
        m.setFault(TrackerFault.NO_PERMISSION)
        assertEquals("still when it began", at, m.session.faultSince)
        m.setFault(null)
        assertEquals(0L, m.session.faultSince)
        m.setFault(TrackerFault.LOCATION_OFF)
        m.stopByUser()
        assertEquals(0L, m.session.faultSince)
    }

    @Test fun theNewSessionFieldsSurviveARestart() {
        val s = Session(
            state = TrackerState.WAITING,
            since = 5,
            waitEndsAt = 7,
            fromWaiting = true,
            rodeLift = true,
            lowBaroM = 2466.5,
            lowGpsM = 2400.0,
            dwellMs = 123_000,
            dwellAt = 11,
            heldStart = "hold-1",
            batteryOkDate = "2026-12-07",
            fault = TrackerFault.LOCATION_OFF,
            faultSince = 9,
        )
        assertEquals(s, Json.parseSession(Json.session(s)))
        // An older saved session without them reads with the defaults.
        val old = Json.parseSession("""{"state":"RIDING","since":1}""")
        assertEquals(TrackerState.RIDING, old.state)
        assertEquals("", old.batteryOkDate)
        assertFalse(old.fromWaiting)
        assertNull(old.lowBaroM)
        assertEquals(0L, old.dwellMs)
        assertEquals("", old.heldStart)
        // A state this version doesn't know reads as Off.
        assertEquals(TrackerState.OFF, Json.parseSession("""{"state":"SOMETHING_NEW"}""").state)
    }

    @Test fun theNewTunablesComeFromTheServer() {
        val t = Json.parseTunables(org.json.JSONObject("""{"waiting_check_s":120,"drive_by_climb_m":80,"drive_by_dwell_s":600}"""))
        assertEquals(120L, t.waitingCheckS)
        assertEquals(80.0, t.driveByClimbM, 0.0)
        assertEquals(600L, t.driveByDwellS)
        // A server that leaves them out (drive_by_dwell_s is new in 0.8.5) gets the contract's defaults.
        val d = Json.parseTunables(org.json.JSONObject("{}"))
        assertEquals(300L, d.waitingCheckS)
        assertEquals(100.0, d.driveByClimbM, 0.0)
        assertEquals(900L, d.driveByDwellS)
        assertEquals(15L, Json.parseTunables(org.json.JSONObject("""{"waiting_check_s":1}""")).waitingCheckS)
    }

    @Test fun pressureAltitudeClimbsAbout107MetersPer10Hectopascals() {
        val climb = TrackerMachine.pressureAltitudeM(740.0) - TrackerMachine.pressureAltitudeM(750.0)
        assertEquals(107.0, climb, 2.0)
    }
}
