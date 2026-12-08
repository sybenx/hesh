package cc.aaro.corduroy.tracker

import android.content.Context
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Process
import android.os.SystemClock
import cc.aaro.corduroy.core.MotionChunk
import cc.aaro.corduroy.core.MotionFormat
import cc.aaro.corduroy.core.MotionRules
import cc.aaro.corduroy.core.MotionSensorInfo
import cc.aaro.corduroy.core.MotionSettings
import cc.aaro.corduroy.core.RateGate
import cc.aaro.corduroy.data.Api
import cc.aaro.corduroy.log.DebugLog
import cc.aaro.corduroy.upload.Uploads
import java.io.File
import java.io.FileOutputStream
import java.util.UUID

/** The motion files on the phone (contract 0.9.15): everything in the folder is unsent. */
object MotionFiles {
    fun dir(c: Context): File = File(c.filesDir, "motion")

    /** The file the recorder is writing now, which nothing else may touch. */
    @Volatile var writing: String? = null

    /** Finished files, oldest first. */
    fun closed(dir: File): List<Pair<File, MotionRules.Name>> =
        (dir.listFiles() ?: emptyArray())
            .filter { it.name.endsWith(MotionRules.FILE_EXT) }
            .mapNotNull { f -> MotionRules.parse(f.name)?.let { f to it } }
            .sortedBy { it.second.startMs }

    /** Files left open when the app was stopped: finished as they are, ending when last written. */
    fun recover(dir: File) {
        for (f in dir.listFiles() ?: emptyArray()) {
            if (!f.name.endsWith(MotionRules.PART_EXT) || f.name == writing) continue
            val n = MotionRules.parse(f.name)
            if (n == null || f.length() == 0L) {
                f.delete()
                continue
            }
            val to = File(dir, n.copy(endMs = maxOf(n.startMs, f.lastModified())).closed)
            if (f.renameTo(to)) DebugLog.log("Motion: kept a file left open (${f.length() / 1024} KB)")
        }
    }

    /** Drops the oldest unsent files until the rest fit in the cap. */
    fun enforceCap(dir: File, s: MotionSettings) {
        val files = closed(dir).map { (f, n) -> MotionRules.Stored(f.name, f.length(), n.startMs) }
        val drop = MotionRules.toDrop(files, s.phoneMaxBytes)
        if (drop.isEmpty()) return
        drop.forEach { File(dir, it.name).delete() }
        DebugLog.log("Motion: phone limit of ${s.phoneMaxMb} MB reached; dropped the ${drop.size} oldest unsent files (${drop.sumOf { it.bytes } / 1024} KB)")
    }
}

/**
 * Raw motion while Riding (contract 0.9.15): the accelerometer, gyroscope and
 * barometer at the server's rates, into `.hmot.gz` files of `motion_chunk_s`
 * each. Sensors are batched by the sensor hub (up to [LATENCY_US]) so the CPU
 * wakes less; records are packed in memory and written as one gzip member
 * about every [DRAIN_MS], so a stopped app loses at most that much.
 *
 * [start] and [stop] are for the main thread and are cheap to call again with
 * the same settings. Each start runs on its own thread; a problem writing
 * stops recording for that stretch, logs it, and never touches tracking.
 */
class MotionRecorder(private val context: Context) {
    private val sm = context.getSystemService(Context.SENSOR_SERVICE) as SensorManager
    private val accel: Sensor? = sm.getDefaultSensor(Sensor.TYPE_ACCELEROMETER)
    private val gyro: Sensor? = sm.getDefaultSensor(Sensor.TYPE_GYROSCOPE)
    private val baro: Sensor? = sm.getDefaultSensor(Sensor.TYPE_PRESSURE)
    private val dir = MotionFiles.dir(context)

    private var run: Run? = null
    private var refusedAt = 0L

    val kind: String
        get() = "accelerometer ${if (accel != null) "yes" else "no"}, gyroscope ${if (gyro != null) "yes" else "no"}, barometer ${if (baro != null) "yes" else "no"}"

    fun start(s: MotionSettings, resortId: String?) {
        val r = run
        if (r != null && r.s == s && r.resortId == resortId && !r.failed) return
        if (r != null && r.failed && r.s == s) return // stays off for this stretch of Riding
        stop()
        if (!s.recordsAnything) return
        val now = SystemClock.elapsedRealtime()
        if (now - refusedAt < 10 * 60_000L && refusedAt != 0L) return
        dir.mkdirs()
        if (!MotionRules.mayRecord(dir.usableSpace, s)) {
            refusedAt = now
            DebugLog.log("Motion: not recording, the phone has less than ${s.phoneMaxMb} MB free")
            return
        }
        refusedAt = 0L
        run = Run(s, resortId).also { it.begin() }
    }

    fun stop() {
        run?.end()
        run = null
    }

    private inner class Run(val s: MotionSettings, val resortId: String?) : SensorEventListener {
        private val thread = HandlerThread("motion", Process.THREAD_PRIORITY_BACKGROUND).apply { start() }
        private val h = Handler(thread.looper)
        private val recording = UUID.randomUUID().toString()
        private val accelGate = RateGate(if (accel != null) s.accelHz else 0)
        private val gyroGate = RateGate(if (gyro != null) s.gyroHz else 0)
        private val baroGate = RateGate(if (baro != null) s.baroHz else 0)
        private val accelScale = MotionFormat.accelScale(accel?.maximumRange?.toDouble())
        private val gyroScale = MotionFormat.gyroScale(gyro?.maximumRange?.toDouble())

        @Volatile var failed = false

        // Touched only on the motion thread.
        private var ended = false
        private var seq = 0
        private var chunk: MotionChunk? = null
        private var name: MotionRules.Name? = null
        private var out: FileOutputStream? = null
        private var openedAt = 0L
        private var offsetNs = 0L
        private var drainedAt = 0L

        fun begin() {
            var on = 0
            if (accelGate.enabled) on += register(accel, s.accelHz)
            if (gyroGate.enabled) on += register(gyro, s.gyroHz)
            if (baroGate.enabled) on += register(baro, s.baroHz)
            h.postDelayed(tick, TICK_MS)
            DebugLog.log(
                "Motion recording on: accelerometer ${if (accelGate.enabled) "${s.accelHz}/s" else "off"}, " +
                    "gyroscope ${if (gyroGate.enabled) "${s.gyroHz}/s" else if (gyro == null) "none" else "off"}, " +
                    "barometer ${if (baroGate.enabled) "${s.baroHz}/s" else if (baro == null) "none" else "off"}" +
                    if (on == 0) " (no sensor started)" else "",
            )
        }

        private fun register(sensor: Sensor?, hz: Int): Int {
            if (sensor == null || hz <= 0) return 0
            return if (sm.registerListener(this, sensor, 1_000_000 / hz, LATENCY_US, h)) 1 else 0
        }

        fun end() {
            sm.unregisterListener(this)
            h.removeCallbacks(tick)
            // Runs after every reading already queued, then the thread ends.
            h.post {
                ended = true
                close()
            }
            thread.quitSafely()
            DebugLog.log("Motion recording off")
        }

        private val tick = object : Runnable {
            override fun run() {
                if (ended || failed) return
                val now = System.currentTimeMillis()
                if (chunk != null) {
                    if (MotionRules.chunkDue(openedAt, now, s)) close() else if (now - drainedAt >= DRAIN_MS) drain()
                }
                h.postDelayed(this, TICK_MS)
            }
        }

        override fun onSensorChanged(e: SensorEvent) {
            if (ended || failed) return
            val c = chunk ?: open() ?: return
            // Sensor times run on the elapsed-realtime clock; the file's offset turns them into UTC.
            val t = (e.timestamp + offsetNs) / 100_000L
            when (e.sensor.type) {
                Sensor.TYPE_ACCELEROMETER -> if (accelGate.keep(t)) c.accel(t, e.values[0], e.values[1], e.values[2])
                Sensor.TYPE_GYROSCOPE -> if (gyroGate.keep(t)) c.gyro(t, e.values[0], e.values[1], e.values[2])
                Sensor.TYPE_PRESSURE -> if (baroGate.keep(t) && e.values[0] > 0f) c.baro(t, e.values[0])
            }
            if (c.pending >= DRAIN_BYTES) drain()
        }

        override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit

        private fun open(): MotionChunk? = guard("start a file") {
            MotionFiles.enforceCap(dir, s)
            if (!MotionRules.mayRecord(dir.usableSpace, s)) {
                DebugLog.log("Motion: stopped recording, the phone has less than ${s.phoneMaxMb} MB free")
                failed = true
                sm.unregisterListener(this)
                return@guard null
            }
            val id = UUID.randomUUID().toString()
            openedAt = System.currentTimeMillis()
            offsetNs = openedAt * 1_000_000L - SystemClock.elapsedRealtimeNanos()
            val n = MotionRules.Name(openedAt, null, id, resortId)
            val header = MotionFormat.header(id, recording, seq, openedAt, resortId).apply {
                put("platform", "android")
                put("app", cc.aaro.corduroy.BuildConfig.VERSION_NAME)
                put("device", Api.deviceName())
                put("os", "Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})")
                put("accel", if (accelGate.enabled) info(accel!!, s.accelHz, accelScale, "m/s2").json() else org.json.JSONObject.NULL)
                put("gyro", if (gyroGate.enabled) info(gyro!!, s.gyroHz, gyroScale, "rad/s").json() else org.json.JSONObject.NULL)
                put("baro", if (baroGate.enabled) info(baro!!, s.baroHz, 1.0, "hPa").json() else org.json.JSONObject.NULL)
            }
            dir.mkdirs()
            MotionFiles.writing = n.open
            out = FileOutputStream(File(dir, n.open), true)
            name = n
            drainedAt = openedAt
            MotionChunk(id, openedAt, header, accelScale, gyroScale).also { chunk = it }
        }

        private fun info(sensor: Sensor, hz: Int, scale: Double, unit: String) = MotionSensorInfo(
            hz = hz,
            scale = scale,
            unit = unit,
            name = sensor.name,
            vendor = sensor.vendor,
            range = sensor.maximumRange.toDouble(),
            resolution = sensor.resolution.toDouble(),
        )

        /** Appends everything since the last drain as one gzip member, in one write. */
        private fun drain() {
            guard("write") {
                val bytes = chunk?.drain() ?: return@guard
                out?.write(bytes)
                drainedAt = System.currentTimeMillis()
            }
        }

        /** Finishes the file being written; the next reading starts a new one. */
        private fun close() {
            val c = chunk ?: return
            val n = name ?: return
            drain()
            chunk = null
            name = null
            runCatching { out?.close() }
            out = null
            if (MotionFiles.writing == n.open) MotionFiles.writing = null
            val part = File(dir, n.open)
            if (c.records == 0 || failed) {
                part.delete()
                return
            }
            val done = File(dir, n.copy(endMs = c.lastMs ?: System.currentTimeMillis()).closed)
            if (!part.renameTo(done)) {
                DebugLog.log("Motion: could not finish a file")
                return
            }
            seq++
            runCatching { MotionFiles.enforceCap(dir, s) }
            Uploads.kickMotion(context)
        }

        private inline fun <T> guard(what: String, block: () -> T?): T? = try {
            block()
        } catch (e: Exception) {
            failed = true
            DebugLog.log("Motion: could not $what (${e.javaClass.simpleName}); recording stops until the next run")
            runCatching { out?.close() }
            out = null
            chunk = null
            name?.let {
                File(dir, it.open).delete()
                if (MotionFiles.writing == it.open) MotionFiles.writing = null
            }
            name = null
            sm.unregisterListener(this)
            null
        }
    }

    companion object {
        /** The sensor hub may hold readings this long before handing them over, so the CPU wakes less. */
        const val LATENCY_US = 10_000_000

        /** One gzip member about this often: what a stopped app can lose. */
        const val DRAIN_MS = 30_000L

        /** ...or sooner once this much is waiting. */
        const val DRAIN_BYTES = 256 * 1024

        const val TICK_MS = 5_000L
    }
}
