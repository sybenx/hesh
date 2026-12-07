package cc.aaro.corduroy.ui

import android.os.Bundle
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import cc.aaro.corduroy.BuildConfig
import cc.aaro.corduroy.core.Json
import cc.aaro.corduroy.data.Api
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.log.DebugLog
import cc.aaro.corduroy.tracker.Health
import cc.aaro.corduroy.tracker.StatusHub
import cc.aaro.corduroy.tracker.TrackerService
import cc.aaro.corduroy.update.Updater
import cc.aaro.corduroy.upload.Uploads
import kotlinx.coroutines.flow.MutableStateFlow
import kotlin.concurrent.thread

/**
 * The only activity. It opens straight to the web map (which also holds
 * joining and You); the one native screen is Setup, over the map.
 */
class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        // Light bars over light pages, like the map.
        val clear = android.graphics.Color.TRANSPARENT
        enableEdgeToEdge(statusBarStyle = SystemBarStyle.light(clear, clear), navigationBarStyle = SystemBarStyle.light(clear, clear))
        super.onCreate(savedInstanceState)
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        takeTestServer(intent)
        takeMapPath(intent)
        takeLink(intent)
        setContent { CorduroyTheme { App() } }
        Updater.start(this)
        takeInstall(intent)
    }

    override fun onNewIntent(intent: android.content.Intent) {
        super.onNewIntent(intent)
        takeMapPath(intent)
        takeLink(intent)
        takeInstall(intent)
    }

    /**
     * Test builds only: `adb shell am start -S -n cc.aaro.corduroy/.ui.MainActivity --es server http://10.0.2.2:7490`
     * points the app at another server (the old Join screen's Server field).
     */
    private fun takeTestServer(i: android.content.Intent?) {
        if (!BuildConfig.DEBUG) return
        val s = i?.getStringExtra("server")?.trim()?.takeIf { it.startsWith("http://") || it.startsWith("https://") } ?: return
        Prefs(this).server = s
        DebugLog.log("Server set to $s (test build)")
    }

    /** "An update is ready. Tap to install." was tapped. */
    private fun takeInstall(i: android.content.Intent?) {
        if (i?.action != Updater.ACTION_INSTALL) return
        i.action = null
        Updater.onTap(this)
    }

    override fun onStop() {
        super.onStop()
        // The only screen is gone (not a rotation): a waiting update can go in now.
        if (!isChangingConfigurations) Updater.onLeftScreen(this)
    }

    /** Every screen this app opens (pickers, Settings, share, links) passes here. */
    @Suppress("OVERRIDE_DEPRECATION", "DEPRECATION")
    override fun startActivityForResult(intent: android.content.Intent, requestCode: Int, options: Bundle?) {
        Updater.ownLaunchAt = android.os.SystemClock.elapsedRealtime()
        super.startActivityForResult(intent, requestCode, options)
    }

    override fun onPause() {
        Updater.foreground = false
        super.onPause()
    }

    /** A chat alert was tapped: open the map where it points. */
    private fun takeMapPath(i: android.content.Intent?) {
        i?.getStringExtra(cc.aaro.corduroy.tracker.Notifications.EXTRA_MAP_PATH)?.let { ConfigHub.mapPath.value = it }
    }

    /** Scan to sign in: a joined phone opens the approve page in its map; otherwise the app just opens. */
    private fun takeLink(i: android.content.Intent?) {
        val path = cc.aaro.corduroy.core.Bridge.linkPath(i?.dataString) ?: return
        if (Prefs(this).joined) ConfigHub.mapPath.value = path
    }

    override fun onResume() {
        super.onResume()
        Updater.onResume(this)
        val prefs = Prefs(this)
        if (!prefs.joined) return
        Uploads.schedulePeriodic(this)
        Uploads.kickMedia(this)
        cc.aaro.corduroy.push.Push.register(this)
        cc.aaro.corduroy.tracker.WatchdogWorker.schedule(this)
        // Auto start (contract 0.8.6): geofences around every resort, kept in step.
        cc.aaro.corduroy.tracker.AutoTrack.schedule(this)
        cc.aaro.corduroy.tracker.AutoTrack.sync(this, fromOpen = true)
        // And without waiting for a geofence (0.4.8): near a resort within the hours, start now;
        // the same check runs every 15 minutes, and the log goes to the server at most every 30.
        cc.aaro.corduroy.tracker.AutoCheckRunner.schedule(this)
        cc.aaro.corduroy.tracker.AutoCheckRunner.fromOpen(this)
        // A day that was cut short by the phone (killed, rebooted, permission back)
        // picks up again the moment the app is opened.
        val s = prefs.session()
        if (s.state.running && TrackerService.instance == null && Health.hasLocation(this)) {
            DebugLog.log("App opened with tracking interrupted: resuming")
            runCatching { TrackerService.send(this, TrackerService.ACTION_RESUME) }
        }
        if (StatusHub.session.value == null) StatusHub.session.value = s
        if (ConfigHub.riderName.value == null) ConfigHub.riderName.value = prefs.riderName
        ConfigHub.refresh(prefs)
        // At a ski area with no resort yet (contract 0.9.0): offer to track there.
        TrackHere.check(this)
    }
}

object ConfigHub {
    val version = MutableStateFlow(0)

    /** Where a tapped chat alert wants the map to open. */
    val mapPath = MutableStateFlow<String?>(null)

    /** The rider's name, for Setup's "You're in, ..." (it arrives a moment after joining). */
    val riderName = MutableStateFlow<String?>(null)

    /** Fetch the tracker settings (resorts, their pages, tunables); at most once a minute unless [now]. */
    fun refresh(prefs: Prefs, now: Boolean = false) {
        val token = prefs.token ?: return
        if (!now && System.currentTimeMillis() - prefs.configAt < 60_000) return
        thread(name = "config") {
            try {
                val r = Api(prefs.server, token).trackerConfig(10_000)
                if (r.ok) {
                    val cfg = Json.parseConfig(r.body)
                    // While tracking or waiting, never let an unusable config replace the day's on disk.
                    if (cc.aaro.corduroy.core.ConfigRules.mayPersist(prefs.session().state.running, cfg)) {
                        prefs.configJson = r.body
                        version.value++
                        // With the app on screen, keep "already inside counts as entering": a plain sync here
                        // replaced the app-open one a second later and its first trigger never came (0.4.8).
                        cc.aaro.corduroy.tracker.AutoTrack.sync(prefs.appContext, fromOpen = cc.aaro.corduroy.update.Updater.foreground)
                    } else {
                        DebugLog.log("New settings have no usable trip or area; keeping today's")
                    }
                    // A tracker that is running (waiting for a resort added today, say) takes them now.
                    TrackerService.takeConfig(cfg)
                } else if (r.code == 401) {
                    DebugLog.log("Server no longer knows this phone (401)")
                    prefs.needsJoin = true
                }
            } catch (e: Exception) {
                DebugLog.log("Config refresh failed: ${Api.problem(e)}")
            }
        }
    }
}

/** The map, with Setup and "Runs and lifts" over it when asked for. */
@Composable
fun App() {
    val context = LocalContext.current
    var setup by remember { mutableStateOf<SetupRequest?>(null) }
    var statusFor by remember { mutableStateOf<String?>(null) }
    val name by ConfigHub.riderName.collectAsState()
    Box(Modifier.fillMaxSize()) {
        MapScreen(
            onOpenSetup = { req ->
                statusFor = null
                // A Start waiting on Setup stays waiting when Setup is asked for again.
                setup = setup?.takeIf { it.pendingStart && !req.pendingStart }?.copy(welcome = req.welcome) ?: req
            },
            onOpenStatus = { id -> statusFor = id },
        )
        setup?.let { req ->
            key(req) {
                SetupScreen(req, name, onStart = { startTracker(context, req.anyway) }, onDone = { setup = null })
            }
        }
        statusFor?.let { id ->
            key(id) { StatusScreen(resortId = id, onClose = { statusFor = null }) }
        }
    }
}

/** Light only, in the design system's colors (the web map has no dark look either). */
@Composable
fun CorduroyTheme(content: @Composable () -> Unit) {
    val scheme = lightColorScheme(
        primary = Color(0xFF1B1F26),
        onPrimary = Color.White,
        background = Color(0xFFF4F5F7),
        surface = Color(0xFFFFFFFF),
        surfaceVariant = Color(0xFFEEF0F3),
        onSurface = Color(0xFF1B1F26),
        onSurfaceVariant = Color(0xFF687080),
        outline = Color(0x29141A24),
        error = Color(0xFFD8333A),
        // Plain white and gray, never Material's default tints (dialogs use surfaceContainerHigh).
        primaryContainer = Color(0xFFEEF0F3),
        onPrimaryContainer = Color(0xFF1B1F26),
        secondary = Color(0xFF3B424D),
        onSecondary = Color.White,
        secondaryContainer = Color(0xFFEEF0F3),
        onSecondaryContainer = Color(0xFF1B1F26),
        surfaceTint = Color.Transparent,
        surfaceContainerLowest = Color.White,
        surfaceContainerLow = Color.White,
        surfaceContainer = Color.White,
        surfaceContainerHigh = Color.White,
        surfaceContainerHighest = Color(0xFFEEF0F3),
    )
    MaterialTheme(colorScheme = scheme, content = content)
}

/** A screen over the map takes every touch, so none reaches the map underneath. */
fun Modifier.blockTouches(): Modifier = pointerInput(Unit) {
    awaitPointerEventScope {
        while (true) awaitPointerEvent()
    }
}
