package cc.aaro.corduroy.tracker

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlarmManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.location.Location
import android.location.LocationManager
import android.net.ConnectivityManager
import android.net.Network
import android.os.BatteryManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.widget.Toast
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.core.location.LocationManagerCompat
import cc.aaro.corduroy.core.Battery
import cc.aaro.corduroy.core.BookmarkRules
import cc.aaro.corduroy.core.ConfigRules
import cc.aaro.corduroy.core.BatterySource
import cc.aaro.corduroy.core.Fix
import cc.aaro.corduroy.core.Json
import cc.aaro.corduroy.core.LivePing
import cc.aaro.corduroy.core.Session
import cc.aaro.corduroy.core.StartResult
import cc.aaro.corduroy.core.StateEvent
import cc.aaro.corduroy.core.StopReason
import cc.aaro.corduroy.core.SystemClock
import cc.aaro.corduroy.core.TrackerConfig
import cc.aaro.corduroy.core.TrackerFault
import cc.aaro.corduroy.core.TrackerMachine
import cc.aaro.corduroy.core.TrackerPorts
import cc.aaro.corduroy.core.TrackerState
import cc.aaro.corduroy.core.UploadRules
import cc.aaro.corduroy.data.Api
import cc.aaro.corduroy.data.EventRow
import cc.aaro.corduroy.data.PointRow
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.data.TrackDb
import cc.aaro.corduroy.log.DebugLog
import cc.aaro.corduroy.media.MediaWatcher
import cc.aaro.corduroy.upload.Uploads
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import java.util.UUID
import kotlin.math.max

/**
 * The foreground service (type location) that runs the tracker all day.
 *
 * It starts from the Start tap, while the app is on screen, and stays in the
 * foreground through Waiting and Paused, so arriving or going back to Riding
 * never needs a background service start (which Android 12+ restricts).
 * START_STICKY plus the saved session bring it back after the system kills
 * the process; the boot receiver, the wake-up alarm (at least every
 * watchdog_s) and the watchdog job bring it back after a reboot or a long
 * sleep, or tell the rider it can't.
 */
class TrackerService : Service(), TrackerPorts, BatterySource {

    companion object {
        const val ACTION_START = "cc.aaro.corduroy.action.START"

        /** Start anyway (contract 0.8.1): no battery stop for the rest of the rider's day, then START. */
        const val ACTION_START_ANYWAY = "cc.aaro.corduroy.action.START_ANYWAY"

        /** STOP, Stop for today, or Cancel while waiting (or while START is still finding the rider). */
        const val ACTION_STOP = "cc.aaro.corduroy.action.STOP"

        /** Auto start (contract 0.8.6): a resort geofence was entered. START, but silent when refused. */
        const val ACTION_AUTO_START = "cc.aaro.corduroy.action.AUTO_START"

        /** Auto start: the geofence that started a wait was left before reaching the resort. Ends the wait. */
        const val ACTION_AUTO_END = "cc.aaro.corduroy.action.AUTO_END"

        /** On ACTION_AUTO_START (0.4.8): sent with the app on screen, so it may start without "Allow all the time". */
        const val EXTRA_FROM_OPEN = "from_open"
        const val ACTION_TICK = "cc.aaro.corduroy.action.TICK"
        const val ACTION_RESUME = "cc.aaro.corduroy.action.RESUME"
        const val ACTION_DEBUG_MOTION = "cc.aaro.corduroy.debug.MOTION"

        @Volatile
        var instance: TrackerService? = null
            private set

        /** From a foreground screen (a tap): always allowed. */
        fun send(context: Context, action: String) {
            val i = Intent(context, TrackerService::class.java).setAction(action)
            ContextCompat.startForegroundService(context, i)
        }

        /** Settings fetched elsewhere (the app opened): a running tracker takes them too. Any thread. */
        fun takeConfig(cfg: TrackerConfig) {
            Handler(Looper.getMainLooper()).post {
                val svc = instance ?: return@post
                if (svc.ready) svc.machine.updateConfig(cfg)
            }
        }

        /**
         * From the background (boot, alarm, watchdog). Checks first that
         * Android will let a location service start from the background; if
         * not, or if Android still refuses, the rider gets a notification and
         * the map gets a `fault` instead of a silent stop (or a crash).
         */
        fun sendFromBackground(context: Context, action: String) {
            PhoneChecks.backgroundBlocker(context)?.let {
                DebugLog.log("Can't restart tracking from the background: ${it.wire}")
                FaultReporter.report(context, it)
                return
            }
            try {
                ContextCompat.startForegroundService(context, Intent(context, TrackerService::class.java).setAction(action))
            } catch (e: Exception) {
                DebugLog.log("Could not restart tracking from the background: ${e.javaClass.simpleName} ${e.message}")
                FaultReporter.report(context, TrackerFault.RESTART_BLOCKED)
            }
        }
    }

    private val main = Handler(Looper.getMainLooper())
    private val io = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    /** One live ping at a time, in order (see [sendPing]). */
    private val pingLane = Dispatchers.IO.limitedParallelism(1)
    private lateinit var prefs: Prefs
    private lateinit var machine: TrackerMachine
    private lateinit var location: LocationEngine
    private lateinit var motion: MotionDetector
    private lateinit var baro: Barometer
    private lateinit var jumps: JumpSensor
    private lateinit var motionRec: MotionRecorder
    private lateinit var media: MediaWatcher
    private lateinit var ridingLock: PowerManager.WakeLock
    private lateinit var netLock: PowerManager.WakeLock
    /** Held a moment after a barometer reading, so the tracker sees it before the phone sleeps again. */
    private lateinit var baroLock: PowerManager.WakeLock
    private var ready = false
    private var starting = false

    /** Bumped by every START and every cancel, so a late answer from an old START does nothing. */
    private var startGen = 0
    private var battery: Battery? = null
    private var lastFixAt = 0L
    private var noFixLogged = false
    private var recordedSinceKick = 0
    private var lastFlushAt = System.currentTimeMillis()
    private var shownTitle = ""
    private var shownText = ""
    private var shownButton = false
    private var lastHeartbeat = 0L
    private var lastFaultCheck = 0L
    private var locationWasOn: Boolean? = null
    private var shownState: TrackerState? = null
    private var configTryAt = 0L

    // ------------------------------------------------------------------ lifecycle

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        DebugLog.init(this)
        prefs = Prefs(this)
        machine = TrackerMachine(SystemClock, this, this)
        location = LocationEngine(this, ::onLocation)
        motion = MotionDetector(this) { main.post { machine.onMotion() } }
        baro = Barometer(this) { at, hPa ->
            if (!ridingLock.isHeld) baroLock.acquire(2_000)
            main.post { if (ready) machine.onPressure(hPa, at) }
        }
        jumps = JumpSensor(
            this,
            params = { cc.aaro.corduroy.core.JumpParams.from(machine.config?.tunables ?: cc.aaro.corduroy.core.Tunables()) },
            onJump = { takeoff, airtime -> main.post { onJump(takeoff, airtime) } },
        )
        motionRec = MotionRecorder(this)
        media = MediaWatcher(this)
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        ridingLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "corduroy:riding").apply { setReferenceCounted(false) }
        netLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "corduroy:net")
        baroLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "corduroy:baro").apply { setReferenceCounted(false) }

        battery = readBattery(registerReceiver(batteryReceiver, IntentFilter(Intent.ACTION_BATTERY_CHANGED)))
        locationWasOn = Health.locationOn(this)
        registerReceiver(providersReceiver, IntentFilter(LocationManager.PROVIDERS_CHANGED_ACTION))
        if (cc.aaro.corduroy.BuildConfig.DEBUG) {
            ContextCompat.registerReceiver(this, debugReceiver, IntentFilter(ACTION_DEBUG_MOTION), ContextCompat.RECEIVER_EXPORTED)
        }
        runCatching {
            (getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager).registerDefaultNetworkCallback(netCallback)
        }
        DebugLog.log(
            "Service created. Motion: ${motion.kind}. Barometer: ${if (baro.present) "yes" else "no"}. " +
                "Sensors: ${motionRec.kind}. " +
                "Battery ${battery?.percent}%${if (battery?.charging == true) " charging" else ""}. " +
                "Background exemption: ${if (Health.batteryExempt(this)) "yes" else "NO"}" +
                if (PhoneChecks.backgroundRestricted(this)) ". Background RESTRICTED" else "",
        )
        main.post(ticker)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        DebugLog.log("Service command: ${action?.substringAfterLast('.') ?: "restart by Android"}")
        val blocker = PhoneChecks.runBlocker(this)
        if (blocker != null) {
            // Stop always works, even when the tracker can't run (precise location taken away).
            if (action == ACTION_STOP) stopBlocked(blocker) else exitBlocked(blocker)
            return START_NOT_STICKY
        }
        if (!goForeground()) {
            exitBlocked(TrackerFault.RESTART_BLOCKED)
            return START_NOT_STICKY
        }
        when (action) {
            ACTION_START -> handleStart(anyway = false)
            ACTION_START_ANYWAY -> handleStart(anyway = true)
            ACTION_AUTO_START -> handleStart(anyway = false, auto = true, fromOpen = intent?.getBooleanExtra(EXTRA_FROM_OPEN, false) == true)
            ACTION_AUTO_END -> {
                ensureMachine()
                prefs.autoWaiting = false
                when {
                    starting -> cancelStart()
                    machine.session.state == TrackerState.WAITING -> machine.stopByUser(byRider = false)
                    !machine.session.state.running -> finishNow()
                }
            }
            ACTION_STOP -> {
                ensureMachine()
                when {
                    starting -> cancelStart()
                    machine.session.state.running -> machine.stopByUser()
                    else -> {
                        Away.end(this, lastPing = true, why = "stopped by the rider")
                        finishNow()
                    }
                }
            }
            ACTION_TICK -> {
                ensureMachine()
                machine.tick()
                if (!machine.session.state.running) finishNow()
            }
            else -> {
                ensureMachine()
                if (!machine.session.state.running) finishNow() else afterActive()
            }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        DebugLog.log("Service destroyed (state ${if (ready) machine.session.state else "not loaded"})")
        main.removeCallbacksAndMessages(null)
        location.stop()
        motion.disarm()
        baro.stop()
        jumps.stop()
        motionRec.stop()
        media.stop()
        if (ridingLock.isHeld) ridingLock.release()
        runCatching { unregisterReceiver(batteryReceiver) }
        runCatching { unregisterReceiver(providersReceiver) }
        runCatching { unregisterReceiver(debugReceiver) }
        runCatching { (getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager).unregisterNetworkCallback(netCallback) }
        instance = null
        StatusHub.serviceRunning.value = false
        super.onDestroy()
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        DebugLog.log("Android asked the service to stop (timeout, type $fgsType)")
        if (fgsType == ServiceInfo.FOREGROUND_SERVICE_TYPE_SHORT_SERVICE) stopSelf()
    }

    /**
     * Android crashes an app whose service was started with
     * startForegroundService but never calls startForeground. When tracking
     * can't run (no location permission), satisfy that with a short service
     * on Android 14+ (it needs no location permission), report the fault and
     * stop at once.
     */
    private fun exitBlocked(fault: TrackerFault) {
        foregroundWithoutLocation(faultText(fault))
        DebugLog.log("Tracker can't run: ${fault.wire}")
        StatusHub.message.value = faultText(fault).second
        FaultReporter.report(this, fault)
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        StatusHub.serviceRunning.value = false
        stopSelf()
    }

    /** Satisfies startForegroundService without location access: a short service on Android 14+ needs none. */
    private fun foregroundWithoutLocation(note: Pair<String, String>) {
        runCatching {
            val type = when {
                Build.VERSION.SDK_INT >= 34 -> ServiceInfo.FOREGROUND_SERVICE_TYPE_SHORT_SERVICE
                Build.VERSION.SDK_INT >= 29 -> ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
                else -> 0
            }
            ServiceCompat.startForeground(this, Notifications.ID_TRACKING, Notifications.tracking(this, note.first, note.second), type)
        }.onFailure { DebugLog.log("Could not satisfy the foreground start: ${it.javaClass.simpleName}") }
    }

    /**
     * Stop while the tracker can't run (precise location taken away, so the
     * map shows the day stopped with location off): the rider can still end
     * it. The saved session is picked up without looking for the rider and
     * stopped as asked, so its stopped ping and event go out as usual and the
     * map's card goes away. No fault report: the day ended by choice.
     */
    private fun stopBlocked(fault: TrackerFault) {
        foregroundWithoutLocation("Hesh" to "Stopping")
        DebugLog.log("Stop while the tracker can't run (${fault.wire})")
        if (starting) {
            startGen++
            starting = false
            StatusHub.starting.value = false
        }
        if (!ready) {
            ready = true
            machine.restore(prefs.config(), prefs.session(), prefs.sessionResort(), look = false)
        }
        Notifications.clearProblem(this)
        if (machine.session.state.running) {
            machine.stopByUser() // saves and shows it; its finished() ends the service
        } else {
            Away.end(this, lastPing = true, why = "stopped by the rider")
            publish()
            finishNow()
        }
    }

    private fun goForeground(): Boolean = try {
        val (title, text) = notificationText()
        ServiceCompat.startForeground(
            this,
            Notifications.ID_TRACKING,
            Notifications.tracking(this, title, text, bookmarkButton()),
            if (Build.VERSION.SDK_INT >= 29) ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION else 0,
        )
        StatusHub.serviceRunning.value = true
        true
    } catch (e: Exception) {
        DebugLog.log("Could not go foreground: ${e.javaClass.simpleName} ${e.message}")
        false
    }

    /** The wake-up alarm fired while the service is alive. */
    fun tickNow() {
        if (!ready) return
        heartbeat(force = true)
        machine.tick()
    }

    private fun ensureMachine() {
        if (ready) return
        ready = true
        prefs.reportedFault = null
        machine.restore(prefs.config(), prefs.session(), prefs.sessionResort())
        afterActive()
        publish()
    }

    /** Things that run whenever the tracker is (still) running in this process: recording or waiting. */
    private fun afterActive() {
        if (!machine.session.state.running) return
        refreshFault()
        WatchdogWorker.schedule(this)
        // Clear any batch an older version queued for wifi only: track now goes on any network.
        Uploads.kickPoints(this, replace = true)
        // Photos count from when recording began at a resort; none while waiting on the road.
        if (machine.session.state.active) media.start(machine.session.startedAt) else media.stop()
        heartbeat(force = true)
    }

    /** The state changed (posted, so it runs after the machine call that changed it). */
    private fun transitioned(from: TrackerState) {
        if (!ready) return
        val now = machine.session.state
        when {
            // Reached a resort while waiting: photos, uploads and checks as for any START.
            from == TrackerState.WAITING && now.active -> afterActive()
            // A drive-by, or left the resort with auto start on: back to waiting. The points so far go up now.
            (from.active || from == TrackerState.STOPPED) && now == TrackerState.WAITING -> {
                media.stop()
                Uploads.kickPoints(this)
                Uploads.kickEvents(this)
            }
        }
    }

    private fun heartbeat(force: Boolean = false) {
        val now = System.currentTimeMillis()
        if (force || now - lastHeartbeat >= 30_000) {
            lastHeartbeat = now
            prefs.lastAliveAt = now
        }
    }

    private fun refreshFault() {
        if (!ready || !machine.session.state.running) return
        val f = PhoneChecks.runningFault(this)
        if (f != machine.session.fault) {
            machine.setFault(f)
            if (f != null) faultText(f).let { (t, x) -> Notifications.problem(this, t, x) } else Notifications.clearProblem(this)
            if (f != null) DeviceLogSender.sendSoon(this, fault = true)
        }
    }

    // ------------------------------------------------------------------ START / STOP

    /**
     * START (or Start anyway). Refused only for the battery or when every
     * resort's day is over; anywhere else it records at the resort the rider
     * is at, or waits for one (contract 0.8.0).
     */
    private fun handleStart(anyway: Boolean, auto: Boolean = false, fromOpen: Boolean = false) {
        ensureMachine()
        if (!auto && !machine.session.state.running) prefs.autoWaiting = false
        if (anyway) machine.allowLowBattery()
        if (machine.session.state.running || starting) return
        // From the open app, "Allow all the time" is not needed to start (0.4.8): Android allows it on screen.
        if (auto && !(AutoTrack.enabled(this) || (fromOpen && AutoTrack.enabledOnScreen(this)))) {
            DebugLog.log("Auto start ignored: turned off, not joined or no location all the time")
            finishNow()
            return
        }
        starting = true
        val gen = ++startGen
        main.removeCallbacks(ticker)
        main.post(ticker)
        StatusHub.startingSince.value = System.currentTimeMillis()
        StatusHub.starting.value = true
        StatusHub.refusal.value = null
        StatusHub.message.value = null
        refreshNotification()
        io.launch {
            val fresh = fetchConfig(timeoutMs = 6000)
            val cfg = fresh ?: prefs.config()
            main.post {
                if (gen != startGen || !starting) return@post
                machine.startRefusal(cfg)?.let {
                    DebugLog.log("${if (auto) "Auto start" else "START"} refused: ${it.why}")
                    if (auto) quietRefusal() else refused(it)
                    return@post
                }
                if (!Health.locationOn(this@TrackerService)) {
                    // No position to be had: wait. The map shows location is off; checks look again once it's on.
                    DebugLog.log("START with location off: waiting for it")
                    startResult(machine.start(cfg, null, auto), auto)
                    return@post
                }
                DebugLog.log("${if (auto) "Auto start" else "START"}: finding the phone's position")
                val budget = (cfg?.tunables?.startFixTimeoutS ?: 20) * 1000L
                locateAndStart(cfg, fresh = false, deadline = System.currentTimeMillis() + budget, gen = gen, auto = auto)
            }
        }
    }

    /**
     * A recent cached position makes START instant. If that one says
     * "outside", look again with a fresh fix before waiting: the rider may
     * have just arrived. Both looks together stay within start_fix_timeout_s.
     */
    private fun locateAndStart(cfg: TrackerConfig?, fresh: Boolean, deadline: Long, gen: Int, auto: Boolean = false) {
        val left = max(3000L, deadline - System.currentTimeMillis())
        location.current(left, if (fresh) 0 else 20_000) { loc ->
            main.post {
                if (gen != startGen || !starting) return@post
                val fix = loc?.let(::toFix)
                if (fix != null) DebugLog.log("START ${if (fresh) "fresh" else "recent"} fix: acc ${fix.acc?.toInt()} m")
                val outside = fix != null && cfg != null && machine.pickResort(cfg, fix) == null
                if (!fresh && outside && deadline - System.currentTimeMillis() > 3000) {
                    locateAndStart(cfg, fresh = true, deadline = deadline, gen = gen, auto = auto)
                    return@post
                }
                startResult(machine.start(cfg, fix, auto), auto)
            }
        }
    }

    private fun startResult(r: StartResult, auto: Boolean = false) {
        if (auto) prefs.autoWaiting = r == StartResult.Waiting
        when (r) {
            is StartResult.Refused -> if (auto) quietRefusal() else refused(r)
            StartResult.Started, StartResult.Waiting -> {
                starting = false
                StatusHub.starting.value = false
                StatusHub.refusal.value = null
                Notifications.clearProblem(this)
                NotificationManagerCompat.from(this).cancel(Notifications.ID_STOPPED)
                afterActive()
                publish()
            }
        }
    }

    /**
     * START didn't go ahead. A battery or day-over refusal is a state the map
     * shows (with Start anyway for the battery); anything else is a short note.
     */
    private fun refused(r: StartResult.Refused) {
        starting = false
        StatusHub.starting.value = false
        StatusHub.message.value = r.why
        if (r.reason != null) {
            StatusHub.refusal.value = StatusHub.Refusal(r.reason, System.currentTimeMillis())
        } else {
            Toast.makeText(this, r.why, Toast.LENGTH_LONG).show()
        }
        if (!machine.session.state.running) finishNow()
    }

    /** An auto start that can't go ahead (battery, day over): nothing shown, the rider can still press START. */
    private fun quietRefusal() {
        starting = false
        StatusHub.starting.value = false
        if (!machine.session.state.running) finishNow()
    }

    /** STOP or Cancel while START is still finding the rider: nothing started, nothing to send. */
    private fun cancelStart() {
        DebugLog.log("START cancelled")
        startGen++
        starting = false
        StatusHub.starting.value = false
        finishNow()
    }

    private fun finishNow() {
        // A START that arrived after the stop was queued wins.
        if (starting || (ready && machine.session.state.running)) return
        DebugLog.log("Service stopping")
        main.removeCallbacks(ticker)
        location.stop()
        motion.disarm()
        baro.stop()
        jumps.stop()
        motionRec.stop()
        media.stop()
        if (ridingLock.isHeld) ridingLock.release()
        Alarms.set(this, null)
        // Around town (0.9.24): the group keeps seeing where they are.
        Around.ensure(this, "tracker off")
        Uploads.kickPoints(this)
        Uploads.kickEvents(this)
        Uploads.kickMedia(this)
        // An app update that waited for the stop goes in after the last uploads.
        cc.aaro.corduroy.update.Updater.afterStop(this)
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        StatusHub.serviceRunning.value = false
        stopSelf()
    }

    // ------------------------------------------------------------------ inputs

    private val ticker = object : Runnable {
        override fun run() {
            if (ready && machine.session.state.running) {
                machine.tick()
                watchGps()
                heartbeat()
                flushIfDue()
                updateMotion()
                updateBaro()
                val now = System.currentTimeMillis()
                if (now - lastFaultCheck >= 60_000) {
                    lastFaultCheck = now
                    refreshFault()
                }
            }
            main.postDelayed(this, 2000)
        }
    }

    /**
     * While waiting, a check is the moment to pick up new settings (a resort
     * added, or none saved yet): at most one try a minute, and only when the
     * saved copy is missing or 10 minutes old, as when the network comes back.
     * The tracker calls it as each check begins, on the wake-up alarm too.
     */
    override fun waitingCheck() {
        val now = System.currentTimeMillis()
        if (now - configTryAt < 60_000) return
        if (machine.config != null && now - prefs.configAt < 10 * 60 * 1000L) return
        configTryAt = now
        // A check can end within seconds and let the phone sleep: keep it awake for the fetch.
        netLock.acquire(20_000)
        io.launch {
            try {
                val cfg = fetchConfig(timeoutMs = 15_000) ?: return@launch
                main.post { if (ready) machine.updateConfig(cfg) }
            } finally {
                if (netLock.isHeld) runCatching { netLock.release() }
            }
        }
    }

    private fun watchGps() {
        if (location.intervalMs == 0L || machine.session.state != TrackerState.RIDING) return
        val gap = System.currentTimeMillis() - lastFixAt
        if (lastFixAt > 0 && gap > 60_000 && !noFixLogged) {
            noFixLogged = true
            DebugLog.log("No GPS fix for ${gap / 1000} s")
        }
    }

    private var lastSpeed = 0.0
    private var lastSpeedAt = 0L

    private fun onLocation(loc: Location) {
        if (!ready) return
        lastFixAt = System.currentTimeMillis()
        if (loc.hasSpeed()) {
            lastSpeed = loc.speed.toDouble()
            lastSpeedAt = lastFixAt
        }
        if (noFixLogged) {
            noFixLogged = false
            DebugLog.log("GPS fixes back")
        }
        if (location.intervalMs in 1..5000) ridingLock.acquire(10 * 60 * 1000L)
        machine.onFix(toFix(loc))
    }

    private fun toFix(loc: Location) = Fix(
        t = loc.time,
        lat = loc.latitude,
        lon = loc.longitude,
        alt = if (loc.hasAltitude()) loc.altitude else null,
        spd = if (loc.hasSpeed()) loc.speed.toDouble() else null,
        acc = if (loc.hasAccuracy()) loc.accuracy.toDouble() else null,
        p = baro.reading(),
        spdAcc = if (Build.VERSION.SDK_INT >= 26 && loc.hasSpeedAccuracy()) loc.speedAccuracyMetersPerSecond.toDouble() else null,
    )

    private fun onJump(takeoff: Long, airtimeMs: Long) {
        if (!ready || machine.session.state != TrackerState.RIDING) return
        val tun = machine.config?.tunables ?: return
        // Jumps count only while moving (jump_min_speed_mps, slow enough for board hops);
        // shorter airs only below move_speed_mps. A phone dropped in the lift line is not a jump.
        val speed = if (System.currentTimeMillis() - lastSpeedAt > 15_000) null else lastSpeed
        if (!cc.aaro.corduroy.core.jumpCounts(airtimeMs, speed, tun)) return
        DebugLog.log("Jump: ${airtimeMs} ms in the air")
        val id = UUID.randomUUID().toString()
        val json = org.json.JSONObject().put("id", id).put("t", takeoff).put("type", "jump").put("airtime_ms", airtimeMs)
        machine.session.resortId?.let { json.put("resort_id", it) }
        val dao = TrackDb.get(this).dao()
        io.launch {
            runCatching { dao.insertEvent(EventRow(id, takeoff, json.toString())) }
            Uploads.kickEvents(this@TrackerService)
        }
    }

    private val batteryReceiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context, i: Intent) {
            val b = readBattery(i) ?: return
            val changed = b != battery
            battery = b
            StatusHub.battery.value = b.percent
            if (changed && ready) machine.onBattery(b)
        }
    }

    private fun readBattery(i: Intent?): Battery? {
        i ?: return null
        val level = i.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
        val scale = i.getIntExtra(BatteryManager.EXTRA_SCALE, 100)
        if (level < 0 || scale <= 0) return null
        val plugged = i.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) != 0
        return Battery(level * 100 / scale, plugged)
    }

    /** The broadcast's reading; before the first one, ask BatteryManager directly. */
    override fun read(): Battery? = battery ?: PhoneChecks.batteryPercent(this)?.let { Battery(it, false) }

    private val providersReceiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context, i: Intent) {
            val on = Health.locationOn(c)
            if (on == locationWasOn) return // one change sends a broadcast per provider
            locationWasOn = on
            DebugLog.log("Location setting changed: ${if (on) "on" else "OFF"}")
            refreshFault()
        }
    }

    private val debugReceiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context, i: Intent) {
            DebugLog.log("Debug: pretend motion")
            if (ready) machine.onMotion()
        }
    }

    private val netCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            main.post {
                DebugLog.log("Network: online")
                if (System.currentTimeMillis() - prefs.configAt > 10 * 60 * 1000L) {
                    io.launch {
                        val cfg = fetchConfig(timeoutMs = 15_000) ?: return@launch
                        main.post { if (ready) machine.updateConfig(cfg) }
                    }
                }
            }
        }

        override fun onLost(network: Network) {
            DebugLog.log("Network: lost")
        }
    }

    private fun fetchConfig(timeoutMs: Int): TrackerConfig? {
        val token = prefs.token ?: return null
        return try {
            val r = Api(prefs.server, token).trackerConfig(timeoutMs)
            if (r.ok) {
                val cfg = Json.parseConfig(r.body)
                if (ConfigRules.mayPersist(prefs.session().state.running, cfg)) {
                    prefs.configJson = r.body
                    AutoTrack.sync(this)
                } else {
                    DebugLog.log("New settings have no usable trip or area; keeping today's on disk too")
                }
                val skew = cfg.serverTime - System.currentTimeMillis()
                if (cfg.serverTime > 0 && kotlin.math.abs(skew) > 120_000) {
                    DebugLog.log("Phone clock is off by ${skew / 1000} s from the server")
                }
                DebugLog.log("Got settings from the server (${cfg.resorts.size} resort maps)")
                cfg
            } else {
                DebugLog.log("Settings fetch failed: HTTP ${r.code} ${r.errorCode() ?: ""}")
                if (r.code == 401) prefs.needsJoin = true
                null
            }
        } catch (e: Exception) {
            DebugLog.log("Settings fetch failed: ${Api.problem(e)}")
            null
        }
    }

    // ------------------------------------------------------------------ TrackerPorts

    @SuppressLint("MissingPermission")
    override fun gps(on: Boolean, intervalMs: Long) {
        if (!on) {
            location.stop()
            updateBaro()
            jumps.stop()
            motionRec.stop()
            if (ridingLock.isHeld) ridingLock.release()
            return
        }
        try {
            location.start(intervalMs)
            updateBaro()
            lastFixAt = System.currentTimeMillis()
            // At full rate the CPU is busy anyway; hold it awake so timers and pings run.
            // In battery saver mode let it sleep between fixes.
            if (intervalMs <= 5000) ridingLock.acquire(10 * 60 * 1000L) else if (ridingLock.isHeld) ridingLock.release()
            if (machine.session.state == TrackerState.RIDING) jumps.start() else jumps.stop()
            updateMotion()
        } catch (e: SecurityException) {
            DebugLog.log("GPS refused: no permission")
            FaultReporter.report(this, PhoneChecks.runBlocker(this) ?: TrackerFault.NO_PERMISSION)
        }
    }

    /**
     * Raw motion (contract 0.9.16): recorded while Riding with GPS on, not in
     * battery saver, and only when the server's settings ask for it. Cheap to
     * call often: it does nothing while nothing changed.
     */
    private fun updateMotion() {
        if (!ready) return
        val s = machine.session
        val want = machine.config?.tunables?.motion
            ?.takeIf { location.intervalMs != 0L && s.state == TrackerState.RIDING && !s.lowPower && it.recordsAnything }
        try {
            if (want != null) motionRec.start(want, s.resortId) else motionRec.stop()
        } catch (e: Exception) {
            DebugLog.log("Motion: ${e.javaClass.simpleName}; not recording")
        }
    }

    /**
     * The barometer runs whenever GPS is on, and all through Riding and Paused (contract 0.9.15),
     * so a paused ping from inside a lodge still carries a fresh height without a fix.
     */
    private fun updateBaro() {
        val st = if (ready) machine.session.state else null
        when {
            location.intervalMs != 0L || st == TrackerState.RIDING -> baro.start()
            // Paused between checks (0.9.19): a climb or drop starts a check, so the phone may wake for it.
            st == TrackerState.PAUSED -> baro.start(wakeEveryS = (machine.config?.tunables?.pausedCheckMinS ?: 30L).toInt().coerceIn(5, 300))
            else -> baro.stop()
        }
    }

    override fun motion(armed: Boolean) {
        if (armed) motion.arm() else motion.disarm()
    }

    override fun record(fix: Fix) {
        val dao = TrackDb.get(this).dao()
        io.launch { runCatching { dao.insertPoint(PointRow.of(fix)) }.onFailure { DebugLog.log("DB write failed: $it") } }
        recordedSinceKick++
        flushIfDue()
    }

    /** Track goes up as it is recorded: every batch_max_points or 5 minutes, whichever comes first. */
    private fun flushIfDue() {
        val now = System.currentTimeMillis()
        val max = machine.config?.tunables?.batchMaxPoints ?: 3600
        if (!UploadRules.flushDue(recordedSinceKick, now - lastFlushAt, max)) return
        recordedSinceKick = 0
        lastFlushAt = now
        Uploads.kickPoints(this)
    }

    override fun live(ping: LivePing) = sendPing(ping, null)

    override fun liveThen(ping: LivePing, then: () -> Unit) = sendPing(ping, then)

    /**
     * Live pings go out one at a time, in the order the tracker made them
     * (contract 0.8.5: a rough-fix START's `waiting` ping before anything
     * after it). [then] runs on the main thread, where the tracker runs, once
     * the server answered or the ping couldn't be sent; a failed ping is
     * dropped, never sent again later.
     */
    private fun sendPing(ping: LivePing, then: (() -> Unit)?) {
        val token = prefs.token
        if (token == null) {
            then?.let(::afterPing)
            return
        }
        val recentS = (if (ready) machine.config?.tunables else null)?.heightRecentS ?: cc.aaro.corduroy.core.Tunables().heightRecentS
        val body = Json.live(Away.decorate(this, ping).withPressure(baro.latest(), recentS, System.currentTimeMillis()))
        // Two 15 s timeouts, plus any ping still ahead of it in the lane.
        netLock.acquire(45_000)
        io.launch(pingLane) {
            try {
                val r = Api(prefs.server, token).live(body)
                if (r.ok) {
                    prefs.lastLiveOkAt = System.currentTimeMillis()
                    if (ping.state != TrackerState.RIDING || ping.fault != null) {
                        DebugLog.log("Live update sent (${ping.state.wire}${ping.fault?.let { ", ${it.wire}" } ?: ""})")
                    }
                } else {
                    DebugLog.log("Live update refused: HTTP ${r.code} ${r.errorCode() ?: ""}")
                    if (r.code == 401) prefs.needsJoin = true
                }
            } catch (e: Exception) {
                DebugLog.log("Live update failed: ${Api.problem(e)}")
            } finally {
                if (netLock.isHeld) runCatching { netLock.release() }
                then?.let(::afterPing)
            }
        }
    }

    /** Back on the tracker's thread, and only into the tracker of this service while it runs. */
    private fun afterPing(then: () -> Unit) {
        main.post { if (instance === this && ready) then() }
    }

    override fun event(e: StateEvent) {
        val dao = TrackDb.get(this).dao()
        val row = EventRow(e.id, e.t, Json.event(e).toString())
        io.launch {
            runCatching { dao.insertEvent(row) }.onFailure { DebugLog.log("DB event write failed: $it") }
            Uploads.kickEvents(this@TrackerService)
        }
    }

    override fun waitAfterLeaving(): Boolean {
        val again = AutoTrack.enabled(this) && !AutoTrack.quietToday(this)
        // Ended by leaving the area around the resort, like any auto start's wait.
        if (again) prefs.autoWaiting = true
        return again
    }

    override fun notifyStopped(reason: StopReason, title: String, text: String) {
        // Lifts closed with the phone near the mountain: start when it heads out tomorrow (0.9.1).
        if (reason == StopReason.DAY_OVER) AutoTrack.markHereIfNear(this)
        Notifications.stopped(this, title, text)
    }

    override fun save(s: Session) {
        prefs.saveSession(s)
        publish()
    }

    // At 1 PM this is lunch, not the end of the day: without it only the 15-minute check would notice them go.
    override fun backAtLodging() = AutoTrack.markHereIfNear(this, "back at the lodging")

    // Off for now: once the wait ends, coming back is only noticed by Android's geofence or the 15-minute check,
    // and neither could be shown to work in a test. Missing the way back costs more than a GPS check every 5 minutes.
    override fun waitEndsOnLeaving(): Boolean = false

    override fun lodging(): cc.aaro.corduroy.core.Lodging? = prefs.lodging

    override fun saveLodging(l: cc.aaro.corduroy.core.Lodging) {
        prefs.lodging = l
    }

    override fun saveResort(r: cc.aaro.corduroy.core.ResortInfo?) {
        prefs.sessionResortJson = r?.let { Json.resort(it) }
    }

    override fun wakeAt(t: Long?) = Alarms.set(this, t)

    override fun awayBegin(endsAt: Long, left: cc.aaro.corduroy.core.ResortInfo?) = Away.begin(this, endsAt, left)

    override fun awayEnd(lastPing: Boolean, riding: Boolean) = Away.end(this, lastPing, if (riding) "riding again" else "stopped by the rider", riding = riding)

    override fun finished() {
        main.post { finishNow() }
    }

    override fun log(msg: String) = DebugLog.log(msg)

    override fun newId(): String = UUID.randomUUID().toString()

    // ------------------------------------------------------------------ status

    private fun publish() {
        val s = machine.session
        val from = shownState
        shownState = s.state
        if (from != null && from != s.state) main.post { transitioned(from) }
        StatusHub.session.value = s
        refreshNotification()
    }

    private fun notificationText(): Pair<String, String> {
        if (starting) return "Starting" to "Finding where you are..."
        if (!ready) return "Hesh" to "Getting ready"
        val s = machine.session
        val (title, text) = s.fault?.let { faultText(it) } ?: when (s.state) {
            TrackerState.RIDING -> "Recording" to (if (s.lowPower) "Battery saver on. " else "") + s.reason
            TrackerState.PAUSED -> "Paused" to s.reason
            TrackerState.WAITING -> "Ready when you get there" to
                (if (s.lowPower) "Battery saver on. " else "") + "Recording begins when you reach a mountain."
            else -> "Hesh" to s.reason
        }
        // Just after a tap on Bookmark: the title says it worked, then goes back.
        return (if (bookmarkButton() && System.currentTimeMillis() < bookmarkedUntil) "Bookmarked" else title) to text
    }

    /** The notification's Bookmark button: only while recording at a resort. */
    private fun bookmarkButton(): Boolean = ready && BookmarkRules.inNotification(machine.session, starting)

    /** When the "Bookmarked" title goes back to the usual one, UTC ms. */
    private var bookmarkedUntil = 0L

    /** A bookmark from the notification was saved: say so on the notification for a moment. Main thread. */
    fun showBookmarked() {
        bookmarkedUntil = System.currentTimeMillis() + 3_000
        refreshNotification()
        main.postDelayed({ if (instance === this) refreshNotification() }, 3_100)
    }

    private fun refreshNotification() {
        val (title, text) = notificationText()
        val button = bookmarkButton()
        if (title == shownTitle && text == shownText && button == shownButton) return
        shownTitle = title
        shownText = text
        shownButton = button
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) return
        NotificationManagerCompat.from(this).notify(Notifications.ID_TRACKING, Notifications.tracking(this, title, text, button))
    }
}

/** Wakes the tracker at the machine's next deadline, even in Doze. */
object Alarms {
    private var lastAt: Long? = null

    private fun pi(context: Context) = PendingIntent.getBroadcast(
        context,
        7,
        Intent(context, AlarmReceiver::class.java),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    fun set(context: Context, at: Long?) {
        val am = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        if (at == null) {
            lastAt = null
            am.cancel(pi(context))
            return
        }
        // Never closer than 5 s. The machine already caps it at watchdog_s.
        val t = max(at, System.currentTimeMillis() + 5_000)
        if (t == lastAt) return // the 2 s tick asks for the same time again and again
        lastAt = t
        try {
            if (Build.VERSION.SDK_INT < 31 || am.canScheduleExactAlarms()) {
                am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, t, pi(context))
            } else {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, t, pi(context))
            }
        } catch (e: SecurityException) {
            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, t, pi(context))
        }
    }
}

class AlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val svc = TrackerService.instance
        if (svc != null) {
            svc.tickNow()
            return
        }
        DebugLog.init(context)
        if (Prefs(context).session().state.running) {
            DebugLog.log("Alarm found the tracker gone: restarting it")
            TrackerService.sendFromBackground(context, TrackerService.ACTION_TICK)
        }
    }
}

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        DebugLog.init(context)
        val s = Prefs(context).session()
        DebugLog.log("Phone event: ${intent.action?.substringAfterLast('.')}; tracker was ${s.state}")
        // Android drops geofences at reboot: put them back (contract 0.8.6).
        AutoTrack.sync(context)
        AutoCheckRunner.schedule(context)
        if (Away.state(context)?.around == true || Around.on(context)) Around.ensure(context, "phone started")
        else if (Away.state(context) != null && !s.state.running) AwayService.start(context)
        if (!s.state.running) return
        TrackerService.sendFromBackground(context, TrackerService.ACTION_RESUME)
    }
}

/** Quick checks shared by the service and the screens. */
object Health {
    fun hasLocation(c: Context) =
        ContextCompat.checkSelfPermission(c, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED

    fun hasCoarse(c: Context) =
        ContextCompat.checkSelfPermission(c, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED

    fun hasBackground(c: Context) = Build.VERSION.SDK_INT < 29 ||
        ContextCompat.checkSelfPermission(c, Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED

    fun hasNotifications(c: Context) = Build.VERSION.SDK_INT < 33 ||
        ContextCompat.checkSelfPermission(c, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    fun batteryExempt(c: Context) =
        (c.getSystemService(Context.POWER_SERVICE) as PowerManager).isIgnoringBatteryOptimizations(c.packageName)

    fun locationOn(c: Context) = LocationManagerCompat.isLocationEnabled(c.getSystemService(Context.LOCATION_SERVICE) as LocationManager)
}
