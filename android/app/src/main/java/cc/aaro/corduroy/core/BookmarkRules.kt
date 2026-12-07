package cc.aaro.corduroy.core

import org.json.JSONObject
import java.time.Instant
import java.time.ZoneId

/**
 * Bookmarks (contract 0.9.13): the rider marks this moment, from the
 * Recording notification or the map. A bookmark is a `bookmark` event in the
 * same queue as jumps and state changes, so one tapped with no signal goes
 * up later. It carries no position: the server finds the place from the
 * rider's track at `t`.
 */
object BookmarkRules {
    /** The contract's `EventIn` for a bookmark: `id`, `t`, `type`, and `resort_id` when known. */
    fun event(id: String, t: Long, resortId: String?): JSONObject = JSONObject().apply {
        put("id", id)
        put("t", t)
        put("type", "bookmark")
        resortId?.let { put("resort_id", it) }
    }

    /** What `CorduroyApp.bookmark()` hands the map: `{"id":"<uuid>","t":<ms>}`. */
    fun reply(id: String, t: Long): String = JSONObject().put("id", id).put("t", t).toString()

    /**
     * The session resort to send with a bookmark at [now]: the one being
     * recorded at, or after a stop the one recorded at earlier that same
     * day. Otherwise none, and the server goes by the rider's trip.
     */
    fun resortFor(s: Session, now: Long, zone: ZoneId): String? = when {
        s.state.active -> s.resortId
        s.state == TrackerState.STOPPED && s.skiDate.isNotEmpty() &&
            s.skiDate == Instant.ofEpochMilli(now).atZone(zone).toLocalDate().toString() -> s.resortId
        else -> null
    }

    /** The Recording notification has a Bookmark button only while recording at a resort. */
    fun inNotification(s: Session, starting: Boolean): Boolean = !starting && s.state.active
}
