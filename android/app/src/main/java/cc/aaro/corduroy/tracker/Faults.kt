package cc.aaro.corduroy.tracker

import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager
import android.os.Build
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import cc.aaro.corduroy.core.Battery
import cc.aaro.corduroy.core.Json
import cc.aaro.corduroy.core.LivePing
import cc.aaro.corduroy.core.Preflight
import cc.aaro.corduroy.core.StateEvent
import cc.aaro.corduroy.core.TrackerFault
import cc.aaro.corduroy.core.TrackerState
import cc.aaro.corduroy.data.Api
import cc.aaro.corduroy.data.EventRow
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.data.TrackDb
import cc.aaro.corduroy.log.DebugLog
import cc.aaro.corduroy.upload.Uploads
import java.util.UUID
import java.util.concurrent.TimeUnit

/** Plain words for each fault, for the notification. */
fun faultText(f: TrackerFault): Pair<String, String> = when (f) {
    TrackerFault.LOCATION_OFF -> "Location is off" to "Hesh can't record your runs. Tap to turn it back on."
    TrackerFault.NO_PERMISSION -> "Hesh can't see your location" to "Tap to turn location back on for Hesh."
    TrackerFault.APPROXIMATE_LOCATION -> "Hesh needs your precise location" to "Tap to turn on Precise location for Hesh."
    TrackerFault.BACKGROUND_RESTRICTED -> "Hesh can't run in the background" to "Tap to let it keep recording when the screen is off."
    TrackerFault.RESTART_BLOCKED -> "Tracking is on hold" to "Your phone paused Hesh. Tap to keep recording."
    TrackerFault.APP_CLOSED -> "Tracking stopped" to "Open Hesh to keep recording."
}

/** Permission and settings checks against the real phone. */
object PhoneChecks {
    fun runBlocker(c: Context): TrackerFault? = Preflight.runBlocker(Health.hasLocation(c), Health.hasCoarse(c))

    fun backgroundBlocker(c: Context): TrackerFault? =
        Preflight.backgroundBlocker(Health.hasLocation(c), Health.hasCoarse(c), Health.hasBackground(c), Build.VERSION.SDK_INT)

    /** A fault that can exist while the tracker runs, or null. */
    fun runningFault(c: Context): TrackerFault? = when {
        !Health.locationOn(c) -> TrackerFault.LOCATION_OFF
        backgroundRestricted(c) -> TrackerFault.BACKGROUND_RESTRICTED
        else -> null
    }

    fun backgroundRestricted(c: Context): Boolean =
        Build.VERSION.SDK_INT >= 28 && (c.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager).isBackgroundRestricted

    fun batteryPercent(c: Context): Int? {
        val bm = c.getSystemService(Context.BATTERY_SERVICE) as BatteryManager
        return bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY).takeIf { it in 0..100 }
    }

    /** Level and charger right now, from the last battery broadcast (nothing stays registered). Any thread. */
    fun battery(c: Context): Battery? {
        val i = runCatching { c.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED)) }.getOrNull()
        val level = i?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = i?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
        if (level < 0 || scale <= 0) return batteryPercent(c)?.let { Battery(it, false) }
        return Battery((level * 100 / scale).coerceIn(0, 100), i!!.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) != 0)
    }
}

/**
 * Tells the rider and the map that the phone can't record, when the tracker
 * itself cannot run to do it: a notification, a same-state `state` event with
 * the fault, and a live ping with it. Once per fault until tracking runs again.
 */
object FaultReporter {
    fun report(c: Context, fault: TrackerFault) {
        val prefs = Prefs(c)
        val s = prefs.session()
        val (title, text) = faultText(fault)
        Notifications.problem(c, title, text)
        DeviceLogSender.sendSoon(c, fault = true)
        if (!s.state.running || prefs.reportedFault == fault.wire) return
        prefs.reportedFault = fault.wire
        DebugLog.log("Can't record (${fault.wire}); telling the map")
        val req = OneTimeWorkRequestBuilder<FaultWorker>()
            .setInputData(workDataOf("fault" to fault.wire, "t" to System.currentTimeMillis()))
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .build()
        WorkManager.getInstance(c).enqueueUniqueWork("fault", ExistingWorkPolicy.REPLACE, req)
    }
}

class FaultWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        DebugLog.init(applicationContext)
        val fault = TrackerFault.fromWire(inputData.getString("fault")) ?: return Result.success()
        val at = inputData.getLong("t", System.currentTimeMillis())
        val prefs = Prefs(applicationContext)
        val token = prefs.token ?: return Result.success()
        val s = prefs.session()
        if (!s.state.running) return Result.success()
        val waiting = s.state == TrackerState.WAITING
        val dao = TrackDb.get(applicationContext).dao()
        // Waiting goes by live ping only (contract 0.8.3): no state event for it.
        if (runAttemptCount == 0 && !waiting) {
            val e = StateEvent(UUID.randomUUID().toString(), at, s.state, null, s.lowPower, fault, s.resortId)
            runCatching { dao.insertEvent(EventRow(e.id, e.t, Json.event(e).toString())) }
            Uploads.kickEvents(applicationContext)
        }
        val now = System.currentTimeMillis()
        val stale = (prefs.config()?.tunables?.staleAfterS ?: 180) * 1000
        val batt = PhoneChecks.batteryPercent(applicationContext) ?: s.lastBattery ?: return Result.success()
        val ping = LivePing(
            t = now,
            batt = batt,
            state = s.state,
            reason = null,
            lowPower = s.lowPower,
            fix = if (waiting) null else s.lastFix?.takeIf { now - s.lastFixAt <= stale },
            fault = fault,
            resortId = if (waiting) null else s.resortId,
        )
        return try {
            val r = Api(prefs.server, token).live(Json.live(ping))
            if (r.ok || r.code in 400..499) Result.success() else Result.retry()
        } catch (e: Exception) {
            Result.retry()
        }
    }
}

/**
 * Second line behind the wake-up alarm: every 15 minutes, if tracking should
 * be on but the tracker has been quiet for watchdog_s, restart it, or tell the
 * rider it stopped. A waiting tracker is quiet when a waiting check is more
 * than watchdog_s late (contract 0.8.0).
 */
class WatchdogWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val c = applicationContext
        DebugLog.init(c)
        val prefs = Prefs(c)
        val s = prefs.session()
        if (!s.state.running || TrackerService.instance != null) return Result.success()
        val now = System.currentTimeMillis()
        val quiet = if (s.state == TrackerState.WAITING) now - s.nextCheckAt else now - prefs.lastAliveAt
        val limit = (prefs.config()?.tunables?.watchdogS ?: 600) * 1000
        if (quiet < limit) return Result.success()
        DebugLog.log("Watchdog: tracker quiet for ${quiet / 1000} s")
        TrackerService.sendFromBackground(c, TrackerService.ACTION_RESUME)
        return Result.success()
    }

    companion object {
        fun schedule(c: Context) {
            val req = PeriodicWorkRequestBuilder<WatchdogWorker>(15, TimeUnit.MINUTES).build()
            WorkManager.getInstance(c).enqueueUniquePeriodicWork("watchdog", ExistingPeriodicWorkPolicy.KEEP, req)
        }
    }
}
