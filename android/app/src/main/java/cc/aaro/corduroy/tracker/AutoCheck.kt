package cc.aaro.corduroy.tracker

import android.Manifest
import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.location.Location
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import cc.aaro.corduroy.BuildConfig
import cc.aaro.corduroy.R
import cc.aaro.corduroy.core.AutoCheck
import cc.aaro.corduroy.core.AutoCheckInput
import cc.aaro.corduroy.core.AutoCheckRules
import cc.aaro.corduroy.core.DeviceLogRules
import cc.aaro.corduroy.core.PhoneHealth
import cc.aaro.corduroy.core.Tunables
import cc.aaro.corduroy.data.Api
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.log.DebugLog
import cc.aaro.corduroy.ui.MainActivity
import cc.aaro.corduroy.ui.SetupChecks
import cc.aaro.corduroy.ui.debugLogHeader
import com.google.android.gms.location.CurrentLocationRequest
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import com.google.android.gms.tasks.Task
import java.time.LocalDate
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlin.coroutines.resume
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Auto start that doesn't wait for a geofence (0.4.8). On app open and every
 * 15 minutes the phone looks where it is (the last known position, or one
 * rough fresh one; GPS is never kept on for this) and, near a resort within
 * the hours, starts the tracker exactly as a geofence entry does. When a
 * missing permission stands in the way, the rider is told once a day.
 */
object AutoCheckRunner {
    private const val ID_PERMISSION = 5
    private const val ID_TAP_TO_START = 6

    @Volatile private var busy = false

    /** From MainActivity.onResume: never blocks the screen. */
    fun fromOpen(c: Context) {
        val app = c.applicationContext
        if (busy) return
        busy = true
        thread(name = "auto-check") {
            try {
                kotlinx.coroutines.runBlocking { run(app, foreground = true) }
                Around.ensure(app, "app opened")
            } catch (e: Exception) {
                DebugLog.log("Auto check failed: ${e.javaClass.simpleName} ${e.message}")
            } finally {
                busy = false
            }
            PhoneHealthSender.sendIfDue(app)
            DeviceLogSender.sendIfDue(app)
        }
    }

    suspend fun run(c: Context, foreground: Boolean) {
        val prefs = Prefs(c)
        if (!prefs.joined || !prefs.autoTrack) return
        val cfg = prefs.config()
        val tun = cfg?.tunables ?: Tunables()
        val fine = Health.hasLocation(c)
        val running = prefs.session().state.running
        val quiet = AutoTrack.quietToday(c)
        // Only look for a position when it could matter.
        val here = if (fine && !running && !quiet && cfg != null) position(c, tun, oldWillDo = foreground || Health.hasBackground(c)) else null
        val now = System.currentTimeMillis()
        val decision = AutoCheckRules.decide(
            AutoCheckInput(
                joined = prefs.joined,
                autoTrack = prefs.autoTrack,
                fine = fine,
                background = Health.hasBackground(c),
                foreground = foreground,
                sdk = Build.VERSION.SDK_INT,
                running = running,
                quietToday = quiet,
                lat = here?.latitude,
                lon = here?.longitude,
                now = now,
                config = cfg,
            ),
        )
        val where = if (foreground) "app open" else "15-minute check"
        when (decision) {
            AutoCheck.Off, AutoCheck.Running, AutoCheck.NotNear -> Unit
            AutoCheck.Quiet -> DebugLog.log("Auto check ($where): stopped by hand today")
            AutoCheck.Unknown -> DebugLog.log("Auto check ($where): ${if (cfg == null) "no settings yet" else "no position"}")
            AutoCheck.NoLocation -> {
                DebugLog.log("Auto check ($where): no precise location permission")
                permissionNotice(c, prefs, allowedAtAll = false)
            }
            is AutoCheck.Held -> {
                DebugLog.log("Auto check ($where): near ${decision.resort.name}, before the hours")
                // As a geofence entry before the hours does: start once the phone heads out.
                if (prefs.autoSpot.isEmpty() && here != null) AutoTrack.markSpot(c, here.latitude, here.longitude)
            }
            AutoCheck.BlindWithoutAllTheTime -> {
                DebugLog.log("Auto check ($where): no position without Allow all the time; it can't start by itself")
                if (AutoCheckRules.blindNoticeDue(prefs.permNoticeDate, java.time.LocalDateTime.now())) permissionNotice(c, prefs, allowedAtAll = true)
            }
            is AutoCheck.NeedsAllTheTime -> {
                DebugLog.log("Auto check ($where): near ${decision.resort.name} but can't start without Allow all the time")
                permissionNotice(c, prefs, allowedAtAll = true)
            }
            is AutoCheck.Start -> {
                DebugLog.log("Auto check ($where): near ${decision.resort.name}; starting")
                AutoTrack.dropSpot(c)
                start(c, prefs, foreground, decision.resort.name)
                if (decision.askAllTheTime) permissionNotice(c, prefs, allowedAtAll = true)
            }
        }
    }

    private fun start(c: Context, prefs: Prefs, foreground: Boolean, resortName: String) {
        if (foreground && !cc.aaro.corduroy.update.Updater.foreground && !Health.hasBackground(c) && Build.VERSION.SDK_INT >= 34) {
            // The app was closed while the position came in: Android won't start it now without "all the time".
            DebugLog.log("Auto check: app closed before the start; asking for a tap")
            tapToStartNotice(c, prefs, resortName)
            return
        }
        val i = Intent(c, TrackerService::class.java)
            .setAction(TrackerService.ACTION_AUTO_START)
            .putExtra(TrackerService.EXTRA_FROM_OPEN, foreground)
        try {
            ContextCompat.startForegroundService(c, i)
        } catch (e: Exception) {
            // Android 12+ may refuse a start from the background (battery saving on for Hesh).
            DebugLog.log("Auto check: Android refused the start (${e.javaClass.simpleName}); asking for a tap")
            tapToStartNotice(c, prefs, resortName)
        }
    }

    /**
     * The last known position when fresh enough, else one rough fresh one. Null without one.
     * [oldWillDo]: else an older one. Not in the background without "Allow all the time": no fresh one
     * ever comes there, and one from home last week would say "not near a mountain" for good.
     */
    @SuppressLint("MissingPermission")
    private suspend fun position(c: Context, tun: Tunables, oldWillDo: Boolean): Location? {
        val client = LocationServices.getFusedLocationProviderClient(c)
        val last = runCatching { await(client.lastLocation) }.getOrNull()
        val lastAt = last?.let { System.currentTimeMillis() - (SystemClock.elapsedRealtimeNanos() - it.elapsedRealtimeNanos) / 1_000_000 }
        if (last != null && !AutoCheckRules.positionStale(lastAt, System.currentTimeMillis(), tun)) return last
        val req = CurrentLocationRequest.Builder()
            .setPriority(Priority.PRIORITY_BALANCED_POWER_ACCURACY)
            .setDurationMillis(30_000)
            .setMaxUpdateAgeMillis(tun.staleAfterS * 1000L)
            .build()
        val fresh = withTimeoutOrNull(35_000) { runCatching { await(client.getCurrentLocation(req, null)) }.getOrNull() }
        return fresh ?: last.takeIf { oldWillDo }
    }

    private suspend fun <T> await(task: Task<T>): T? = suspendCancellableCoroutine { cont ->
        task.addOnCompleteListener { t -> if (cont.isActive) cont.resume(if (t.isSuccessful) t.result else null) }
    }

    /** "Allow all the time" (or location at all) is missing near a resort: once a day, a tap opens Hesh's settings. */
    private fun permissionNotice(c: Context, prefs: Prefs, allowedAtAll: Boolean) {
        val today = LocalDate.now().toString()
        if (!AutoCheckRules.noticeDue(prefs.permNoticeDate, today)) return
        val title = if (allowedAtAll) "Hesh needs location all the time" else "Hesh can't use your location"
        val text = if (allowedAtAll) "Tap Permissions, then Location, then Allow all the time, so it records your day on its own."
        else "Tap Permissions, then Location, then Allow all the time. Without it, your day won't be recorded."
        val settings = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", c.packageName, null))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val tap = PendingIntent.getActivity(c, 51, settings, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        if (notify(c, ID_PERMISSION, title, text, tap)) prefs.permNoticeDate = today
        DeviceLogSender.sendSoon(c, fault = true)
    }

    /** Near a resort but Android wouldn't let Hesh start by itself: once a day, a tap opens Hesh, which starts it. */
    private fun tapToStartNotice(c: Context, prefs: Prefs, resortName: String) {
        val today = LocalDate.now().toString()
        if (!AutoCheckRules.noticeDue(prefs.startNoticeDate, today)) return
        val open = PendingIntent.getActivity(
            c, 52,
            Intent(c, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        if (notify(c, ID_TAP_TO_START, "You're at $resortName", "Tap to start recording your day.", open)) prefs.startNoticeDate = today
        DeviceLogSender.sendSoon(c, fault = true)
    }

    private fun notify(c: Context, id: Int, title: String, text: String, tap: PendingIntent): Boolean {
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(c, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            DebugLog.log("Could not show notification (no permission): $title")
            return false
        }
        val n = NotificationCompat.Builder(c, Notifications.CH_ALERTS)
            .setSmallIcon(R.drawable.ic_stat_track)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setAutoCancel(true)
            .setContentIntent(tap)
            .build()
        NotificationManagerCompat.from(c).notify(id, n)
        return true
    }

    /** Every 15 minutes (Android's shortest): the auto check and, when due, the log. */
    fun schedule(c: Context) {
        val req = PeriodicWorkRequestBuilder<AutoCheckWorker>(15, TimeUnit.MINUTES).build()
        WorkManager.getInstance(c).enqueueUniquePeriodicWork("auto-check", ExistingPeriodicWorkPolicy.KEEP, req)
    }
}

class AutoCheckWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val c = applicationContext
        DebugLog.init(c)
        runCatching { AutoCheckRunner.run(c, foreground = false) }
            .onFailure { DebugLog.log("Auto check failed: ${it.javaClass.simpleName} ${it.message}") }
        runCatching { Around.ensure(c, "15-minute check") }
        PhoneHealthSender.sendIfDue(c)
        DeviceLogSender.sendIfDue(c)
        return Result.success()
    }
}

/** Whether this phone is set up to record by itself (contract 0.9.29), for the group's organizers. Never on the main thread. */
object PhoneHealthSender {
    private val lock = Any()

    /** Blocking. At once when something changed, else every 30 minutes. A failure is tried again at the next check. */
    fun sendIfDue(c: Context) {
        val prefs = Prefs(c)
        val token = prefs.token ?: return
        synchronized(lock) {
            val problems = PhoneHealth.problems(
                PhoneHealth.Input(
                    locationOn = Health.locationOn(c),
                    fine = Health.hasLocation(c),
                    coarse = Health.hasCoarse(c),
                    background = Health.hasBackground(c),
                    keepRunning = SetupChecks.keepRunning(c),
                    notifications = SetupChecks.notifications(c),
                    autoTrack = prefs.autoTrack,
                ),
            )
            val version = BuildConfig.VERSION_NAME
            val key = "$version:${problems.joinToString(",")}"
            val now = System.currentTimeMillis()
            if (!PhoneHealth.due(prefs.healthSent, prefs.healthSentAt, key, now)) return
            try {
                val r = Api(prefs.server, token).phoneHealth(PhoneHealth.json(now, version, problems))
                if (r.ok) {
                    if (key != prefs.healthSent) DebugLog.log("Phone check sent: ${problems.joinToString().ifEmpty { "all set" }}")
                    prefs.healthSent = key
                    prefs.healthSentAt = now
                } else DebugLog.log("Phone check not sent: HTTP ${r.code}")
            } catch (e: Exception) {
                DebugLog.log("Phone check not sent: ${Api.problem(e)}")
            }
        }
    }
}

/** The phone's log to the server (contract 0.9.12), so a problem shows without the phone in hand. Never on the main thread. */
object DeviceLogSender {
    private val lock = Any()

    /** Blocking. At most every 30 minutes, or every 2 for a fault. Failures only log a line. */
    fun sendIfDue(c: Context, fault: Boolean = false) {
        val prefs = Prefs(c)
        val token = prefs.token ?: return
        synchronized(lock) {
            val now = System.currentTimeMillis()
            if (!DeviceLogRules.due(prefs.logSentAt, now, fault)) return
            prefs.logSentAt = now
        }
        try {
            DebugLog.init(c)
            val body = DeviceLogRules.body(debugLogHeader(c, prefs), DebugLog.text())
            val r = Api(prefs.server, token).deviceLog(body)
            if (!r.ok) DebugLog.log("Log not sent: HTTP ${r.code}")
        } catch (e: Exception) {
            DebugLog.log("Log not sent: ${Api.problem(e)}")
        }
    }

    /** From any thread, including the main one. */
    fun sendSoon(c: Context, fault: Boolean = false) {
        val app = c.applicationContext
        thread(name = "device-log") { runCatching { sendIfDue(app, fault) } }
    }
}
