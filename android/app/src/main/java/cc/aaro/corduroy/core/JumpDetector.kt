package cc.aaro.corduroy.core

import kotlin.math.sqrt

/** Jump thresholds from the contract's tunables (0.3.3), so Android and iPhone agree. */
data class JumpParams(
    val freefallG: Double = 0.35,
    val contactG: Double = 0.6,
    val minAirtimeMs: Long = 250,
    val maxAirtimeMs: Long = 4000,
) {
    companion object {
        /** The detector reports airs down to the shorter of the two minimums; [jumpCounts] decides by speed. */
        fun from(t: Tunables) = JumpParams(t.jumpFreefallG, t.jumpContactG, minOf(t.jumpMinAirtimeMs, t.hopMinAirtimeMs), t.jumpMaxAirtimeMs)
    }
}

/**
 * Whether an air found by the detector is sent as a jump (contract 0.9.7).
 * Only while moving at `jump_min_speed_mps` or faster: a phone dropped in the
 * lift line is not a jump. Below `move_speed_mps` (hopping the board across
 * flat snow) airs from `hop_min_airtime_ms` count; faster, from
 * `jump_min_airtime_ms`. [speedMps] is null when there's no recent speed.
 */
fun jumpCounts(airtimeMs: Long, speedMps: Double?, t: Tunables): Boolean {
    if (speedMps == null || speedMps < t.jumpMinSpeedMps) return false
    val min = if (speedMps < t.moveSpeedMps) t.hopMinAirtimeMs else t.jumpMinAirtimeMs
    return airtimeMs >= min && airtimeMs <= t.jumpMaxAirtimeMs
}

/**
 * Finds jumps in accelerometer samples. In the air, rider and phone fall
 * together, so the phone feels almost no acceleration: below
 * `jump_freefall_g` is free fall. It ends when the magnitude is back above
 * `jump_contact_g` for [CONTACT_MS]; the airtime runs from the first free-fall
 * sample to the start of that contact. Airtime under `jump_min_airtime_ms` is
 * not a jump, over `jump_max_airtime_ms` is a dropped phone. The caller only
 * feeds samples while Riding and moving at `move_speed_mps` or faster. Raw
 * samples are never stored or sent.
 */
class JumpDetector(
    private val params: () -> JumpParams = { JumpParams() },
    private val onJump: (takeoffMs: Long, airtimeMs: Long) -> Unit,
) {
    companion object {
        const val G = 9.80665

        /** How long the magnitude must stay above contact to count as landed (contract: 60 ms). */
        const val CONTACT_MS = 60L
    }

    private var fallStart = -1L
    private var contactStart = -1L

    /** One sample: wall-clock ms and acceleration in m/s^2 (gravity included). */
    fun onSample(tMs: Long, x: Float, y: Float, z: Float) {
        val p = params()
        val g = sqrt((x * x + y * y + z * z).toDouble()) / G
        if (fallStart < 0) {
            if (g < p.freefallG) {
                fallStart = tMs
                contactStart = -1
            }
            return
        }
        if (g <= p.contactG) {
            contactStart = -1 // still in the air (a blip above free fall, or free fall itself)
            return
        }
        if (contactStart < 0) contactStart = tMs
        if (tMs - contactStart < CONTACT_MS) return
        val air = contactStart - fallStart
        val takeoff = fallStart
        reset()
        if (air in p.minAirtimeMs..p.maxAirtimeMs) onJump(takeoff, air)
    }

    fun reset() {
        fallStart = -1
        contactStart = -1
    }
}
