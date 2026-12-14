package cc.aaro.corduroy.tracker

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import cc.aaro.corduroy.core.AutoStartRules
import cc.aaro.corduroy.core.TrackerState
import cc.aaro.corduroy.core.distanceM
import cc.aaro.corduroy.data.Api
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.core.ConfigRules
import cc.aaro.corduroy.core.Json
import cc.aaro.corduroy.log.DebugLog
import com.google.android.gms.location.Geofence
import com.google.android.gms.location.GeofencingEvent
import com.google.android.gms.location.GeofencingRequest
import com.google.android.gms.location.LocationServices
import java.time.LocalDate
import java.util.concurrent.TimeUnit

/**
 * Auto start (contract 0.8.6): a joined phone keeps a geofence around every
 * resort (nearest first, Android allows 100), and entering one runs START by
 * itself, so nobody has to remember to press it. Nothing runs between
 * mountains: the geofences are Play services', not ours.
 *
 * Kept in step on app open, after new settings, at boot and app update, and
 * twice a day by [AutoTrackWorker] (which also fetches settings, so a resort
 * added on the server reaches phones that are never opened).
 */
object AutoTrack {
    private const val MAX_FENCES = 95
    /** The geofence around a held auto start's spot (0.9.1). */
    const val SPOT = "spot"

    /** Joined, turned on, and allowed to start from the background (location all the time). */
    fun enabled(c: Context): Boolean {
        val prefs = Prefs(c)
        return prefs.joined && prefs.autoTrack && Health.hasLocation(c) && Health.hasBackground(c)
    }

    /** Joined, turned on and precise location allowed: enough for an auto start with the app on screen (0.4.8). */
    fun enabledOnScreen(c: Context): Boolean {
        val prefs = Prefs(c)
        return prefs.joined && prefs.autoTrack && Health.hasLocation(c)
    }

    /** True while auto start is quiet today because the rider stopped by hand. */
    fun quietToday(c: Context): Boolean = Prefs(c).autoQuietDate == LocalDate.now().toString()

    /** The rider pressed STOP or Cancel: no auto start again until tomorrow. */
    fun stoppedByHand(c: Context) {
        val prefs = Prefs(c)
        prefs.autoQuietDate = LocalDate.now().toString()
        prefs.autoWaiting = false
    }

    /**
     * Auto start held by the hours rule (0.9.1): watch the phone's spot and
     * start when it moves auto_start_move_m off it within the hours. Kept in
     * [Prefs.autoSpot] so [sync] puts it back with the resort geofences.
     */
    @SuppressLint("MissingPermission")
    fun markSpot(c: Context, lat: Double, lon: Double) {
        val app = c.applicationContext
        val prefs = Prefs(app)
        if (!enabled(app)) return
        val cfg = prefs.config() ?: return
        prefs.autoSpot = "$lat,$lon"
        val req = GeofencingRequest.Builder().setInitialTrigger(0).addGeofence(spotFence(lat, lon, cfg.tunables.autoStartMoveM)).build()
        val client = LocationServices.getGeofencingClient(app)
        try {
            client.removeGeofences(listOf(SPOT)).addOnCompleteListener {
                client.addGeofences(req, pending(app))
                    .addOnSuccessListener { DebugLog.log("Auto start: waiting to move ${cfg.tunables.autoStartMoveM.toInt()} m from here") }
                    .addOnFailureListener { e -> DebugLog.log("Auto start: spot geofence refused: ${e.message}") }
            }
        } catch (e: SecurityException) {
            DebugLog.log("Auto start: no permission for the spot geofence")
        }
    }

    fun dropSpot(c: Context) {
        val prefs = Prefs(c)
        if (prefs.autoSpot.isEmpty()) return
        prefs.autoSpot = ""
        LocationServices.getGeofencingClient(c.applicationContext).removeGeofences(listOf(SPOT))
    }

    /** The lifts closed with the phone still near a resort (0.9.1): start when it heads out the next morning. */
    @SuppressLint("MissingPermission")
    fun markHereIfNear(c: Context, why: String = "lifts closed") {
        val app = c.applicationContext
        if (!enabled(app)) return
        val cfg = Prefs(app).config() ?: return
        LocationServices.getFusedLocationProviderClient(app).lastLocation.addOnSuccessListener { loc ->
            if (loc == null) return@addOnSuccessListener
            val r = AutoStartRules.near(cfg, loc.latitude, loc.longitude) ?: return@addOnSuccessListener
            DebugLog.log("Auto start: $why near ${r.name}; starting again once you head out")
            markSpot(app, loc.latitude, loc.longitude)
        }
    }

    private fun spotFence(lat: Double, lon: Double, radiusM: Double): Geofence =
        Geofence.Builder()
            .setRequestId(SPOT)
            .setCircularRegion(lat, lon, radiusM.toFloat())
            .setExpirationDuration(Geofence.NEVER_EXPIRE)
            .setTransitionTypes(Geofence.GEOFENCE_TRANSITION_EXIT)
            .setNotificationResponsiveness(60_000)
            .build()

    private fun pending(c: Context): PendingIntent {
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or
            (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
        return PendingIntent.getBroadcast(c, 41, Intent(c, GeofenceReceiver::class.java), flags)
    }

    /**
     * Register the geofences for the current settings, or remove them all when auto start can't or
     * shouldn't run. Only when the app was just opened ([fromOpen]) does being inside one already
     * count as entering it: after a stop by the boundary rule the phone is still inside the wider
     * geofence, and that must not start a new wait at once.
     */
    @SuppressLint("MissingPermission")
    fun sync(c: Context, fromOpen: Boolean = false) {
        val app = c.applicationContext
        val client = LocationServices.getGeofencingClient(app)
        val pi = pending(app)
        if (!enabled(app)) {
            client.removeGeofences(pi)
            Prefs(app).autoSpot = ""
            return
        }
        val cfg = Prefs(app).config() ?: return
        val spot = Prefs(app).autoSpot.split(',').mapNotNull { it.toDoubleOrNull() }.takeIf { it.size == 2 }
        val margin = cfg.tunables.autoStartMarginM
        val circles = cfg.resorts.mapNotNull { r ->
            val area = r.area ?: return@mapNotNull null
            val (lat, lon, radius) = area.enclosingCircle()
            Triple(r.id, doubleArrayOf(lat, lon), radius + r.bufferM + margin)
        }
        if (circles.isEmpty()) {
            client.removeGeofences(pi)
            return
        }
        LocationServices.getFusedLocationProviderClient(app).lastLocation
            .addOnCompleteListener { task ->
                val here = runCatching { task.result }.getOrNull()
                val picked = if (here == null || circles.size <= MAX_FENCES) circles.take(MAX_FENCES)
                else circles.sortedBy { distanceM(here.latitude, here.longitude, it.second[0], it.second[1]) }.take(MAX_FENCES)
                val fences = picked.map { (id, at, radius) ->
                    Geofence.Builder()
                        .setRequestId(id)
                        .setCircularRegion(at[0], at[1], radius.toFloat())
                        .setExpirationDuration(Geofence.NEVER_EXPIRE)
                        .setTransitionTypes(Geofence.GEOFENCE_TRANSITION_ENTER or Geofence.GEOFENCE_TRANSITION_EXIT)
                        .setNotificationResponsiveness(60_000)
                        .build()
                }
                // A held auto start's spot (0.9.1) goes back too: EXIT only, so no initial trigger.
                val all = fences + listOfNotNull(spot?.let { spotFence(it[0], it[1], cfg.tunables.autoStartMoveM) })
                val req = GeofencingRequest.Builder()
                    .setInitialTrigger(if (fromOpen) GeofencingRequest.INITIAL_TRIGGER_ENTER else 0)
                    .addGeofences(all)
                    .build()
                try {
                    client.removeGeofences(pi).addOnCompleteListener {
                        client.addGeofences(req, pi)
                            .addOnSuccessListener { DebugLog.log("Auto start: watching ${fences.size} resorts") }
                            .addOnFailureListener { e -> DebugLog.log("Auto start: geofences refused: ${e.message}") }
                    }
                } catch (e: SecurityException) {
                    DebugLog.log("Auto start: no permission for geofences")
                }
            }
    }

    /** Twice a day: new settings (a resort added since) and the geofences again. */
    fun schedule(c: Context) {
        val req = PeriodicWorkRequestBuilder<AutoTrackWorker>(12, TimeUnit.HOURS).build()
        WorkManager.getInstance(c).enqueueUniquePeriodicWork("auto-track", ExistingPeriodicWorkPolicy.KEEP, req)
    }
}

/** A resort geofence was entered or left. */
class GeofenceReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        DebugLog.init(context)
        val ev = GeofencingEvent.fromIntent(intent) ?: return
        if (ev.hasError()) {
            DebugLog.log("Auto start: geofence error ${ev.errorCode}")
            return
        }
        val prefs = Prefs(context)
        val s = prefs.session()
        val fenceIds = ev.triggeringGeofences?.map { it.requestId }.orEmpty()
        val ids = fenceIds.joinToString().ifEmpty { "?" }
        val loc = ev.triggeringLocation
        val cfg = prefs.config()
        /** Auto start now, or hold it to the hours (0.9.1): mark this spot and start once the phone moves off it. */
        fun startOrHold(why: String) {
            val r = if (loc != null && cfg != null) AutoStartRules.near(cfg, loc.latitude, loc.longitude) else null
            if (r != null && !AutoStartRules.inHours(r, System.currentTimeMillis(), cfg!!.tunables)) {
                DebugLog.log("Auto start: $why, outside the hours at ${r.name}; starting once you head out")
                AutoTrack.markSpot(context, loc!!.latitude, loc.longitude)
                return
            }
            AutoTrack.dropSpot(context)
            DebugLog.log("Auto start: $why")
            TrackerService.sendFromBackground(context, TrackerService.ACTION_AUTO_START)
        }
        if (AutoTrack.SPOT in fenceIds && ev.geofenceTransition == Geofence.GEOFENCE_TRANSITION_EXIT) {
            when {
                !AutoTrack.enabled(context) || s.state.running -> AutoTrack.dropSpot(context)
                loc == null || cfg == null -> DebugLog.log("Auto start: moved off the spot, position unknown")
                AutoStartRules.near(cfg, loc.latitude, loc.longitude) == null -> {
                    // Away from every resort: its geofence's entry starts it next time.
                    DebugLog.log("Auto start: moved away from the mountain")
                    AutoTrack.dropSpot(context)
                }
                else -> startOrHold("moved off the spot")
            }
            if (fenceIds.size == 1) return
        }
        when (ev.geofenceTransition) {
            Geofence.GEOFENCE_TRANSITION_ENTER -> {
                if (!AutoTrack.enabled(context) || s.state.running) return
                if (AutoTrack.quietToday(context)) {
                    DebugLog.log("Auto start: near $ids, but stopped by hand today")
                    return
                }
                startOrHold("near $ids")
            }
            Geofence.GEOFENCE_TRANSITION_EXIT -> {
                // Waiting only because a geofence started it, and now away again: let it go.
                if (s.state != TrackerState.WAITING || !prefs.autoWaiting) return
                DebugLog.log("Auto start: left $ids while waiting; ending the wait")
                TrackerService.sendFromBackground(context, TrackerService.ACTION_AUTO_END)
            }
        }
    }
}

class AutoTrackWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val c = applicationContext
        DebugLog.init(c)
        val prefs = Prefs(c)
        val token = prefs.token ?: return Result.success()
        runCatching {
            val r = Api(prefs.server, token).trackerConfig(15_000)
            if (r.ok && ConfigRules.mayPersist(prefs.session().state.running, Json.parseConfig(r.body))) prefs.configJson = r.body
        }.onFailure { DebugLog.log("Auto start: settings fetch failed: ${Api.problem(it)}") }
        AutoTrack.sync(c)
        return Result.success()
    }
}
