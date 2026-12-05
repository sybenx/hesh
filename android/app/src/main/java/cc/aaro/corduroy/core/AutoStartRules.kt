package cc.aaro.corduroy.core

import java.time.Instant

/**
 * Auto start all day (contract 0.9.1): which resort's auto start geofence a
 * spot is in, and whether an auto start there may go ahead now. Pure, so the
 * hours rule is unit tested; [cc.aaro.corduroy.tracker.AutoTrack] acts on it.
 */
object AutoStartRules {
    /**
     * The resort whose auto start circle (the one its geofence draws:
     * boundary plus buffer, widened by auto_start_margin_m) holds the spot,
     * the nearest center first. Null when none does.
     */
    fun near(cfg: TrackerConfig, lat: Double, lon: Double): ResortInfo? =
        cfg.resorts.mapNotNull { r ->
            val (clat, clon, radius) = r.area?.enclosingCircle() ?: return@mapNotNull null
            val d = distanceM(lat, lon, clat, clon)
            if (d <= radius + r.bufferM + cfg.tunables.autoStartMarginM) r to d else null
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
