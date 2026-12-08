package cc.aaro.corduroy.core

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.zip.GZIPInputStream
import kotlin.math.abs

/** Contract 0.9.16: the raw motion file, its chunking and the upload rules. */
class MotionTest {
    private val t0 = 1_765_123_456_789L

    private fun chunk(): MotionChunk {
        val header = MotionFormat.header("id-1", "rec-1", 3, t0, "resort-1").put("platform", "android")
            .put("accel", MotionSensorInfo(50, MotionFormat.accelScale(78.4532), "m/s2", name = "Accel").json())
        return MotionChunk("id-1", t0, header, MotionFormat.accelScale(78.4532), MotionFormat.gyroScale(34.906585))
    }

    private fun gunzip(bytes: ByteArray): ByteArray = GZIPInputStream(ByteArrayInputStream(bytes)).use { it.readBytes() }

    private data class Rec(val kind: Int, val dt: Int, val a: Double, val b: Double, val c: Double)

    /** A reader written from the contract's description, as someone studying the files would. */
    private fun read(raw: ByteArray): Pair<JSONObject, List<Rec>> {
        val b = ByteBuffer.wrap(raw).order(ByteOrder.LITTLE_ENDIAN)
        val magic = ByteArray(8).also { b.get(it) }
        assertEquals("HESHMOT1", String(magic, Charsets.US_ASCII))
        val n = b.int
        val head = JSONObject(String(ByteArray(n).also { b.get(it) }, Charsets.UTF_8))
        val sizes = head.getJSONObject("records")
        val out = mutableListOf<Rec>()
        while (b.hasRemaining()) {
            val start = b.position()
            val kind = b.get().toInt()
            when (kind) {
                1, 2 -> {
                    val scale = if (kind == 1) head.optJSONObject("accel")?.getDouble("scale") ?: MotionFormat.accelScale(78.4532) else MotionFormat.gyroScale(34.906585)
                    out += Rec(kind, b.int, b.short * scale, b.short * scale, b.short * scale)
                }
                3 -> out += Rec(3, b.int, b.float.toDouble(), 0.0, 0.0)
            }
            assertEquals(sizes.getInt(kind.toString()), b.position() - start)
        }
        return head to out
    }

    @Test
    fun `a file is the magic, a JSON header and records, gzip members back to back`() {
        val c = chunk()
        c.accel(t0 * 10 + 5, 0.12f, -9.81f, 0.5f)
        c.gyro(t0 * 10 + 7, 1.5f, -0.25f, 0f)
        val first = c.drain()!!
        assertEquals(0, c.pending)
        // Readings taken just before the file opened land at a negative dt.
        c.accel(t0 * 10 - 1234, 0f, 0f, 9.81f)
        c.baro(t0 * 10 + 200_000, 812.25f)
        val second = c.drain()!!
        assertNull(c.drain())
        val file = ByteArrayOutputStream().apply { write(first); write(second) }.toByteArray()

        val (head, recs) = read(gunzip(file))
        assertEquals("hesh-motion", head.getString("format"))
        assertEquals(1, head.getInt("version"))
        assertEquals(t0, head.getLong("t0"))
        assertEquals("rec-1", head.getString("recording"))
        assertEquals(3, head.getInt("seq"))
        assertEquals("resort-1", head.getString("resort_id"))
        assertEquals(listOf(1, 2, 1, 3), recs.map { it.kind })
        assertEquals(listOf(5, 7, -1234, 200_000), recs.map { it.dt })
        val acc = MotionFormat.accelScale(78.4532)
        assertTrue(abs(recs[0].a - 0.12) <= acc && abs(recs[0].b + 9.81) <= acc && abs(recs[0].c - 0.5) <= acc)
        val gyr = MotionFormat.gyroScale(34.906585)
        assertTrue(abs(recs[1].a - 1.5) <= gyr && abs(recs[1].b + 0.25) <= gyr)
        assertEquals(812.25, recs[3].a, 1e-4)
        assertEquals(4, c.records)
        assertEquals(t0 + 20_000, c.lastMs)
    }

    @Test
    fun `values past the sensor's range stop at its edge, and the scale puts the range at 32767`() {
        assertEquals(78.4532 / 32767, MotionFormat.accelScale(78.4532), 1e-12)
        // A range nobody believes falls back to 16 g / 2000 degrees a second.
        assertEquals(MotionFormat.ACCEL_RANGE_DEFAULT / 32767, MotionFormat.accelScale(2000.0), 1e-12)
        assertEquals(MotionFormat.ACCEL_RANGE_DEFAULT / 32767, MotionFormat.accelScale(null), 1e-12)
        assertEquals(MotionFormat.GYRO_RANGE_DEFAULT / 32767, MotionFormat.gyroScale(2000.0), 1e-12)
        val s = MotionFormat.accelScale(78.4532)
        assertEquals(32767.toShort(), MotionFormat.quantize(500f, s))
        assertEquals((-32767).toShort(), MotionFormat.quantize(-500f, s))
        assertEquals(0.toShort(), MotionFormat.quantize(Float.NaN, s))
    }

    @Test
    fun `the buffer grows for long stretches between drains`() {
        val c = chunk()
        repeat(20_000) { c.accel(t0 * 10 + it * 200L, 1f, 2f, 3f) }
        assertTrue(c.pending > 200_000)
        val (_, recs) = read(gunzip(c.drain()!!))
        assertEquals(20_000, recs.size)
        assertEquals(19_999 * 200, recs.last().dt)
    }

    @Test
    fun `the rate gate keeps the asked rate out of a faster stream`() {
        fun kept(askHz: Int, deliverHz: Int, seconds: Int = 10): Int {
            val g = RateGate(askHz)
            val step = 10_000.0 / deliverHz
            return (0 until deliverHz * seconds).count { g.keep((it * step).toLong()) }
        }
        assertEquals(500, kept(50, 50))
        assertEquals(250, kept(25, 50))
        assertEquals(500, kept(50, 100))
        assertTrue(kept(50, 60) in 480..520)
        // Slower than asked: everything is kept.
        assertEquals(100, kept(50, 10))
        assertEquals(0, kept(0, 50))
        assertFalse(RateGate(0).enabled)
        // A clock that goes back starts over instead of going quiet.
        val g = RateGate(50)
        assertTrue(g.keep(1_000_000))
        assertTrue(g.keep(10))
    }

    @Test
    fun `settings come from the server, and an older server's config records nothing`() {
        assertNull(MotionSettings.from(JSONObject("""{"fix_interval_ms":1000}""")))
        assertNull(Json.parseTunables(JSONObject("{}")).motion)
        val s = Json.parseTunables(
            JSONObject("""{"motion_accel_hz":100,"motion_gyro_hz":0,"motion_baro_hz":5,"motion_chunk_s":120,"motion_upload":0,"motion_phone_max_mb":50}"""),
        ).motion!!
        assertEquals(MotionSettings(100, 0, 5, 120, false, 50), s)
        assertEquals(50_000_000L, s.phoneMaxBytes)
        // Only the accelerometer key: the rest take the contract defaults.
        assertEquals(MotionSettings(), MotionSettings.from(JSONObject("""{"motion_accel_hz":50}""")))
        // Out-of-range values are held to what the phone can do.
        val wild = MotionSettings.from(JSONObject("""{"motion_accel_hz":5000,"motion_chunk_s":1,"motion_phone_max_mb":0}"""))!!
        assertEquals(400, wild.accelHz)
        assertEquals(30, wild.chunkS)
        assertEquals(10, wild.phoneMaxMb)
        assertFalse(MotionSettings(0, 0, 0).recordsAnything)
        assertTrue(MotionSettings(0, 0, 1).recordsAnything)
    }

    @Test
    fun `files close every motion_chunk_s`() {
        val s = MotionSettings(chunkS = 300)
        assertFalse(MotionRules.chunkDue(1_000, 300_999, s))
        assertTrue(MotionRules.chunkDue(1_000, 301_000, s))
    }

    @Test
    fun `uploads go on wifi or with the cell toggle, only when the server wants them, after the track and previews`() {
        val on = MotionSettings()
        assertTrue(MotionRules.mayUpload(unmetered = true, cellToggle = false, s = on))
        assertFalse(MotionRules.mayUpload(unmetered = false, cellToggle = false, s = on))
        assertTrue(MotionRules.mayUpload(unmetered = false, cellToggle = true, s = on))
        assertFalse(MotionRules.mayUpload(unmetered = true, cellToggle = true, s = on.copy(upload = false)))
        assertFalse(MotionRules.mayUpload(unmetered = true, cellToggle = true, s = null))
        assertFalse(MotionRules.othersFirst(0, 0, 0))
        assertTrue(MotionRules.othersFirst(1, 0, 0))
        assertTrue(MotionRules.othersFirst(0, 1, 0))
        assertTrue(MotionRules.othersFirst(0, 0, 1))
    }

    @Test
    fun `the server's answer to a declare decides whether a file is sent, kept or dropped`() {
        assertEquals(MotionRules.Answer.SEND, MotionRules.onDeclare(200))
        assertEquals(MotionRules.Answer.DROP, MotionRules.onDeclare(413))
        assertEquals(MotionRules.Answer.DROP, MotionRules.onDeclare(409))
        assertEquals(MotionRules.Answer.DROP, MotionRules.onDeclare(422))
        assertEquals(MotionRules.Answer.REJOIN, MotionRules.onDeclare(401))
        assertEquals(MotionRules.Answer.WAIT, MotionRules.onDeclare(507))
        assertEquals(MotionRules.Answer.WAIT, MotionRules.onDeclare(404))
        assertEquals(MotionRules.Answer.WAIT, MotionRules.onDeclare(500))
    }

    @Test
    fun `the phone keeps at most its cap of unsent files, dropping the oldest first`() {
        val files = listOf(
            MotionRules.Stored("c", 40, 3_000),
            MotionRules.Stored("a", 40, 1_000),
            MotionRules.Stored("b", 40, 2_000),
        )
        assertEquals(emptyList<MotionRules.Stored>(), MotionRules.toDrop(files, 120))
        assertEquals(listOf("a"), MotionRules.toDrop(files, 100).map { it.name })
        assertEquals(listOf("a", "b"), MotionRules.toDrop(files, 40).map { it.name })
        assertEquals(listOf("a", "b", "c"), MotionRules.toDrop(files, 0).map { it.name })
        // No recording without at least the cap free.
        val s = MotionSettings(phoneMaxMb = 300)
        assertFalse(MotionRules.mayRecord(299_999_999, s))
        assertTrue(MotionRules.mayRecord(300_000_000, s))
        assertFalse(MotionRules.mayRecord(Long.MAX_VALUE, MotionSettings(0, 0, 0)))
    }

    @Test
    fun `a file's facts live in its name and make the declare body`() {
        val open = MotionRules.Name(1_000, null, "6f1c2a3e-0000-4000-8000-000000000001", "9a1b2c3d-0000-4000-8000-000000000002")
        assertEquals("1000_6f1c2a3e-0000-4000-8000-000000000001_9a1b2c3d-0000-4000-8000-000000000002.part", open.open)
        assertEquals(open, MotionRules.parse(open.open))
        val done = open.copy(endMs = 301_000)
        assertEquals(done, MotionRules.parse(done.closed))
        val noResort = MotionRules.Name(5, 9, "6f1c2a3e-0000-4000-8000-000000000001", null)
        assertEquals("5_9_6f1c2a3e-0000-4000-8000-000000000001_-.hmot.gz", noResort.closed)
        assertEquals(noResort, MotionRules.parse(noResort.closed))
        assertNull(MotionRules.parse("notes.txt"))
        assertNull(MotionRules.parse("x_y_z_w.hmot.gz"))

        val body = MotionRules.createBody(done, 1234, "ab".repeat(32))
        assertEquals("6f1c2a3e-0000-4000-8000-000000000001", body.getString("id"))
        assertEquals(1_000L, body.getLong("start"))
        assertEquals(301_000L, body.getLong("end"))
        assertEquals(1234L, body.getLong("bytes"))
        assertEquals("9a1b2c3d-0000-4000-8000-000000000002", body.getString("resort_id"))
        assertFalse(MotionRules.createBody(noResort, 1, "ab".repeat(32)).has("resort_id"))
    }
}
