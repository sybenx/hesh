package cc.aaro.corduroy.core

import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.zip.GZIPOutputStream
import kotlin.math.roundToLong

/**
 * Raw motion (contract 0.9.15): rates and switches from the server's
 * tunables. Never compiled in: an older server that sends none of them gets
 * no recording at all ([from] returns null), since it has nowhere to keep
 * the files.
 */
data class MotionSettings(
    val accelHz: Int = 50,
    val gyroHz: Int = 50,
    val baroHz: Int = 10,
    val chunkS: Int = 300,
    val upload: Boolean = true,
    val phoneMaxMb: Int = 300,
) {
    val recordsAnything: Boolean get() = accelHz > 0 || gyroHz > 0 || baroHz > 0

    /** Most unsent files kept, and the least free space needed to record, bytes. */
    val phoneMaxBytes: Long get() = phoneMaxMb * 1_000_000L

    companion object {
        /** Null when the server sent no motion tunables (older than 0.9.15). */
        fun from(o: JSONObject): MotionSettings? {
            if (!o.has("motion_accel_hz")) return null
            val d = MotionSettings()
            return MotionSettings(
                accelHz = o.optInt("motion_accel_hz", d.accelHz).coerceIn(0, 400),
                gyroHz = o.optInt("motion_gyro_hz", d.gyroHz).coerceIn(0, 400),
                baroHz = o.optInt("motion_baro_hz", d.baroHz).coerceIn(0, 50),
                chunkS = o.optInt("motion_chunk_s", d.chunkS).coerceIn(30, 3600),
                upload = o.optInt("motion_upload", 1) != 0,
                phoneMaxMb = o.optInt("motion_phone_max_mb", d.phoneMaxMb).coerceIn(10, 100_000),
            )
        }
    }
}

/** What the header says about one sensor; null fields are left out. */
data class MotionSensorInfo(
    val hz: Int,
    val scale: Double,
    val unit: String,
    val name: String? = null,
    val vendor: String? = null,
    val range: Double? = null,
    val resolution: Double? = null,
) {
    fun json(): JSONObject = JSONObject().apply {
        put("hz", hz)
        put("scale", scale)
        put("unit", unit)
        name?.let { put("name", it) }
        vendor?.let { put("vendor", it) }
        range?.let { put("range", it) }
        resolution?.let { put("resolution", it) }
    }
}

/**
 * The `.hmot.gz` file (contract 0.9.15, version 1). Decompressed: `HESHMOT1`,
 * a u32 header length, the header JSON, then records (u8 kind, i32 dt in
 * tenths of a millisecond from `t0`, the values), little-endian. Each
 * [MotionChunk.drain] is one whole gzip member.
 */
object MotionFormat {
    const val MAGIC = "HESHMOT1"
    const val ACCEL: Byte = 1
    const val GYRO: Byte = 2
    const val BARO: Byte = 3
    const val IMU_BYTES = 11
    const val BARO_BYTES = 9
    const val STANDARD_G = 9.80665

    /** ±16 g, when the phone gives no range we can trust. */
    const val ACCEL_RANGE_DEFAULT = 16 * STANDARD_G

    /** ±2000 °/s in rad/s. */
    const val GYRO_RANGE_DEFAULT = 34.906585

    /** The sensor's full range maps to ±32767. */
    fun accelScale(range: Double?): Double =
        (range?.takeIf { it.isFinite() && it in 2 * STANDARD_G..64 * STANDARD_G } ?: ACCEL_RANGE_DEFAULT) / 32767.0

    fun gyroScale(range: Double?): Double =
        (range?.takeIf { it.isFinite() && it in 4.0..70.0 } ?: GYRO_RANGE_DEFAULT) / 32767.0

    fun quantize(v: Float, scale: Double): Short {
        if (!v.isFinite()) return 0
        return (v / scale).roundToLong().coerceIn(-32767L, 32767L).toShort()
    }

    fun recordSizes(): JSONObject = JSONObject().put("1", IMU_BYTES).put("2", IMU_BYTES).put("3", BARO_BYTES)

    /** The header JSON's fixed part; the caller adds the device and sensors. */
    fun header(id: String, recording: String, seq: Int, t0Ms: Long, resortId: String?): JSONObject = JSONObject().apply {
        put("format", "hesh-motion")
        put("version", 1)
        put("id", id)
        put("recording", recording)
        put("seq", seq)
        put("t0", t0Ms)
        put("resort_id", resortId ?: JSONObject.NULL)
        put("records", recordSizes())
    }

    fun headerBytes(header: JSONObject): ByteArray {
        val json = header.toString().toByteArray(Charsets.UTF_8)
        val b = ByteBuffer.allocate(8 + 4 + json.size).order(ByteOrder.LITTLE_ENDIAN)
        b.put(MAGIC.toByteArray(Charsets.US_ASCII))
        b.putInt(json.size)
        b.put(json)
        return b.array()
    }

    /** One complete gzip member holding [len] bytes of [raw]. */
    fun gzipMember(raw: ByteArray, len: Int): ByteArray {
        val out = ByteArrayOutputStream(len / 2 + 64)
        GZIPOutputStream(out).use { it.write(raw, 0, len) }
        return out.toByteArray()
    }
}

/**
 * One motion file being written: records go into a buffer, and [drain]
 * turns everything since the last drain into one gzip member to append to
 * the file in one write. Not thread-safe: one thread writes a chunk.
 */
class MotionChunk(
    val id: String,
    val t0Ms: Long,
    header: JSONObject,
    private val accelScale: Double,
    private val gyroScale: Double,
) {
    private var buf: ByteBuffer = ByteBuffer.allocate(64 * 1024).order(ByteOrder.LITTLE_ENDIAN)

    /** Records written so far. */
    var records = 0
        private set

    /** UTC ms of the latest record, or null before the first. */
    var lastMs: Long? = null
        private set

    init {
        buf.put(MotionFormat.headerBytes(header))
    }

    /** Bytes waiting for the next [drain]. */
    val pending: Int get() = buf.position()

    fun accel(tTenths: Long, x: Float, y: Float, z: Float) = imu(MotionFormat.ACCEL, tTenths, x, y, z, accelScale)

    fun gyro(tTenths: Long, x: Float, y: Float, z: Float) = imu(MotionFormat.GYRO, tTenths, x, y, z, gyroScale)

    fun baro(tTenths: Long, hPa: Float) {
        room(MotionFormat.BARO_BYTES)
        buf.put(MotionFormat.BARO)
        buf.putInt(dt(tTenths))
        buf.putFloat(hPa)
        seen(tTenths)
    }

    private fun imu(kind: Byte, tTenths: Long, x: Float, y: Float, z: Float, scale: Double) {
        room(MotionFormat.IMU_BYTES)
        buf.put(kind)
        buf.putInt(dt(tTenths))
        buf.putShort(MotionFormat.quantize(x, scale))
        buf.putShort(MotionFormat.quantize(y, scale))
        buf.putShort(MotionFormat.quantize(z, scale))
        seen(tTenths)
    }

    private fun seen(tTenths: Long) {
        records++
        val ms = tTenths / 10
        if (lastMs == null || ms > lastMs!!) lastMs = ms
    }

    private fun dt(tTenths: Long): Int = (tTenths - t0Ms * 10).coerceIn(Int.MIN_VALUE.toLong(), Int.MAX_VALUE.toLong()).toInt()

    private fun room(n: Int) {
        if (buf.remaining() >= n) return
        val bigger = ByteBuffer.allocate(buf.capacity() * 2).order(ByteOrder.LITTLE_ENDIAN)
        buf.flip()
        bigger.put(buf)
        buf = bigger
    }

    /** One gzip member of everything since the last drain, or null when there is nothing. */
    fun drain(): ByteArray? {
        if (buf.position() == 0) return null
        val member = MotionFormat.gzipMember(buf.array(), buf.position())
        buf.clear()
        return member
    }
}

/**
 * Keeps about [hz] samples a second out of whatever the sensor delivers
 * (Android may deliver faster than asked when another listener wants more).
 * Times are in tenths of a millisecond.
 */
class RateGate(hz: Int) {
    private val period: Long = if (hz > 0) 10_000L / hz else 0L
    private var next: Long? = null

    /** False for a rate of 0: nothing is kept. */
    val enabled: Boolean get() = period > 0L

    fun keep(t: Long): Boolean {
        if (period <= 0L) return false
        val n = next
        if (n != null && t < n - 2 * period) next = null // the clock went back: start over
        val due = next
        if (due == null || t >= due - period / 10) {
            next = if (due == null || t - due > period) t + period else due + period
            return true
        }
        return false
    }
}

/** Contract 0.9.15, raw motion on the phone: when to record, upload and drop files. */
object MotionRules {
    /** A finished file; [PART_EXT] while it is being written. */
    const val FILE_EXT = ".hmot.gz"
    const val PART_EXT = ".part"

    /** Sends like full-size photos: wifi, or cell with the rider's toggle; never when the server says not to. */
    fun mayUpload(unmetered: Boolean, cellToggle: Boolean, s: MotionSettings?): Boolean =
        s != null && s.upload && (unmetered || cellToggle)

    /** Track points, events and photo previews always go first. */
    fun othersFirst(pendingPoints: Int, pendingEvents: Int, pendingPreviews: Int): Boolean =
        pendingPoints > 0 || pendingEvents > 0 || pendingPreviews > 0

    /** Records only while the phone has at least the cap free. */
    fun mayRecord(freeBytes: Long, s: MotionSettings): Boolean = s.recordsAnything && freeBytes >= s.phoneMaxBytes

    fun chunkDue(openedAtMs: Long, nowMs: Long, s: MotionSettings): Boolean = nowMs - openedAtMs >= s.chunkS * 1000L

    data class Stored(val name: String, val bytes: Long, val startMs: Long)

    /** Oldest first, the files to delete so the rest fit in [capBytes]. */
    fun toDrop(files: List<Stored>, capBytes: Long): List<Stored> {
        var total = files.sumOf { it.bytes }
        val out = mutableListOf<Stored>()
        for (f in files.sortedBy { it.startMs }) {
            if (total <= capBytes) break
            out += f
            total -= f.bytes
        }
        return out
    }

    /** One file's facts, kept in its name: `<start>_<end>_<id>_<resort or ->.hmot.gz`, or `<start>_<id>_<resort>.part` while open. */
    data class Name(val startMs: Long, val endMs: Long?, val id: String, val resortId: String?) {
        val closed: String get() = "${startMs}_${endMs ?: startMs}_${id}_${resortId ?: "-"}$FILE_EXT"
        val open: String get() = "${startMs}_${id}_${resortId ?: "-"}$PART_EXT"
    }

    fun parse(fileName: String): Name? {
        val (base, closed) = when {
            fileName.endsWith(FILE_EXT) -> fileName.removeSuffix(FILE_EXT) to true
            fileName.endsWith(PART_EXT) -> fileName.removeSuffix(PART_EXT) to false
            else -> return null
        }
        val p = base.split('_')
        return runCatching {
            if (closed && p.size == 4) {
                Name(p[0].toLong(), p[1].toLong(), p[2], p[3].takeIf { it != "-" })
            } else if (!closed && p.size == 3) {
                Name(p[0].toLong(), null, p[1], p[2].takeIf { it != "-" })
            } else {
                null
            }
        }.getOrNull()
    }

    /** The contract's `MotionFileCreate`. */
    fun createBody(n: Name, bytes: Long, sha256: String): JSONObject = JSONObject().apply {
        put("id", n.id)
        put("start", n.startMs)
        n.endMs?.let { put("end", maxOf(it, n.startMs)) }
        put("bytes", bytes)
        put("sha256", sha256)
        n.resortId?.let { put("resort_id", it) }
    }

    enum class Answer { SEND, DROP, WAIT, REJOIN }

    /**
     * What a `POST /api/motion` answer means: 200 send (or done), 409/413/422
     * refused for good (drop the file), 401 sign in again, anything else
     * (507 low on space, no connection) keep it and try later.
     */
    fun onDeclare(code: Int): Answer = when (code) {
        200 -> Answer.SEND
        401 -> Answer.REJOIN
        409, 413, 422 -> Answer.DROP
        else -> Answer.WAIT
    }
}
