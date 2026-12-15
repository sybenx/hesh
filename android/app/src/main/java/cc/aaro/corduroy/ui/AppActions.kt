package cc.aaro.corduroy.ui

import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.FileProvider
import cc.aaro.corduroy.BuildConfig
import cc.aaro.corduroy.core.TrackerUi
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.data.TrackDb
import cc.aaro.corduroy.log.DebugLog
import cc.aaro.corduroy.media.MediaWatcher
import cc.aaro.corduroy.tracker.Health
import cc.aaro.corduroy.tracker.Notifications
import cc.aaro.corduroy.tracker.PhoneChecks
import cc.aaro.corduroy.tracker.StatusHub
import java.io.File
import java.time.ZoneId
import java.util.Date

/** The one-time setup's rows, read from the phone. Safe on any thread. */
object SetupChecks {
    /** "Location, all the time": precise location, and all the time where Android asks for that apart. */
    fun location(c: Context) = Health.hasLocation(c) && Health.hasBackground(c)

    fun notifications(c: Context) = Health.hasNotifications(c) && NotificationManagerCompat.from(c).areNotificationsEnabled()

    /** "Keep running in the background": no battery optimization, and not restricted in the app's battery settings. */
    fun keepRunning(c: Context) = Health.batteryExempt(c) && !PhoneChecks.backgroundRestricted(c)

    fun photos(c: Context) = MediaWatcher.canRead(c)

    /** The bridge's `setup_needed`: a row recording all day depends on is missing. Photos are extra. */
    fun needed(c: Context) = !location(c) || !notifications(c) || !keepRunning(c)

    /** Rows still to allow, photos included. */
    fun missing(c: Context) = listOf(location(c), notifications(c), keepRunning(c), photos(c)).count { !it }
}

/** The bridge's `trackerState()`: what the map draws for recording, as JSON. Safe on any thread. */
fun trackerUiJson(c: Context, prefs: Prefs): String {
    val refusal = StatusHub.refusal.value
    return TrackerUi.json(
        TrackerUi.Input(
            session = StatusHub.session.value ?: prefs.session(),
            now = System.currentTimeMillis(),
            zone = ZoneId.systemDefault(),
            starting = StatusHub.starting.value,
            startingSince = StatusHub.startingSince.value,
            refusal = refusal?.reason,
            refusedAt = refusal?.at ?: 0,
            battery = PhoneChecks.battery(c),
            locationOn = Health.locationOn(c),
            fineLocation = Health.hasLocation(c),
            setupNeeded = SetupChecks.needed(c),
            lastAliveAt = prefs.lastAliveAt,
            skiArea = TrackHere.offer.value?.let { it.skiAreaId to it.name },
            autoTrack = cc.aaro.corduroy.tracker.AutoTrack.enabled(c) && !cc.aaro.corduroy.tracker.AutoTrack.quietToday(c),
            alertsOff = !SetupChecks.notifications(c),
            limited = !SetupChecks.keepRunning(c),
            onlyOpen = Health.hasLocation(c) && !Health.hasBackground(c),
        ),
    ).toString()
}

/**
 * Signs this phone out: deletes what it still holds for the rider and
 * forgets them. Stop the tracker first; the caller reloads the map.
 */
fun leaveGroup(context: Context, prefs: Prefs) {
    DebugLog.log("Signing out on this phone")
    val app = context.applicationContext
    Thread { runCatching { TrackDb.get(app).clearAllTables() } }.start()
    cc.aaro.corduroy.tracker.Away.drop(app, "signed out")
    prefs.forget()
    StatusHub.session.value = null
    StatusHub.refusal.value = null
    StatusHub.message.value = null
    NotificationManagerCompat.from(context).cancel(Notifications.ID_STOPPED)
    Notifications.clearProblem(context)
}

/** The rolling log plus a short summary of the phone and settings: what Share log sends and what goes to the server. */
fun debugLogText(context: Context, prefs: Prefs): String = debugLogHeader(context, prefs) + DebugLog.text()

fun debugLogHeader(context: Context, prefs: Prefs): String {
    val s = prefs.session()
    return buildString {
        appendLine("Hesh ${BuildConfig.VERSION_NAME} (${if (BuildConfig.DEBUG) "debug" else "release"})")
        appendLine("Phone: ${Build.MANUFACTURER} ${Build.MODEL}, Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})")
        appendLine("Server: ${prefs.server}")
        appendLine("State: ${s.state} since ${Date(s.since)}; resort: ${s.resortName}; reason: ${s.reason}; low power ${s.lowPower}")
        appendLine(
            "Location ${Health.hasLocation(context)}, all the time ${Health.hasBackground(context)}, " +
                "notifications ${SetupChecks.notifications(context)}, battery exempt ${Health.batteryExempt(context)}, " +
                "background restricted ${PhoneChecks.backgroundRestricted(context)}, location on ${Health.locationOn(context)}, " +
                "photos ${SetupChecks.photos(context)}",
        )
        appendLine("Photos over cell ${prefs.cellUpload}; last upload ${Date(prefs.lastUploadAt)}; last live ${Date(prefs.lastLiveOkAt)}")
        runCatching {
            val motion = cc.aaro.corduroy.tracker.MotionFiles.closed(cc.aaro.corduroy.tracker.MotionFiles.dir(context))
            appendLine("Motion files unsent: ${motion.size} (${motion.sumOf { it.first.length() } / 1024} KB)")
        }
        appendLine(
            "Auto start ${prefs.autoTrack}, quiet today ${cc.aaro.corduroy.tracker.AutoTrack.quietToday(context)}, " +
                "spot '${prefs.autoSpot}', waiting by auto ${prefs.autoWaiting}, service ${cc.aaro.corduroy.tracker.TrackerService.instance != null}",
        )
        appendLine("Config: ${prefs.configJson?.take(600)}")
        appendLine("----")
    }
}

/** Shares the rolling log plus a short summary of the phone and settings. */
fun shareDebugLog(context: Context, prefs: Prefs) {
    val dir = File(context.cacheDir, "share").apply { mkdirs() }
    val f = File(dir, "hesh-log.txt")
    f.writeText(debugLogText(context, prefs))
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", f)
    val send = Intent(Intent.ACTION_SEND)
        .setType("text/plain")
        .putExtra(Intent.EXTRA_STREAM, uri)
        .putExtra(Intent.EXTRA_SUBJECT, "Hesh log")
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    context.startActivity(Intent.createChooser(send, "Share log").fromAnywhere(context))
}

/** The system share sheet with [text] (the web map's "Share the mountain" link). */
fun shareText(context: Context, text: String) {
    val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text)
    context.startActivity(Intent.createChooser(send, null).fromAnywhere(context))
}

/** Outside an activity a new screen needs its own task. */
private fun Intent.fromAnywhere(context: Context): Intent =
    if (context is android.app.Activity) this else addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
