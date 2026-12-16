package cc.aaro.corduroy.tracker

import android.location.Location
import com.google.android.gms.location.CurrentLocationRequest
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.tasks.Task
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Behaves like GrapheneOS's location layer: asking again with the same
 * callback adds another request instead of replacing the first, and each
 * remove takes away one.
 */
private class StackingClient : LocationClient {
    val active = mutableListOf<Pair<LocationCallback, Long>>()

    override fun requestUpdates(req: LocationRequest, callback: LocationCallback) {
        active += callback to req.intervalMillis
    }

    override fun removeUpdates(callback: LocationCallback) {
        val i = active.indexOfFirst { it.first === callback }
        if (i >= 0) active.removeAt(i)
    }

    override fun current(req: CurrentLocationRequest): Task<Location> = throw UnsupportedOperationException()
}

class LocationEngineTest {
    @Test
    fun rateSwitchesLeaveOneRequestAndStopTurnsGpsOff() {
        val client = StackingClient()
        val gps = LocationEngine(client) {}

        gps.start(1_000)
        assertEquals(1, client.active.size)
        // Back and forth at the resort edge, as on the drive home.
        repeat(4) {
            gps.start(30_000)
            assertEquals(1, client.active.size)
            assertEquals(30_000L, client.active.single().second)
            gps.start(1_000)
            assertEquals(1, client.active.size)
            assertEquals(1_000L, client.active.single().second)
        }
        gps.start(1_000) // same rate: nothing new
        assertEquals(1, client.active.size)

        gps.stop()
        assertEquals(0, client.active.size)
        assertEquals(0L, gps.intervalMs)
    }
}
