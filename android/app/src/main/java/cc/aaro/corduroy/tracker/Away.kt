package cc.aaro.corduroy.tracker

import android.annotation.SuppressLint
import android.content.Context
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.location.Location
import android.os.Build
import android.os.HandlerThread
import android.os.IBinder
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import cc.aaro.corduroy.core.AwayRules
import cc.aaro.corduroy.core.AwayState
import cc.aaro.corduroy.core.AwayStep
import cc.aaro.corduroy.core.Fix
import cc.aaro.corduroy.core.Json
import cc.aaro.corduroy.core.LivePing
import cc.aaro.corduroy.core.AwayEnd
import cc.aaro.corduroy.core.FarReport
import cc.aaro.corduroy.core.Lodging
import cc.aaro.corduroy.core.LodgingRules
import cc.aaro.corduroy.core.ResortInfo
import cc.aaro.corduroy.core.StopReason
import cc.aaro.corduroy.core.TrackerState
import cc.aaro.corduroy.core.Tunables
import cc.aaro.corduroy.data.Api
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.log.DebugLog
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import kotlin.concurrent.thread

/**
 * Away (contract 0.9.4), the phone side: [AwayService] streams coarse
 * locations and each one goes through [AwayRules] to a live ping. The state
 * is saved so a restarted app picks it up again.
 */
object Away {
    private const val KEY = "away"

    private fun prefs(c: Context) = c.applicationContext.getSharedPreferences("corduroy", Context.MODE_PRIVATE)

    fun state(c: Context): AwayState? = prefs(c).getString(KEY, null)?.let(Json::parseAway)

    internal fun save(c: Context, s: AwayState?) {
        prefs(c).edit().apply { if (s == null) remove(KEY) else putString(KEY, Json.away(s)) }.commit()
    }

    private fun tunables(c: Context): Tunables = Prefs(c).config()?.tunables ?: Tunables()

    fun begin(c: Context, endsAt: Long, left: ResortInfo?) {
        if (Around.on(c)) return Around.ensure(c, "left the mountain")
        val s = AwayRules.begin(System.currentTimeMillis(), endsAt, tunables(c), left?.let(Json::resort)) ?: return
        DebugLog.log("Away: pings until an hour or so after the lifts close")
        save(c, s)
        AwayService.start(c)
    }

    /**
     * Ends away; with [lastPing], one live ping without `away` says so. Around town (0.9.24)
     * only ends by [riding] again; anything else keeps it going.
     */
    fun end(c: Context, lastPing: Boolean, why: String, backHome: Boolean = false, riding: Boolean = false) {
        if (!riding && Around.on(c)) return Around.ensure(c, why)
        state(c) ?: return
        Around.cancel(c)
        DebugLog.log("Away ended: $why")
        save(c, null)
        AwayService.stop(c)
        if (lastPing) thread(name = "away-end") { send(c.applicationContext, null, backHome = backHome) }
    }

    /** A waiting or stopped ping the tracker makes meanwhile carries the last away position, so it doesn't look like away ended. */
    fun decorate(c: Context, ping: LivePing): LivePing {
        if (ping.fix != null || ping.away != null || ping.far != null || ping.backHome || ping.state.active) return ping
        val s = state(c) ?: return ping
        val reason = ping.reason
        if (!s.around && ping.state == TrackerState.STOPPED && (reason == StopReason.DAY_OVER || reason == StopReason.LOW_BATTERY)) {
            // The tracker's own stop says it: this ping, without `away`, is the last one.
            end(c, lastPing = false, why = "tracker stopped (${reason.wire})")
            return ping
        }
        val at = AwayRules.recent(s, System.currentTimeMillis(), tunables(c)) ?: return ping
        val (state, why) = AwayRules.pingState(ping.state)
        return ping.copy(state = state, reason = why, away = at)
    }

    /** One location from the stream, on a worker thread. */
    internal fun onLocation(c: Context, fix: Fix?) {
        val s = state(c) ?: return
        val prefs = Prefs(c)
        val tun = tunables(c)
        if (prefs.token == null) {
            drop(c, "not joined"); return
        }
        if (AwayRules.endedByRiding(prefs.session().state)) {
            end(c, lastPing = false, why = "riding again", riding = true); return
        }
        val lodging = fix?.let { learnLodging(c, it, tun) } ?: prefs.lodging
        when (val step = AwayRules.onLocation(s, fix, System.currentTimeMillis(), PhoneChecks.battery(c), tun, leftResort(s, fix, c), lodging)) {
            is AwayStep.End -> end(c, lastPing = true, why = step.why.name.lowercase(), backHome = step.why == AwayEnd.BACK_HOME)
            is AwayStep.Skip -> save(c, step.state)
            is AwayStep.Far -> {
                save(c, step.state)
                send(c, null, far = step.report)
            }
            is AwayStep.Ping -> {
                save(c, step.state)
                send(c, step.at)
            }
        }
    }

    /** Lodging (0.9.4): an away location may be the day's first. */
    private fun learnLodging(c: Context, fix: Fix, tun: Tunables): Lodging? {
        val prefs = Prefs(c)
        val cur = prefs.lodging
        val resorts = prefs.config()?.resorts ?: return cur
        val today = java.time.LocalDate.now().toString()
        // Ridden today with no lodging found first: the first location after leaving is on the way somewhere.
        val l = LodgingRules.learn(cur, fix, today, resorts, tun, rodeToday = prefs.session().rodeDate == today)
        if (l != null && l != cur) prefs.lodging = l
        return l
    }

    /** Ends away and around town without a last ping (left the group, or around town turned off). */
    internal fun drop(c: Context, why: String) {
        state(c) ?: return
        DebugLog.log("Away ended: $why")
        save(c, null)
        AwayService.stop(c)
        Around.cancel(c)
    }

    /** Settled with no new location: the last position again, so the dot stays. Blocking. */
    internal fun resend(c: Context, why: String) {
        val s = state(c) ?: return
        val last = s.last ?: s.spot ?: return
        DebugLog.log("Around town: $why, the last position again")
        val now = System.currentTimeMillis()
        save(c, s.copy(nextAt = now + tunables(c).aroundHeartbeatS * 1000))
        if (s.far) return
        send(c, last.copy(t = now))
    }

    private var parsed: Pair<String, ResortInfo?>? = null

    private fun leftResort(s: AwayState, fix: Fix?, c: Context): ResortInfo? {
        // Around town (0.9.24): measured from the nearest resort.
        if (s.around) return fix?.let { f -> Prefs(c).config()?.resorts?.let { AwayRules.nearest(it, f) } }
        val text = s.resortJson ?: return null
        parsed?.let { if (it.first == text) return it.second }
        return Json.parseResort(text).also { parsed = text to it }
    }

    /** The stream's period now: the fast pace, or the road pace the rules chose. */
    internal fun intervalMs(c: Context): Long = state(c)?.intervalMs?.takeIf { it > 0 } ?: tunables(c).awayPingIntervalMs

    /** Coarse updates every [every] ms: network or low-power, never GPS. */
    @SuppressLint("MissingPermission")
    internal fun stream(c: Context, callback: LocationCallback, looper: android.os.Looper, every: Long): Boolean {
        if (!Health.hasCoarse(c) || !Health.hasBackground(c)) return false
        // Far-zone checks are rare and rough: the lowest-power source will do.
        val far = every >= tunables(c).awayFarCheckS * 1000
        val req = LocationRequest.Builder(if (far) Priority.PRIORITY_LOW_POWER else Priority.PRIORITY_BALANCED_POWER_ACCURACY, every)
            .setMinUpdateIntervalMillis(every)
            .setWaitForAccurateLocation(false)
            .build()
        return runCatching {
            LocationServices.getFusedLocationProviderClient(c).requestLocationUpdates(req, callback, looper)
        }.isSuccess
    }

    internal fun unstream(c: Context, callback: LocationCallback) {
        runCatching { LocationServices.getFusedLocationProviderClient(c).removeLocationUpdates(callback) }
    }

    internal fun fix(l: Location) = Fix(
        t = l.time, lat = l.latitude, lon = l.longitude,
        spd = if (l.hasSpeed()) l.speed.toDouble() else null,
        acc = if (l.hasAccuracy()) l.accuracy.toDouble() else null,
    )

    /** A live ping with the tracker's current state and [at] as `away` (none: away ended). Blocking. */
    private fun send(c: Context, at: Fix?, far: FarReport? = null, backHome: Boolean = false) {
        val prefs = Prefs(c)
        val token = prefs.token ?: return
        val session = prefs.session()
        val tun = tunables(c)
        val battery = PhoneChecks.battery(c) ?: return
        val (state, reason) = AwayRules.pingState(session.state)
        if (state.active) return
        val ping = LivePing(
            t = System.currentTimeMillis(),
            batt = battery.percent,
            state = state,
            reason = reason,
            lowPower = !battery.charging && battery.percent <= tun.batteryLowPct,
            fix = null,
            away = at,
            far = far,
            backHome = backHome,
        )
        runCatching { Api(prefs.server, token).live(Json.live(ping)) }
            .onSuccess { r -> if (!r.ok) DebugLog.log("Away ping refused: HTTP ${r.code}") }
            .onFailure { DebugLog.log("Away ping failed: ${Api.problem(it)}") }
    }
}

/**
 * Away's own small location service: keeps a coarse location stream alive
 * every away_ping_interval_ms (alarms can't wake that often), no GPS, no
 * sensors, no wakelock. Stops itself once away has ended.
 */
class AwayService : Service() {
    private lateinit var worker: HandlerThread
    private var streaming = false
    private var period = 0L
    private val callback = object : LocationCallback() {
        override fun onLocationResult(r: LocationResult) {
            val l = r.lastLocation ?: return
            val c = applicationContext
            Away.onLocation(c, Away.fix(l))
            val s = Away.state(c)
            if (s == null) {
                stopSelf(); return
            }
            // Around town (0.9.24): settled or low battery, the stream stops until the phone moves.
            if (s.around && !AwayRules.streams(s, PhoneChecks.battery(c), Prefs(c).config()?.tunables ?: Tunables())) {
                Around.after(c, s)
                return
            }
            // Open road or back to the near pace: ask for locations at the new period.
            val every = Away.intervalMs(c)
            if (every != period) {
                Away.unstream(c, this)
                period = every
                streaming = Away.stream(c, this, worker.looper, every)
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        DebugLog.init(this)
        worker = HandlerThread("away").apply { start() }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val ok = runCatching {
            ServiceCompat.startForeground(
                this,
                Notifications.ID_AWAY,
                Notifications.away(this),
                if (Build.VERSION.SDK_INT >= 29) ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION else 0,
            )
        }.onFailure { DebugLog.log("Away: could not go foreground (${it.javaClass.simpleName})") }.isSuccess
        if (!ok || Away.state(this) == null) {
            stopSelf(); return START_NOT_STICKY
        }
        if (!streaming) {
            period = Away.intervalMs(this)
            streaming = Away.stream(this, callback, worker.looper, period)
            if (!streaming) {
                DebugLog.log("Away: no location stream")
                stopSelf(); return START_NOT_STICKY
            }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        if (streaming) Away.unstream(this, callback)
        worker.quitSafely()
        super.onDestroy()
    }

    companion object {
        fun start(c: Context) {
            runCatching { ContextCompat.startForegroundService(c, Intent(c, AwayService::class.java)) }
                .onFailure { DebugLog.log("Away: could not start (${it.javaClass.simpleName})") }
        }

        fun stop(c: Context) {
            c.stopService(Intent(c, AwayService::class.java))
        }
    }
}
