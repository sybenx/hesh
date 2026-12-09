package cc.aaro.corduroy.tracker

import android.annotation.SuppressLint
import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import cc.aaro.corduroy.core.AwayRules
import cc.aaro.corduroy.core.AwayState
import cc.aaro.corduroy.core.Tunables
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.log.DebugLog
import com.google.android.gms.location.CurrentLocationRequest
import com.google.android.gms.location.Geofence
import com.google.android.gms.location.GeofencingEvent
import com.google.android.gms.location.GeofencingRequest
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/**
 * Around town (contract 0.9.23): the group sees where everyone is all day,
 * whenever the tracker isn't riding. Moving: [AwayService] streams rough
 * locations. Settled (in a room, at dinner): no stream; a geofence around
 * the spot wakes it on leaving, and an alarm every around_heartbeat_s takes
 * one rough location and pings, so the dot stays.
 */
object Around {
    private const val FENCE = "around-spot"

    private fun tunables(c: Context): Tunables = Prefs(c).config()?.tunables ?: Tunables()

    /** Joined, "Track automatically" on, rough location allowed all the time, and a resort to measure from. */
    fun on(c: Context): Boolean {
        val prefs = Prefs(c)
        return prefs.joined && prefs.autoTrack && Health.hasCoarse(c) && Health.hasBackground(c) &&
            prefs.config()?.resorts?.isNotEmpty() == true
    }

    /**
     * Starts around town or keeps it in step: from app open, the 15-minute check, boot, the
     * tracker going off and every around location. Ends it when it can't or shouldn't run.
     * Never blocks.
     */
    fun ensure(c: Context, why: String) {
        val app = c.applicationContext
        val cur = Away.state(app)
        if (!on(app)) {
            if (cur?.around == true) {
                Away.drop(app, "around town off ($why)")
                unwatch(app)
            }
            return
        }
        if (Prefs(app).session().state.active) return // riding: the tracker posts the dot
        val tun = tunables(app)
        val s = if (cur?.around == true) cur else {
            DebugLog.log("Around town: on ($why)")
            AwayRules.beginAround(System.currentTimeMillis(), tun, cur).also { Away.save(app, it) }
        }
        after(app, s)
    }

    /** After a location (or a fresh start): stream while moving, else the spot's geofence and the heartbeat. */
    internal fun after(c: Context, s: AwayState) {
        if (!s.around) return
        if (AwayRules.streams(s, PhoneChecks.battery(c), tunables(c))) {
            unwatch(c)
            AwayService.start(c)
        } else {
            AwayService.stop(c)
            if (s.settled) s.spot?.let { watch(c, it.lat, it.lon) } else unwatch(c)
        }
        // Streaming, the heartbeat is only a backstop in case Android stops the stream.
        val now = System.currentTimeMillis()
        val streaming = AwayRules.streams(s, PhoneChecks.battery(c), tunables(c))
        heartbeatAt(c, if (streaming) now + tunables(c).aroundHeartbeatS * 1000 else maxOf(s.nextAt, now + 60_000))
    }

    /** One rough location and a ping: the heartbeat, or a wake on leaving the spot. Blocking. */
    @SuppressLint("MissingPermission")
    internal fun check(c: Context, why: String) {
        val s = Away.state(c)
        if (s?.around != true || !on(c)) return ensure(c, why)
        if (Prefs(c).session().state.active) return
        val req = CurrentLocationRequest.Builder()
            .setPriority(Priority.PRIORITY_BALANCED_POWER_ACCURACY)
            .setMaxUpdateAgeMillis(60_000)
            .setDurationMillis(20_000)
            .build()
        val loc = runCatching {
            com.google.android.gms.tasks.Tasks.await(
                LocationServices.getFusedLocationProviderClient(c).getCurrentLocation(req, null), 25, TimeUnit.SECONDS,
            )
        }.getOrNull()
        if (loc != null) Away.onLocation(c, Away.fix(loc))
        else Away.resend(c, "no location for the $why")
        Away.state(c)?.let { after(c, it) }
    }

    /** Settled: an exit geofence around the spot wakes the stream as they head out. */
    @SuppressLint("MissingPermission")
    private fun watch(c: Context, lat: Double, lon: Double) {
        val radius = tunables(c).aroundStillM.coerceAtLeast(100.0)
        val fence = Geofence.Builder()
            .setRequestId(FENCE)
            .setCircularRegion(lat, lon, radius.toFloat())
            .setExpirationDuration(Geofence.NEVER_EXPIRE)
            .setTransitionTypes(Geofence.GEOFENCE_TRANSITION_EXIT)
            .setNotificationResponsiveness(30_000)
            .build()
        val req = GeofencingRequest.Builder().setInitialTrigger(0).addGeofence(fence).build()
        runCatching { LocationServices.getGeofencingClient(c).addGeofences(req, fencePi(c)) }
            .onFailure { DebugLog.log("Around town: no geofence (${it.javaClass.simpleName})") }
    }

    private fun unwatch(c: Context) {
        runCatching { LocationServices.getGeofencingClient(c).removeGeofences(fencePi(c)) }
    }

    private fun fencePi(c: Context): PendingIntent {
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
        return PendingIntent.getBroadcast(c, 42, Intent(c, AroundFenceReceiver::class.java), flags)
    }

    private fun alarmPi(c: Context) = PendingIntent.getBroadcast(
        c, 43, Intent(c, AroundAlarmReceiver::class.java), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    /** The next heartbeat, also in Doze (Android allows one about every 9 minutes there). */
    private fun heartbeatAt(c: Context, t: Long) {
        val am = c.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        try {
            if (Build.VERSION.SDK_INT < 31 || am.canScheduleExactAlarms()) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, t, alarmPi(c))
            else am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, t, alarmPi(c))
        } catch (e: SecurityException) {
            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, t, alarmPi(c))
        }
    }

    /** Around town ended: no alarm, no geofence. */
    internal fun cancel(c: Context) {
        (c.getSystemService(Context.ALARM_SERVICE) as AlarmManager).cancel(alarmPi(c))
        unwatch(c)
    }
}

/** The heartbeat alarm: one rough location and a ping. */
class AroundAlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        DebugLog.init(context)
        val app = context.applicationContext
        val done = goAsync()
        thread(name = "around-check") {
            try {
                Around.check(app, "check")
            } catch (e: Exception) {
                DebugLog.log("Around town: check failed (${e.javaClass.simpleName})")
            } finally {
                done.finish()
            }
        }
    }
}

/** Left the settled spot: back to the moving pace right away. */
class AroundFenceReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        DebugLog.init(context)
        val ev = GeofencingEvent.fromIntent(intent) ?: return
        if (ev.hasError() || ev.geofenceTransition != Geofence.GEOFENCE_TRANSITION_EXIT) return
        val app = context.applicationContext
        val s = Away.state(app) ?: return
        if (!s.around) return
        DebugLog.log("Around town: on the move")
        val moving = s.copy(settled = false, nextAt = System.currentTimeMillis())
        Away.save(app, moving)
        Around.after(app, moving)
    }
}
