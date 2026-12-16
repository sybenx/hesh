package cc.aaro.corduroy.core

import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime

/**
 * Auto start all day (contract 0.9.1): which resort's auto start geofence a
 * spot is in, and whether an auto start there may go ahead now. Pure, so the
 * hours rule is unit tested; [cc.aaro.corduroy.tracker.AutoTrack] acts on it.
 */
object AutoStartRules {
    /**
     * The resort whose auto start circle (the one its geofence draws:
     * boundary plus buffer, widened by auto_start_margin_m) holds the spot,
     * the nearest center first. Null when none does. [slackM] widens every
     * circle (a fix's error, so null means clear of them all).
     */
    fun near(cfg: TrackerConfig, lat: Double, lon: Double, slackM: Double = 0.0): ResortInfo? =
        cfg.resorts.mapNotNull { r ->
            val (clat, clon, radius) = r.area?.enclosingCircle() ?: return@mapNotNull null
            val d = distanceM(lat, lon, clat, clon)
            if (d <= radius + r.bufferM + cfg.tunables.autoStartMarginM + slackM) r to d else null
        }.minByOrNull { it.second }?.first

    /**
     * From auto_start_from_min on the resort's clock until its lifts close,
     * today. A resort whose zone or closing time can't be read holds nothing
     * back (the tracker's own rules still apply).
     */
    fun inHours(r: ResortInfo, now: Long, tun: Tunables): Boolean {
        val zone = DayRules.zone(r.timezone) ?: return true
        val close = DayRules.close(r.liftsClose) ?: return true
        val local = Instant.ofEpochMilli(now).atZone(zone)
        val min = local.hour * 60 + local.minute
        return min >= tun.autoStartFromMin && now < DayRules.dayOverAt(local.toLocalDate(), close, zone, 0)
    }
}

/** What the phone knows when it checks whether to start on its own (0.4.8): on app open and every 15 minutes. */
data class AutoCheckInput(
    val joined: Boolean,
    val autoTrack: Boolean,
    /** Precise location allowed. */
    val fine: Boolean,
    /** "Allow all the time". */
    val background: Boolean,
    /** The app is on screen: Android lets a location service start from here without "all the time". */
    val foreground: Boolean,
    val sdk: Int,
    /** The tracker is recording or waiting already. */
    val running: Boolean,
    /** Stopped by hand today. */
    val quietToday: Boolean,
    val lat: Double?,
    val lon: Double?,
    val now: Long,
    val config: TrackerConfig?,
)

sealed class AutoCheck {
    /** Not joined, or auto start turned off: nothing to do. */
    data object Off : AutoCheck()

    /** No precise location access: the rider has to allow it. */
    data object NoLocation : AutoCheck()

    data object Running : AutoCheck()

    data object Quiet : AutoCheck()

    /** No settings yet, or no position to be had. */
    data object Unknown : AutoCheck()

    data object NotNear : AutoCheck()

    /** Near, before the hours: start once the phone heads out (the spot rule) or the hours begin. */
    data class Held(val resort: ResortInfo) : AutoCheck()

    /** Start now, the same way a geofence entry does. [askAllTheTime]: also tell the rider to set "Allow all the time". */
    data class Start(val resort: ResortInfo, val askAllTheTime: Boolean) : AutoCheck()

    /** Near and within the hours, but Android won't let it start from the background without "Allow all the time". */
    data class NeedsAllTheTime(val resort: ResortInfo) : AutoCheck()

    /**
     * No position, because without "Allow all the time" Android gives none in
     * the background: the phone can't tell it is at a resort, so it would never
     * start, and never say why (all week at Vail, December 2026).
     */
    data object BlindWithoutAllTheTime : AutoCheck()
}

/**
 * Auto start without geofence events (0.4.8). Geofences proved unreliable
 * (removed without "all the time", their first trigger lost when they are put
 * back), so the app also looks for itself: same circle, same hours, same
 * quiet-after-stop rule as a geofence entry.
 */
object AutoCheckRules {
    fun decide(i: AutoCheckInput): AutoCheck {
        if (!i.joined || !i.autoTrack) return AutoCheck.Off
        if (!i.fine) return AutoCheck.NoLocation
        if (i.running) return AutoCheck.Running
        if (i.quietToday) return AutoCheck.Quiet
        val cfg = i.config ?: return AutoCheck.Unknown
        if (i.lat == null || i.lon == null) {
            return if (!i.foreground && !i.background) AutoCheck.BlindWithoutAllTheTime else AutoCheck.Unknown
        }
        val r = AutoStartRules.near(cfg, i.lat, i.lon) ?: return AutoCheck.NotNear
        if (!AutoStartRules.inHours(r, i.now, cfg.tunables)) return AutoCheck.Held(r)
        if (!i.foreground && Preflight.backgroundBlocker(i.fine, true, i.background, i.sdk) != null) return AutoCheck.NeedsAllTheTime(r)
        return AutoCheck.Start(r, askAllTheTime = !i.background)
    }

    /** A cached position this old or older is not trusted: ask for a fresh rough one (never GPS kept on). */
    fun positionStale(fixAt: Long?, now: Long, tun: Tunables): Boolean =
        fixAt == null || now - fixAt > tun.staleAfterS * 1000L

    /** A notice the rider gets at most once a day: true when today's has not been shown yet. */
    fun noticeDue(shownOn: String, today: String): Boolean = shownOn != today

    /** Where the phone is isn't known, so it may be nowhere near a mountain: at most once a week, in the daytime. */
    const val BLIND_EVERY_DAYS = 7L

    fun blindNoticeDue(shownOn: String, now: LocalDateTime): Boolean {
        if (now.hour !in 8..20) return false
        val last = runCatching { LocalDate.parse(shownOn) }.getOrNull() ?: return true
        return last > now.toLocalDate() || last.plusDays(BLIND_EVERY_DAYS) <= now.toLocalDate()
    }
}

/** The phone's log for the server (contract 0.9.12, POST /api/device/log). */
object DeviceLogRules {
    /** The contract's limit, bytes. */
    const val MAX_BYTES = 512 * 1024

    /** Sent on app open and from the 15-minute check at most this often; a fault sends at once. */
    const val EVERY_MS = 30 * 60_000L

    /** A fault sends right away, but not more than this often (a fault that comes and goes). */
    const val FAULT_EVERY_MS = 2 * 60_000L

    fun due(lastSentAt: Long, now: Long, fault: Boolean): Boolean =
        now < lastSentAt || now - lastSentAt >= (if (fault) FAULT_EVERY_MS else EVERY_MS)

    /**
     * The header and as much of the log's end as fits in [maxBytes] (UTF-8),
     * starting at a whole line.
     */
    fun body(header: String, log: String, maxBytes: Int = MAX_BYTES): String {
        val head = header.toByteArray(Charsets.UTF_8)
        val room = maxBytes - head.size
        if (room <= 0) return ""
        val bytes = log.toByteArray(Charsets.UTF_8)
        if (bytes.size <= room) return header + log
        val cut = bytes.size - room
        // Start at the next whole line; a log of one huge line keeps its tail from a whole character.
        val nl = (cut until bytes.size).firstOrNull { bytes[it] == '\n'.code.toByte() }
        var start = if (nl != null) nl + 1 else cut
        while (start < bytes.size && (bytes[start].toInt() and 0xC0) == 0x80) start++
        return header + String(bytes, start, bytes.size - start, Charsets.UTF_8)
    }
}
