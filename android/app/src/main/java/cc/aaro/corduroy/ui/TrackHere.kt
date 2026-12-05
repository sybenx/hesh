package cc.aaro.corduroy.ui

import android.annotation.SuppressLint
import android.content.Context
import android.widget.Toast
import cc.aaro.corduroy.data.Api
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.log.DebugLog
import cc.aaro.corduroy.tracker.Health
import cc.aaro.corduroy.tracker.StatusHub
import com.google.android.gms.location.LocationServices
import kotlinx.coroutines.flow.MutableStateFlow
import java.time.LocalDate
import kotlin.concurrent.thread

/**
 * "At <ski area>?" (contract 0.9.0). Opening the app at a ski area the
 * server has no resort for (Powder Mountain, say) offers it on the map's
 * bottom card, where Start skiing used to be (the bridge's `ski_area`).
 * Add makes the resort on the server, for everyone (it tracks at once from
 * the area's boundary; the full map follows), then starts as Start does.
 */
object TrackHere {
    data class Offer(val skiAreaId: String, val name: String)

    val offer = MutableStateFlow<Offer?>(null)

    /** On app open: where is the phone, and is that a ski area with no resort yet? */
    @SuppressLint("MissingPermission")
    fun check(c: Context) {
        val app = c.applicationContext
        val prefs = Prefs(app)
        val token = prefs.token ?: return
        if (prefs.session().state.running || StatusHub.starting.value || !Health.hasLocation(app) || offer.value != null) return
        LocationServices.getFusedLocationProviderClient(app).lastLocation.addOnSuccessListener { loc ->
            if (loc == null || System.currentTimeMillis() - loc.time > 30 * 60_000) return@addOnSuccessListener
            // At one of the server's resorts already: auto start (or Start) has it.
            val cfg = prefs.config()
            if (cfg != null && cfg.resorts.any { (it.pastEdgeM(loc.latitude, loc.longitude) ?: Double.MAX_VALUE) <= 0 }) return@addOnSuccessListener
            thread(name = "track-here") {
                try {
                    val r = Api(prefs.server, token).skiAreaHere(loc.latitude, loc.longitude)
                    if (!r.ok) return@thread
                    val o = r.json()
                    if (!o.isNull("resort_id")) return@thread
                    val a = o.optJSONObject("ski_area") ?: return@thread
                    val id = a.optString("id").ifBlank { return@thread }
                    if (prefs.trackHereDeclined == "$id/${LocalDate.now()}") return@thread
                    if (prefs.session().state.running) return@thread
                    DebugLog.log("At <ski area>? offered at ${a.optString("name")}")
                    offer.value = Offer(id, a.optString("name"))
                } catch (e: Exception) {
                    DebugLog.log("Ski area lookup failed: ${Api.problem(e)}")
                }
            }
        }
    }

    fun decline(c: Context, o: Offer) {
        Prefs(c).trackHereDeclined = "${o.skiAreaId}/${LocalDate.now()}"
        offer.value = null
    }

    /** Yes: make the resort, then START (which fetches the settings that now hold it). */
    fun accept(c: Context, o: Offer) {
        val app = c.applicationContext
        val prefs = Prefs(app)
        val token = prefs.token ?: return
        offer.value = null
        thread(name = "track-here-add") {
            val ok = try {
                val r = Api(prefs.server, token).addSkiAreaResort(o.skiAreaId)
                if (!r.ok) DebugLog.log("Adding ${o.name} failed: HTTP ${r.code}")
                r.ok
            } catch (e: Exception) {
                DebugLog.log("Adding ${o.name} failed: ${Api.problem(e)}")
                false
            }
            android.os.Handler(android.os.Looper.getMainLooper()).post {
                if (ok) {
                    DebugLog.log("Added ${o.name}; starting")
                    ConfigHub.refresh(prefs, now = true)
                    startTracker(app, anyway = false)
                } else {
                    // The card comes back, so trying again is one tap.
                    offer.value = o
                    Toast.makeText(app, "Couldn't add ${o.name}. Check your connection and try again.", Toast.LENGTH_LONG).show()
                }
            }
        }
    }
}
