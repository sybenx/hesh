package cc.aaro.corduroy.tracker

import android.annotation.SuppressLint
import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import cc.aaro.corduroy.core.AwayRules
import cc.aaro.corduroy.core.AwayState
import cc.aaro.corduroy.core.AwayStep
import cc.aaro.corduroy.core.Fix
import cc.aaro.corduroy.core.Json
import cc.aaro.corduroy.core.LivePing
import cc.aaro.corduroy.core.StopReason
import cc.aaro.corduroy.core.TrackerState
import cc.aaro.corduroy.core.Tunables
import cc.aaro.corduroy.data.Api
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.log.DebugLog
import com.google.android.gms.location.CurrentLocationRequest
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import com.google.android.gms.tasks.Tasks
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/**
 * Away (contract 0.9.4), the phone side. After leaving the ski area the
 * tracker service is usually gone, so each ping is an inexact, Doze-friendly
 * alarm: one coarse location (no GPS window, no sensors), one live ping, the
 * next alarm. Nothing stays awake in between. The rules are in [AwayRules].
 */
object Away {
    private const val KEY = "away"

    private fun prefs(c: Context) = c.applicationContext.getSharedPreferences("corduroy", Context.MODE_PRIVATE)

    fun state(c: Context): AwayState? = prefs(c).getString(KEY, null)?.let(Json::parseAway)

    private fun save(c: Context, s: AwayState?) {
        prefs(c).edit().apply { if (s == null) remove(KEY) else putString(KEY, Json.away(s)) }.commit()
    }

    private fun tunables(c: Context): Tunables = Prefs(c).config()?.tunables ?: Tunables()

    fun begin(c: Context, dayOverAt: Long) {
        val s = AwayRules.begin(System.currentTimeMillis(), dayOverAt, tunables(c)) ?: return
        DebugLog.log("Away: pings until the day is over")
        save(c, s)
        alarm(c, s.nextAt)
    }

    /** Ends away; with [lastPing], one live ping without `away` says so. */
    fun end(c: Context, lastPing: Boolean, why: String) {
        state(c) ?: return
        DebugLog.log("Away ended: $why")
        save(c, null)
        alarm(c, null)
        if (lastPing) thread(name = "away-end") { send(c.applicationContext, null) }
    }

    /** A waiting or stopped ping the tracker makes meanwhile carries the last away position, so it doesn't look like away ended. */
    fun decorate(c: Context, ping: LivePing): LivePing {
        if (ping.fix != null || ping.away != null || ping.state.active) return ping
        val s = state(c) ?: return ping
        val reason = ping.reason
        if (ping.state == TrackerState.STOPPED && (reason == StopReason.DAY_OVER || reason == StopReason.LOW_BATTERY)) {
            // The tracker's own stop says it: this ping, without `away`, is the last one.
            end(c, lastPing = false, why = "tracker stopped (${reason.wire})")
            return ping
        }
        val at = AwayRules.recent(s, System.currentTimeMillis(), tunables(c)) ?: return ping
        val (state, why) = AwayRules.pingState(ping.state)
        return ping.copy(state = state, reason = why, away = at)
    }

    private fun pi(c: Context) = PendingIntent.getBroadcast(
        c,
        11,
        Intent(c, AwayReceiver::class.java),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    private fun alarm(c: Context, at: Long?) {
        val am = c.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        if (at == null) {
            am.cancel(pi(c)); return
        }
        // Inexact on purpose: Doze may stretch it, which is fine for a rough position.
        am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, maxOf(at, System.currentTimeMillis() + 5_000), pi(c))
    }

    /** One alarm's work, off the main thread. */
    internal fun wake(c: Context) {
        val s = state(c) ?: return
        val prefs = Prefs(c)
        val tun = tunables(c)
        val tracker = prefs.session().state
        if (prefs.token == null) {
            end(c, lastPing = false, why = "not joined"); return
        }
        if (AwayRules.endedByRiding(tracker)) {
            end(c, lastPing = false, why = "riding again"); return
        }
        val now = System.currentTimeMillis()
        val battery = PhoneChecks.battery(c)
        AwayRules.endBefore(s, now, battery, tun)?.let {
            end(c, lastPing = true, why = it.name.lowercase()); return
        }
        val step = AwayRules.onLocation(s, coarseFix(c), System.currentTimeMillis(), battery, tun)
        when (step) {
            is AwayStep.End -> end(c, lastPing = true, why = step.why.name.lowercase())
            is AwayStep.Skip -> {
                save(c, step.state); alarm(c, step.state.nextAt)
            }
            is AwayStep.Ping -> {
                save(c, step.state); alarm(c, step.state.nextAt)
                send(c, step.at)
            }
        }
    }

    @SuppressLint("MissingPermission")
    private fun coarseFix(c: Context): Fix? {
        if (!Health.hasCoarse(c) || !Health.hasBackground(c) || !Health.locationOn(c)) return null
        return runCatching {
            val req = CurrentLocationRequest.Builder()
                .setPriority(Priority.PRIORITY_BALANCED_POWER_ACCURACY)
                .setDurationMillis(20_000)
                .setMaxUpdateAgeMillis(60_000)
                .build()
            val loc = Tasks.await(LocationServices.getFusedLocationProviderClient(c).getCurrentLocation(req, null), 25, TimeUnit.SECONDS)
            loc?.let { Fix(t = it.time, lat = it.latitude, lon = it.longitude, acc = if (it.hasAccuracy()) it.accuracy.toDouble() else null) }
        }.onFailure { DebugLog.log("Away: no location (${it.javaClass.simpleName})") }.getOrNull()
    }

    /** A live ping with the tracker's current state and [at] as `away` (none: away ended). Blocking. */
    private fun send(c: Context, at: Fix?) {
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
        )
        runCatching { Api(prefs.server, token).live(Json.live(ping)) }
            .onSuccess { r -> if (!r.ok) DebugLog.log("Away ping refused: HTTP ${r.code}") }
            .onFailure { DebugLog.log("Away ping failed: ${Api.problem(it)}") }
    }
}

class AwayReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        DebugLog.init(context)
        val done = goAsync()
        val app = context.applicationContext
        thread(name = "away") {
            try {
                Away.wake(app)
            } catch (e: Exception) {
                DebugLog.log("Away check failed: ${e.javaClass.simpleName}")
            } finally {
                done.finish()
            }
        }
    }
}
