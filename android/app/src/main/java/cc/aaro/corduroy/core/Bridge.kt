package cc.aaro.corduroy.core

import org.json.JSONObject

/**
 * The web map's side of `window.CorduroyApp`, free of Android: every
 * argument from the page is checked here before the app acts on it, and
 * `appInfo()` is built here. Anything malformed is ignored, never thrown.
 */
object Bridge {
    private val ID = Regex("^[A-Za-z0-9_-]{1,64}$")
    private val TOKEN = Regex("^[A-Za-z0-9._~+/=-]{8,512}$")

    /** A resort or rider id: letters, digits, - and _, at most 64. */
    fun id(s: String?): String? = s?.trim()?.takeIf { ID.matches(it) }

    /** A rider token as the server hands it out; no spaces, quotes or control characters. */
    fun token(s: String?): String? = s?.trim()?.takeIf { TOKEN.matches(it) }

    /** "true" or "false". The page sends strings; a JS boolean arrives as the same words. */
    fun flag(s: String?): Boolean? = when (s?.trim()) {
        "true" -> true
        "false" -> false
        else -> null
    }

    /** Text for the share sheet: something to share, and not a book. */
    fun text(s: String?, max: Int = 2000): String? = s?.trim()?.takeIf { it.isNotEmpty() && it.length <= max }

    /** Older than this and the phone may have gone somewhere else since: better no dot than a wrong one. */
    const val PLACE_MAX_AGE_MS = 3_600_000L

    /** `Corduroy.onPlace`: where the phone is, `{"lat":..,"lon":..}`, or "" when it isn't known. */
    fun place(lat: Double, lon: Double, ageMs: Long): String =
        if (!lat.isFinite() || !lon.isFinite() || lat !in -90.0..90.0 || lon !in -180.0..180.0 || ageMs > PLACE_MAX_AGE_MS) ""
        else JSONObject().put("lat", lat).put("lon", lon).toString()

    /** Where a chat alert opens the map: a path on the server ("/..."), never another site. */
    fun path(s: String?): String? = s?.trim()?.takeIf { p ->
        p.startsWith("/") && !p.startsWith("//") && '\\' !in p && p.length <= 2048 && p.none { it.isWhitespace() || it.isISOControl() }
    }

    /**
     * Scan to sign in (contract 0.9.4): `hesh://link/<code>` becomes the map
     * page `/link/<code>`; anything else is null.
     */
    fun linkPath(uri: String?): String? {
        val m = Regex("^hesh://link/([A-Za-z0-9_-]{16,64})/?$", RegexOption.IGNORE_CASE).find(uri?.trim() ?: return null) ?: return null
        return "/link/" + m.groupValues[1]
    }

    /** `appInfo()`: the app's own rows in the web's You. */
    fun appInfo(
        versionName: String,
        versionCode: Long,
        update: UpdateRules.Status,
        updateName: String?,
        photosAllowed: Boolean,
        cellUpload: Boolean,
        server: String,
        unsentPoints: Int,
        setAsidePoints: Int,
        autoTrack: Boolean = true,
    ): JSONObject = JSONObject().apply {
        put("v", 1)
        put("version_name", versionName)
        put("version_code", versionCode)
        put("update_line", UpdateRules.statusTail(update, updateName) ?: JSONObject.NULL)
        put("update_needs_tap", update == UpdateRules.Status.NEEDS_TAP)
        put("photos_allowed", photosAllowed)
        put("cell_upload", cellUpload)
        put("auto_track", autoTrack)
        // The file picker takes several photos and videos at once (the page asks for one from an app that doesn't say).
        put("pick_many", true)
        put("server", server)
        put("unsent_points", unsentPoints.coerceAtLeast(0))
        put("set_aside_points", setAsidePoints.coerceAtLeast(0))
    }
}
