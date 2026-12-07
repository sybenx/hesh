package cc.aaro.corduroy.core

/**
 * Lodging (contract 0.9.4): where the rider is staying, learned with no
 * setup. The phone's first good location of each local day, when it is
 * outside every resort's boundary plus buffer, is where it spent the night.
 */
object LodgingRules {
    /** [cur], or a new lodging at [fix] when it is the day's first good location outside every resort. */
    fun learn(cur: Lodging?, fix: Fix, today: String, resorts: List<ResortInfo>, tun: Tunables): Lodging? {
        if (cur?.date == today) return cur
        val acc = fix.acc ?: return cur
        if (!acc.isFinite() || acc > tun.lodgingRadiusM) return cur
        if (resorts.any { r -> r.pastEdgeM(fix.lat, fix.lon)?.let { it <= 0 } ?: false }) return cur
        return Lodging(fix.lat, fix.lon, today)
    }

    fun distanceM(l: Lodging, fix: Fix): Double = distanceM(l.lat, l.lon, fix.lat, fix.lon)

    /** Within lodging_radius_m of the lodging. */
    fun isBack(l: Lodging?, fix: Fix, tun: Tunables): Boolean = l != null && distanceM(l, fix) <= tun.lodgingRadiusM

    /** A session rode since the lodging was learned, so being there again means back for the day. */
    fun rode(l: Lodging?): Lodging? = l?.copy(rode = true)
}
