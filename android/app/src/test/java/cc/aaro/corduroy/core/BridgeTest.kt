package cc.aaro.corduroy.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.json.JSONObject

/** window.CorduroyApp: what the page may hand the app, and what the app tells You. */
class BridgeTest {

    @Test fun idsAreShortAndPlain() {
        assertEquals("4f0e9c2a-77aa-4b1e-9d0c-0123456789ab", Bridge.id(" 4f0e9c2a-77aa-4b1e-9d0c-0123456789ab "))
        assertEquals("vail_2", Bridge.id("vail_2"))
        assertNull(Bridge.id(null))
        assertNull(Bridge.id(""))
        assertNull(Bridge.id("a".repeat(65)))
        assertNull(Bridge.id("x'); alert(1); ('"))
        assertNull(Bridge.id("../../etc"))
    }

    @Test fun tokensLookLikeTheServers() {
        val t = "cdr_" + "A1b2-C3d4_".repeat(4) + "xyz"
        assertEquals(t, Bridge.token(t))
        assertNull(Bridge.token("short"))
        assertNull(Bridge.token("has space in the middle of it"))
        assertNull(Bridge.token("quote\"inside-the-token"))
        assertNull(Bridge.token("x".repeat(513)))
        assertNull(Bridge.token(null))
    }

    @Test fun yourDotIsWhereThePhoneIsNowOrNowhere() {
        val j = JSONObject(Bridge.place(40.76, -111.89, 5_000))
        assertEquals(40.76, j.getDouble("lat"), 0.0)
        assertEquals(-111.89, j.getDouble("lon"), 0.0)
        assertEquals("yesterday's place is not where you are", "", Bridge.place(39.62, -106.37, Bridge.PLACE_MAX_AGE_MS + 1))
        assertEquals("", Bridge.place(Double.NaN, 0.0, 0))
        assertEquals("", Bridge.place(91.0, 0.0, 0))
    }

    @Test fun flagsAreTheWordsTrueAndFalse() {
        assertEquals(true, Bridge.flag("true"))
        assertEquals(false, Bridge.flag("false"))
        assertEquals(true, Bridge.flag(" true "))
        assertNull("a string that isn't a flag changes nothing", Bridge.flag("yes"))
        assertNull(Bridge.flag(""))
        assertNull(Bridge.flag(null))
    }

    @Test fun shareTextIsSomethingButNotEverything() {
        assertEquals("Watch us ski: https://example.test/w/abc", Bridge.text("  Watch us ski: https://example.test/w/abc "))
        assertNull(Bridge.text("   "))
        assertNull(Bridge.text("x".repeat(2001)))
    }

    @Test fun chatAlertsOnlyOpenPathsOnTheServer() {
        assertEquals("/?chat=1", Bridge.path("/?chat=1"))
        assertEquals("/", Bridge.path("/"))
        assertNull("another site", Bridge.path("//evil.example/x"))
        assertNull(Bridge.path("https://evil.example/"))
        assertNull(Bridge.path("/\\evil.example"))
        assertNull(Bridge.path("/a b"))
        assertNull(Bridge.path("javascript:alert(1)"))
        assertNull(Bridge.path(null))
    }

    @Test fun appInfoHasEveryKey() {
        val o = Bridge.appInfo("0.4.0", 12, UpdateRules.Status.NEEDS_TAP, "0.4.1", photosAllowed = true, cellUpload = false, server = "https://ski.example", unsentPoints = 12, setAsidePoints = -1)
        assertEquals(1, o.getInt("v"))
        assertEquals("0.4.0", o.getString("version_name"))
        assertEquals(12L, o.getLong("version_code"))
        assertEquals("An update is ready. Tap to install.", o.getString("update_line"))
        assertTrue(o.getBoolean("update_needs_tap"))
        assertTrue(o.getBoolean("photos_allowed"))
        assertFalse(o.getBoolean("cell_upload"))
        assertEquals("https://ski.example", o.getString("server"))
        assertEquals(12, o.getInt("unsent_points"))
        assertEquals(0, o.getInt("set_aside_points"))

        assertEquals(true, o.getBoolean("pick_many"))
        val unknown = Bridge.appInfo("0.4.0", 12, UpdateRules.Status.UNKNOWN, null, false, true, "s", 0, 0)
        assertTrue("nothing known yet", unknown.isNull("update_line"))
        assertFalse(unknown.getBoolean("update_needs_tap"))
        val waiting = Bridge.appInfo("0.4.0", 12, UpdateRules.Status.WAITING_FOR_STOP, "0.4.1", false, true, "s", 0, 0)
        assertEquals("Updates to 0.4.1 when you stop recording", waiting.getString("update_line"))
        assertFalse("no em dashes", JSONObject(waiting.toString()).getString("update_line").contains('—'))
    }
}
