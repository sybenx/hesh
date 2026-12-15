package cc.aaro.corduroy.data

import android.content.Context
import android.content.SharedPreferences
import cc.aaro.corduroy.BuildConfig
import cc.aaro.corduroy.core.Json
import cc.aaro.corduroy.core.Session
import cc.aaro.corduroy.core.TrackerConfig
import java.util.UUID

/**
 * Small settings and the tracker's saved session. SharedPreferences with
 * commit() for the session, so a crash right after a transition keeps it.
 */
class Prefs(context: Context) {
    /** For work that follows a settings change (geofences). */
    val appContext: Context = context.applicationContext
    private val p: SharedPreferences = context.getSharedPreferences("corduroy", Context.MODE_PRIVATE)

    var server: String
        get() = p.getString("server", null)?.takeIf { it.isNotBlank() } ?: BuildConfig.DEFAULT_SERVER
        set(v) = p.edit().putString("server", v.trim().trimEnd('/')).apply()

    var token: String?
        get() = p.getString("token", null)
        set(v) = p.edit().putString("token", v).apply()

    var riderId: String?
        get() = p.getString("riderId", null)
        set(v) = p.edit().putString("riderId", v).apply()

    var riderName: String?
        get() = p.getString("riderName", null)
        set(v) = p.edit().putString("riderName", v).apply()

    var riderColor: String?
        get() = p.getString("riderColor", null)
        set(v) = p.edit().putString("riderColor", v).apply()

    var groupName: String?
        get() = p.getString("groupName", null)
        set(v) = p.edit().putString("groupName", v).apply()

    var groupId: String?
        get() = p.getString("groupId", null)
        set(v) = p.edit().putString("groupId", v).apply()

    var avatarUrl: String?
        get() = p.getString("avatarUrl", null)
        set(v) = p.edit().putString("avatarUrl", v).apply()

    /**
     * Generated once and sent on every join attempt, so a retry never makes a
     * second rider. The web join screens ask the app for it (bridge `deviceId()`).
     */
    val deviceId: String
        get() = p.getString("deviceId", null) ?: UUID.randomUUID().toString().also {
            p.edit().putString("deviceId", it).commit()
        }

    var cellUpload: Boolean
        get() = p.getBoolean("cellUpload", false)
        set(v) = p.edit().putBoolean("cellUpload", v).apply()

    val joined: Boolean get() = token != null

    /** Last fault told to the map while the tracker could not run; cleared when it runs again. */
    var reportedFault: String?
        get() = p.getString("reportedFault", null)
        set(v) = p.edit().putString("reportedFault", v).apply()

    /** The FCM token the server already has. */
    var pushToken: String?
        get() = p.getString("pushToken", null)
        set(v) = p.edit().putString("pushToken", v).apply()

    /** Heartbeat of a running tracker, for the watchdog. */
    /** Auto start (contract 0.8.6): recording starts by itself on reaching a mountain. On by default. */
    var autoTrack: Boolean
        get() = p.getBoolean("autoTrack", true)
        set(v) = p.edit().putBoolean("autoTrack", v).apply()

    /** The phone's local date (YYYY-MM-DD) on which the rider stopped by hand: no auto start again that day. */
    var autoQuietDate: String
        get() = p.getString("autoQuietDate", "") ?: ""
        set(v) = p.edit().putString("autoQuietDate", v).apply()

    /** "At <ski area>?" answered Not now: "<ski area id>/<local date>", so it stays quiet that day. */
    var trackHereDeclined: String
        get() = p.getString("trackHereDeclined", "") ?: ""
        set(v) = p.edit().putString("trackHereDeclined", v).apply()

    /** The tracker is Waiting because a geofence started it (not a tap): leaving that geofence ends it. */
    /** Auto start held by the hours rule (0.9.1): "lat,lon" of the spot whose geofence waits for the phone to move off. */
    var autoSpot: String
        get() = p.getString("autoSpot", "") ?: ""
        set(v) = p.edit().putString("autoSpot", v).apply()

    var autoWaiting: Boolean
        get() = p.getBoolean("autoWaiting", false)
        set(v) = p.edit().putBoolean("autoWaiting", v).apply()

    /** The local date the "Allow all the time" / location notice was last shown (0.4.8): once a day. */
    var permNoticeDate: String
        get() = p.getString("permNoticeDate", "") ?: ""
        set(v) = p.edit().putString("permNoticeDate", v).apply()

    /** The local date the "tap to start" notice was last shown (0.4.8): once a day. */
    var startNoticeDate: String
        get() = p.getString("startNoticeDate", "") ?: ""
        set(v) = p.edit().putString("startNoticeDate", v).apply()

    /** The last phone check the server took (contract 0.9.29): what it said, and when. */
    var healthSent: String
        get() = p.getString("healthSent", "") ?: ""
        set(v) = p.edit().putString("healthSent", v).apply()

    var healthSentAt: Long
        get() = p.getLong("healthSentAt", 0)
        set(v) = p.edit().putLong("healthSentAt", v).apply()

    /** When the log last went to the server (contract 0.9.12). */
    var logSentAt: Long
        get() = p.getLong("logSentAt", 0)
        set(v) = p.edit().putLong("logSentAt", v).apply()

    var lastAliveAt: Long
        get() = p.getLong("lastAliveAt", 0)
        set(v) = p.edit().putLong("lastAliveAt", v).apply()

    /** The server answered 401: this phone has to join again (its unsent track is kept). */
    var needsJoin: Boolean
        get() = p.getBoolean("needsJoin", false)
        set(v) = p.edit().putBoolean("needsJoin", v).apply()

    // ---------------------------------------------------------------- config cache

    var configJson: String?
        get() = p.getString("configJson", null)
        set(v) = p.edit().putString("configJson", v).putLong("configAt", System.currentTimeMillis()).apply()

    val configAt: Long get() = p.getLong("configAt", 0)

    fun config(): TrackerConfig? = configJson?.let { runCatching { Json.parseConfig(it) }.getOrNull() }

    // ---------------------------------------------------------------- session

    /** The session resort, boundary included: saved once at START (and when its map is updated). */
    var sessionResortJson: String?
        get() = p.getString("sessionResort", null)
        set(v) = p.edit().putString("sessionResort", v).commit().let { }

    fun sessionResort(): cc.aaro.corduroy.core.ResortInfo? = sessionResortJson?.let { Json.parseResort(it) }

    fun saveSession(s: Session) {
        p.edit().putString("session", Json.session(s)).commit()
    }

    fun session(): Session = p.getString("session", null)?.let { runCatching { Json.parseSession(it) }.getOrNull() } ?: Session()

    /** Lodging (contract 0.9.4): where the rider is staying, the latest one learned. */
    var lodging: cc.aaro.corduroy.core.Lodging?
        get() = p.getString("lodging", null)?.let(Json::parseLodging)
        set(v) {
            p.edit().apply { if (v == null) remove("lodging") else putString("lodging", Json.lodging(v)) }.commit()
        }

    // ---------------------------------------------------------------- status

    var lastUploadAt: Long
        get() = p.getLong("lastUploadAt", 0)
        set(v) = p.edit().putLong("lastUploadAt", v).apply()

    var lastLiveOkAt: Long
        get() = p.getLong("lastLiveOkAt", 0)
        set(v) = p.edit().putLong("lastLiveOkAt", v).apply()

    var lastUploadProblem: String?
        get() = p.getString("lastUploadProblem", null)
        set(v) = p.edit().putString("lastUploadProblem", v).apply()

    /**
     * Sign out: everything but the server address. The device id goes too:
     * the server answers a device it knows with that device's rider, so
     * joining as someone else in the same group needs a new one.
     */
    fun forget() {
        val keepServer = p.getString("server", null)
        p.edit().clear().apply {
            if (keepServer != null) putString("server", keepServer)
        }.commit()
    }
}
