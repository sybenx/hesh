package cc.aaro.corduroy.core

import org.json.JSONArray
import org.json.JSONObject

/**
 * What on this phone gets in the way of recording a day (contract 0.9.29),
 * for `PUT /api/device/health`: organizers see it before anyone skis, not
 * after. Pure; the Android side feeds it the real settings.
 */
object PhoneHealth {
    data class Input(
        /** The phone's location setting. */
        val locationOn: Boolean,
        val fine: Boolean,
        val coarse: Boolean,
        /** "Allow all the time". */
        val background: Boolean,
        /** No battery optimization, and not restricted. */
        val keepRunning: Boolean,
        val notifications: Boolean,
        val autoTrack: Boolean,
    )

    /** The contract's `PhoneProblem` values, the worst first. One location problem at a time: the first one hides the rest. */
    fun problems(i: Input): List<String> = buildList {
        when {
            !i.locationOn -> add("location_off")
            !i.fine && !i.coarse -> add("no_permission")
            !i.fine -> add("approximate_location")
            !i.background -> add("only_while_open")
        }
        if (!i.keepRunning) add("background_limited")
        if (!i.notifications) add("notifications_off")
        if (!i.autoTrack) add("auto_off")
    }

    fun json(now: Long, appVersion: String, problems: List<String>): JSONObject = JSONObject()
        .put("t", now)
        .put("app_version", appVersion.take(40))
        .put("problems", JSONArray(problems))

    /** Sent when it changed since the last one that got through, else as often as the log. */
    fun due(sent: String, sentAt: Long, key: String, now: Long): Boolean =
        key != sent || now < sentAt || now - sentAt >= DeviceLogRules.EVERY_MS
}
