package cc.aaro.corduroy.tracker

import android.annotation.SuppressLint
import android.content.Context
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.hardware.TriggerEvent
import android.hardware.TriggerEventListener
import android.location.Location
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import cc.aaro.corduroy.core.PressureReading
import cc.aaro.corduroy.log.DebugLog
import com.google.android.gms.location.CurrentLocationRequest
import com.google.android.gms.location.LocationAvailability
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import kotlin.math.abs
import kotlin.math.sqrt

/** FusedLocationProvider at a chosen rate, delivering on the main thread. */
class LocationEngine(context: Context, private val onFix: (Location) -> Unit) {
    private val client = LocationServices.getFusedLocationProviderClient(context)
    var intervalMs = 0L
        private set
    private var available = true

    private val callback = object : LocationCallback() {
        override fun onLocationResult(result: LocationResult) {
            result.locations.forEach(onFix)
        }

        override fun onLocationAvailability(a: LocationAvailability) {
            if (a.isLocationAvailable != available) {
                available = a.isLocationAvailable
                DebugLog.log(if (available) "GPS: fixes available again" else "GPS: no fixes available")
            }
        }
    }

    /** Starts or retunes updates. Throws SecurityException when permission is gone. */
    @SuppressLint("MissingPermission")
    fun start(interval: Long) {
        if (intervalMs == interval) return
        val req = LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, interval)
            .setMinUpdateIntervalMillis(interval)
            .setMaxUpdateDelayMillis(0)
            .setWaitForAccurateLocation(false)
            .build()
        client.requestLocationUpdates(req, callback, Looper.getMainLooper())
        DebugLog.log("GPS on, one fix every ${interval / 1000.0} s")
        intervalMs = interval
    }

    fun stop() {
        if (intervalMs == 0L) return
        client.removeLocationUpdates(callback)
        intervalMs = 0
        DebugLog.log("GPS off")
    }

    /** One fresh fix for START, or null after [timeoutMs]. */
    @SuppressLint("MissingPermission")
    fun current(timeoutMs: Long, maxAgeMs: Long, done: (Location?) -> Unit) {
        val req = CurrentLocationRequest.Builder()
            .setPriority(Priority.PRIORITY_HIGH_ACCURACY)
            .setDurationMillis(timeoutMs)
            .setMaxUpdateAgeMillis(maxAgeMs)
            .build()
        try {
            client.getCurrentLocation(req, null).addOnCompleteListener { t ->
                done(if (t.isSuccessful) t.result else null)
            }
        } catch (e: SecurityException) {
            done(null)
        }
    }
}

/**
 * Wakes a Paused tracker when the rider moves.
 *
 * First choice is the significant-motion sensor: a one-shot wake-up sensor in
 * the phone's low-power sensor hub, the same one Android uses to leave Doze.
 * It costs almost nothing while armed, needs no permission and no Play
 * services, and fires on walking or riding in a vehicle, which is what leaving
 * a lunch table looks like. Phones without it fall back to sampling the
 * accelerometer at a low rate under a wake lock, which costs more battery and
 * is logged so it shows up in a shared log.
 */
class MotionDetector(context: Context, private val onMove: () -> Unit) {
    private val sm = context.getSystemService(Context.SENSOR_SERVICE) as SensorManager
    private val significant: Sensor? = sm.getDefaultSensor(Sensor.TYPE_SIGNIFICANT_MOTION)
    private val accel: Sensor? = sm.getDefaultSensor(Sensor.TYPE_ACCELEROMETER)
    private val wake = (context.getSystemService(Context.POWER_SERVICE) as PowerManager)
        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "corduroy:motion").apply { setReferenceCounted(false) }

    var forceAccelerometer = false
    private var armed = false
    private var usingAccel = false

    val kind: String
        get() = when {
            significant != null && !forceAccelerometer -> "significant-motion sensor"
            accel != null -> "accelerometer (no significant-motion sensor)"
            else -> "none"
        }

    private val trigger = object : TriggerEventListener() {
        override fun onTrigger(event: TriggerEvent?) {
            if (!armed) return
            armed = false
            onMove()
        }
    }

    // Accelerometer fallback: count samples that swing away from the slow average.
    private var avg = -1.0
    private val swings = ArrayDeque<Long>()
    private val accelListener = object : SensorEventListener {
        override fun onSensorChanged(e: SensorEvent) {
            val mag = sqrt((e.values[0] * e.values[0] + e.values[1] * e.values[1] + e.values[2] * e.values[2]).toDouble())
            if (avg < 0) avg = mag
            val dev = abs(mag - avg)
            avg += (mag - avg) * 0.02
            val now = SystemClock.elapsedRealtime()
            if (dev > 1.2) swings.addLast(now)
            while (swings.isNotEmpty() && now - swings.first() > 4000) swings.removeFirst()
            if (armed && swings.size >= 8) {
                DebugLog.log("Accelerometer: steady movement")
                disarm()
                onMove()
            }
        }

        override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit
    }

    fun arm() {
        if (armed) return
        armed = true
        if (significant != null && !forceAccelerometer && sm.requestTriggerSensor(trigger, significant)) {
            usingAccel = false
            DebugLog.log("Motion: significant-motion sensor armed")
            return
        }
        if (accel != null) {
            usingAccel = true
            avg = -1.0
            swings.clear()
            wake.acquire(4 * 60 * 60 * 1000L)
            sm.registerListener(accelListener, accel, SensorManager.SENSOR_DELAY_NORMAL)
            DebugLog.log("Motion: accelerometer sampling armed (uses more battery)")
        } else {
            DebugLog.log("Motion: no sensor at all; relying on paused GPS checks")
        }
    }

    fun disarm() {
        if (!armed && !usingAccel) return
        armed = false
        significant?.let { sm.cancelTriggerSensor(trigger, it) }
        if (usingAccel) {
            sm.unregisterListener(accelListener)
            if (wake.isHeld) wake.release()
            usingAccel = false
        }
    }
}

/** Latest barometer reading in hPa, while GPS is on. [onReading] gets at most one value per second. */
class Barometer(context: Context, private val onReading: (Double) -> Unit = {}) : SensorEventListener {
    private val sm = context.getSystemService(Context.SENSOR_SERVICE) as SensorManager
    private val sensor: Sensor? = sm.getDefaultSensor(Sensor.TYPE_PRESSURE)
    private var on = false
    @Volatile private var value: Double? = null
    @Volatile private var at = 0L
    @Volatile private var latest: PressureReading? = null

    val present: Boolean get() = sensor != null

    fun start() {
        if (on || sensor == null) return
        on = sm.registerListener(this, sensor, SensorManager.SENSOR_DELAY_NORMAL)
    }

    fun stop() {
        if (!on) return
        sm.unregisterListener(this)
        on = false
    }

    /** Null when there is no barometer or no reading in the last 10 s. */
    fun reading(): Double? = value?.takeIf { SystemClock.elapsedRealtime() - at < 10_000 }

    /** The latest reading with its wall-clock time, however old; [LivePing.withPressure] decides. */
    fun latest(): PressureReading? = latest

    private var reportedAt = 0L

    override fun onSensorChanged(e: SensorEvent) {
        val v = e.values[0].toDouble()
        if (v > 0) {
            value = v
            at = SystemClock.elapsedRealtime()
            latest = PressureReading(System.currentTimeMillis(), v)
            if (at - reportedAt >= 1000) {
                reportedAt = at
                onReading(v)
            }
        }
    }

    override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit
}
