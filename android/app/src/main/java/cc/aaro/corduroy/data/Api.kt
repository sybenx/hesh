package cc.aaro.corduroy.data

import android.os.Build
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.util.zip.GZIPOutputStream

class HttpResult(val code: Int, val body: String, val headers: Map<String, String> = emptyMap()) {
    fun header(name: String): String? = headers[name.lowercase()]

    val ok: Boolean get() = code in 200..299
    fun json(): JSONObject = JSONObject(body)
    fun errorCode(): String? = runCatching { json().optString("error") }.getOrNull()
}

data class Rider(
    val id: String,
    val name: String,
    val color: String,
    val avatarUrl: String? = null,
    val mediaPublic: Boolean = false,
)

/** GET /api/me: who this phone is, and its group. */
data class Me(val rider: Rider, val groupId: String, val groupName: String, val others: List<Rider>)

/**
 * The few contract calls the tracker makes, over plain HttpURLConnection.
 * Every call is blocking: run it off the main thread.
 */
class Api(private val base: String, private val token: String? = null) {

    fun request(
        method: String,
        path: String,
        body: ByteArray? = null,
        contentType: String = "application/json",
        headers: Map<String, String> = emptyMap(),
        timeoutMs: Int = 15_000,
        bodyLength: Int = body?.size ?: 0,
    ): HttpResult {
        val c = URL(base.trimEnd('/') + path).openConnection() as HttpURLConnection
        try {
            c.requestMethod = method
            c.connectTimeout = timeoutMs
            c.readTimeout = timeoutMs
            c.setRequestProperty("Accept", "application/json")
            c.setRequestProperty("User-Agent", "Corduroy-Android/${cc.aaro.corduroy.BuildConfig.VERSION_NAME}")
            token?.let { c.setRequestProperty("Authorization", "Bearer $it") }
            headers.forEach { (k, v) -> c.setRequestProperty(k, v) }
            if (body != null) {
                c.doOutput = true
                c.setRequestProperty("Content-Type", contentType)
                c.setFixedLengthStreamingMode(bodyLength)
                c.outputStream.use { it.write(body, 0, bodyLength) }
            }
            val code = c.responseCode
            val stream = if (code >= 400) c.errorStream else c.inputStream
            val text = if (method == "HEAD") "" else stream?.use { it.readBytes().decodeToString() } ?: ""
            val heads = c.headerFields.entries.filter { it.key != null }.associate { it.key.lowercase() to (it.value.lastOrNull() ?: "") }
            return HttpResult(code, text, heads)
        } finally {
            c.disconnect()
        }
    }

    private fun json(method: String, path: String, o: JSONObject? = null, timeoutMs: Int = 15_000) =
        request(method, path, o?.toString()?.toByteArray(), timeoutMs = timeoutMs)

    // ---------------------------------------------------------------- resorts and the app

    /** GET /api/resorts: every resort with a map (with its status page, contract 0.7.0). */
    fun resorts(): HttpResult = json("GET", "/api/resorts")

    /** POST /api/resorts/{id}/status: share the run and lift lists read from the resort's page. */
    fun shareResortStatus(resortId: String, status: JSONObject): HttpResult =
        json("POST", "/api/resorts/" + URLEncoder.encode(resortId, "UTF-8") + "/status", status)

    /** GET /api/ski-areas/here (contract 0.9.0): the ski area at a spot, and a resort already there. */
    fun skiAreaHere(lat: Double, lon: Double): HttpResult =
        json("GET", "/api/ski-areas/here?lat=$lat&lon=$lon", timeoutMs = 10_000)

    /** POST /api/ski-areas/{id}/resort (contract 0.9.0): make a resort from a ski area, for everyone. */
    fun addSkiAreaResort(skiAreaId: String): HttpResult =
        json("POST", "/api/ski-areas/" + URLEncoder.encode(skiAreaId, "UTF-8") + "/resort", JSONObject())

    /** GET /api/app/android: the newest Android app on the server (404 when there is none). */
    fun androidRelease(): HttpResult = json("GET", "/api/app/android")

    fun rider(o: JSONObject) = Rider(
        id = o.getString("id"),
        name = o.getString("name"),
        color = o.getString("color"),
        avatarUrl = if (o.isNull("avatar_url")) null else o.optString("avatar_url").ifBlank { null },
        mediaPublic = o.optBoolean("media_public"),
    )

    // ---------------------------------------------------------------- profile

    fun me(): HttpResult = json("GET", "/api/me")

    fun parseMe(r: HttpResult): Me {
        val o = r.json()
        val me = rider(o.getJSONObject("rider"))
        val g = o.getJSONObject("group")
        val riders = g.optJSONArray("riders") ?: org.json.JSONArray()
        val others = (0 until riders.length()).map { rider(riders.getJSONObject(it)) }.filter { it.id != me.id }
        return Me(me, g.optString("id"), g.optString("name"), others)
    }

    // ---------------------------------------------------------------- tracking

    fun trackerConfig(timeoutMs: Int = 15_000): HttpResult = json("GET", "/api/tracker/config", timeoutMs = timeoutMs)

    fun live(ping: JSONObject): HttpResult = json("POST", "/api/live", ping, timeoutMs = 15_000)

    /** POST /api/device/log (contract 0.9.12): this phone's tracker log as plain text. */
    fun deviceLog(text: String): HttpResult =
        request("POST", "/api/device/log", text.toByteArray(Charsets.UTF_8), contentType = "text/plain; charset=utf-8", timeoutMs = 30_000)

    /** PUT /api/device/health (contract 0.9.29): whether this phone can record by itself. */
    fun phoneHealth(o: JSONObject): HttpResult = json("PUT", "/api/device/health", o)

    fun events(events: List<JSONObject>): HttpResult =
        json("POST", "/api/events", JSONObject().put("events", org.json.JSONArray(events)))

    /** One gzipped NDJSON batch. The same [batchId] on a retry is safe. */
    fun pointsBatch(batchId: String, lines: List<JSONObject>): HttpResult {
        val buf = ByteArrayOutputStream()
        GZIPOutputStream(buf).use { gz ->
            for (l in lines) {
                gz.write(l.toString().toByteArray())
                gz.write('\n'.code)
            }
        }
        return request(
            "POST",
            "/api/points/batch",
            buf.toByteArray(),
            contentType = "application/x-ndjson",
            headers = mapOf("X-Batch-Id" to batchId, "Content-Encoding" to "gzip"),
            timeoutMs = 60_000,
        )
    }

    // ---------------------------------------------------------------- media

    fun createMedia(body: JSONObject): HttpResult = json("POST", "/api/media", body, timeoutMs = 30_000)

    /** One chunk of a variant, appended at [offset]. */
    fun mediaChunk(id: String, variant: String, offset: Long, bytes: ByteArray, length: Int): HttpResult = request(
        "PATCH",
        "/api/media/$id/$variant",
        bytes,
        contentType = "application/octet-stream",
        headers = mapOf("Upload-Offset" to offset.toString()),
        timeoutMs = 120_000,
        bodyLength = length,
    )

    // ---------------------------------------------------------------- raw motion (contract 0.9.16)

    /** POST /api/motion: declare a motion file, or learn how much of it the server has. */
    fun createMotion(body: JSONObject): HttpResult = json("POST", "/api/motion", body, timeoutMs = 30_000)

    /** PATCH /api/motion/{id}: one chunk of a motion file, appended at [offset]. */
    fun motionChunk(id: String, offset: Long, bytes: ByteArray, length: Int): HttpResult = request(
        "PATCH",
        "/api/motion/$id",
        bytes,
        contentType = "application/octet-stream",
        headers = mapOf("Upload-Offset" to offset.toString()),
        timeoutMs = 120_000,
        bodyLength = length,
    )

    // ---------------------------------------------------------------- push

    fun pushTarget(fcmToken: String): HttpResult =
        json("PUT", "/api/device/push", JSONObject().put("kind", "fcm").put("token", fcmToken))

    companion object {
        /**
         * This phone's name for the server ("Google Pixel 9a"), as every join
         * from this phone sends it: the web join screens ask the app for it.
         */
        fun deviceName(): String = (Build.MANUFACTURER.replaceFirstChar { it.uppercase() } + " " + Build.MODEL).trim().take(64)

        /** Plain words for a failed call, for the screen and the log. */
        fun problem(e: Throwable): String = when (e) {
            is java.net.UnknownHostException -> "Can't find the server"
            is java.net.SocketTimeoutException -> "The server took too long"
            is java.net.ConnectException -> "Can't reach the server"
            is IOException -> "No connection"
            else -> e.javaClass.simpleName
        }
    }
}
