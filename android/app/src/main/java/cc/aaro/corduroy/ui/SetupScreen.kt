package cc.aaro.corduroy.ui

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.LifecycleResumeEffect
import cc.aaro.corduroy.log.DebugLog
import cc.aaro.corduroy.media.MediaWatcher
import cc.aaro.corduroy.tracker.Health
import cc.aaro.corduroy.tracker.PhoneChecks
import cc.aaro.corduroy.tracker.TrackerService

/**
 * Why Setup is showing. [welcome]: right after joining ("You're in").
 * [pendingStart]: Start skiing (or Start anyway, [anyway]) was tapped without
 * location access; recording starts the moment it is allowed.
 */
data class SetupRequest(val welcome: Boolean, val pendingStart: Boolean = false, val anyway: Boolean = false)

/** Design system colors this screen uses (tokens.json). */
private val Page = Color(0xFFF4F5F7)
private val InkText = Color(0xFF1B1F26)
private val BodyInk = Color(0xFF3B424D)
private val Muted = Color(0xFF687080)
private val Line = Color(0x14141A24)
private val Green = Color(0xFF16833D)
private val GreenTint = Color(0x1A16833D)

/** Faster than anyone answers a question: Android didn't ask, it answered for them. */
private const val NO_QUESTION_MS = 500L

private data class Rows(val location: Boolean, val notifications: Boolean, val keepRunning: Boolean, val photos: Boolean) {
    /** Rows recording all day depends on that are still missing. */
    val required get() = listOf(location, notifications, keepRunning).count { !it }
}

private fun rows(c: Context) = Rows(SetupChecks.location(c), SetupChecks.notifications(c), SetupChecks.keepRunning(c), SetupChecks.photos(c))

/**
 * Android's permission question, or the app's settings page once Android
 * won't ask any more (denied twice): then the answer comes back at once.
 */
class PermissionAsk internal constructor(private val context: Context) {
    private class Ask(val granted: () -> Boolean, val settings: Intent, val then: () -> Unit)

    internal var launcher: ActivityResultLauncher<Array<String>>? = null
    private var pending: Ask? = null
    private var askedAt = 0L

    /** Asks for [permissions]; [granted] reads the answer back from the phone, [then] runs either way. */
    fun ask(permissions: Array<String>, granted: () -> Boolean, settings: Intent, then: () -> Unit) {
        pending = Ask(granted, settings, then)
        askedAt = SystemClock.elapsedRealtime()
        val l = launcher
        if (l == null || runCatching { l.launch(permissions) }.isFailure) {
            pending = null
            openSettings(context, settings)
        }
    }

    internal fun answered() {
        val a = pending ?: return
        pending = null
        if (!a.granted() && SystemClock.elapsedRealtime() - askedAt < NO_QUESTION_MS) openSettings(context, a.settings)
        a.then()
    }
}

@Composable
fun rememberPermissionAsk(): PermissionAsk {
    val context = LocalContext.current
    val asker = remember { PermissionAsk(context) }
    asker.launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { asker.answered() }
    return asker
}

/** A page of the phone's settings; a phone without it gets a line in the log. */
fun openSettings(context: Context, i: Intent) {
    runCatching { context.startActivity(i) }.onFailure { DebugLog.log("Couldn't open ${i.action}: ${it.javaClass.simpleName}") }
}

/** The app's page in the phone's settings (permissions, battery). */
fun appDetailsIntent(context: Context) = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))

/** Photo access (Setup's row and the map's allowPhotos()); a running tracker starts counting photos at once. */
fun askForPhotos(context: Context, asker: PermissionAsk, then: () -> Unit = {}) {
    if (SetupChecks.photos(context)) return then()
    asker.ask(MediaWatcher.permissions(), { SetupChecks.photos(context) }, appDetailsIntent(context)) {
        if (SetupChecks.photos(context)) {
            DebugLog.log("Photos allowed")
            if (TrackerService.instance != null) TrackerService.send(context, TrackerService.ACTION_RESUME)
        }
        then()
    }
}

/**
 * The one native screen: the one-time permissions, one Allow per row
 * (canvas "Setup"). Shown after joining and whenever the map asks
 * (openSetup, or Start without location access).
 */
@SuppressLint("BatteryLife")
@Composable
fun SetupScreen(request: SetupRequest, name: String?, onStart: () -> Unit, onDone: () -> Unit) {
    val context = LocalContext.current
    var r by remember { mutableStateOf(rows(context)) }
    var startPending by remember { mutableStateOf(request.pendingStart) }

    fun refresh() {
        r = rows(context)
        // Start skiing was waiting for location access: go now, while the app is on screen.
        if (startPending && Health.hasLocation(context)) {
            startPending = false
            onStart()
        }
    }

    fun close() {
        if (startPending && !Health.hasLocation(context)) {
            Toast.makeText(context, "Hesh needs your location to record your runs.", Toast.LENGTH_LONG).show()
        }
        onDone()
    }

    LifecycleResumeEffect(Unit) {
        refresh()
        onPauseOrDispose { }
    }
    BackHandler { close() }

    val appDetails = remember { appDetailsIntent(context) }
    val notificationSettings = remember {
        Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
    }
    val asker = rememberPermissionAsk()
    val battery = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { refresh() }

    fun askBackground() {
        if (Build.VERSION.SDK_INT < 29) return refresh()
        // Android 11 and later answer this on the app's location page ("Allow all the time").
        asker.ask(arrayOf(Manifest.permission.ACCESS_BACKGROUND_LOCATION), { Health.hasBackground(context) }, appDetails) { refresh() }
    }

    fun allowLocation() {
        if (!Health.hasLocation(context)) {
            val fine = arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)
            asker.ask(fine, { Health.hasLocation(context) }, appDetails) {
                refresh() // a waiting Start goes now, before the next question leaves the app
                if (Health.hasLocation(context) && !Health.hasBackground(context)) askBackground()
            }
        } else {
            askBackground()
        }
    }

    fun allowNotifications() {
        if (Build.VERSION.SDK_INT >= 33 && !Health.hasNotifications(context)) {
            asker.ask(arrayOf(Manifest.permission.POST_NOTIFICATIONS), { SetupChecks.notifications(context) }, notificationSettings) { refresh() }
        } else {
            openSettings(context, notificationSettings) // turned off in the phone's settings: only there can they come back on
        }
    }

    fun allowKeepRunning() {
        if (!Health.batteryExempt(context)) {
            val ask = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${context.packageName}"))
            runCatching { battery.launch(ask) }.onFailure { openSettings(context, Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) }
        } else if (PhoneChecks.backgroundRestricted(context)) {
            openSettings(context, appDetails) // battery usage set to Restricted for Hesh
        }
    }

    fun allowPhotos() = askForPhotos(context, asker) { refresh() }

    Column(
        Modifier
            .fillMaxSize()
            .blockTouches()
            .background(Page)
            .windowInsetsPadding(WindowInsets.systemBars)
            .padding(horizontal = 24.dp),
    ) {
        Column(
            Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(top = 28.dp),
            verticalArrangement = Arrangement.spacedBy(18.dp),
        ) {
            Column {
                val title = when {
                    !request.welcome -> "Finish setting up"
                    name.isNullOrBlank() -> "You're in"
                    else -> "You're in, ${name.trim()}"
                }
                Text(title, color = InkText, fontSize = 26.sp, fontWeight = FontWeight.Bold, letterSpacing = (-0.02).em, lineHeight = 30.sp)
                Spacer(Modifier.height(8.dp))
                Text(lead(r.required), color = BodyInk, fontSize = 16.sp, lineHeight = 23.sp)
            }
            Column {
                SetupRow(
                    "Location, all the time",
                    // Android's own page opens next and doesn't say which choice Hesh needs.
                    if (!r.location && Health.hasLocation(context)) "Choose \"Allow all the time\" so your day records by itself."
                    else "So your dot keeps moving with the phone in your pocket.",
                    r.location, ::allowLocation)
                SetupRow("Notifications", "Group messages wait until you stop, so your pocket stays quiet on a run.", r.notifications, ::allowNotifications)
                SetupRow("Keep running in the background", "So the phone doesn't pause Hesh halfway down a run.", r.keepRunning, ::allowKeepRunning)
                SetupRow("Photos you take while skiing", "They show up on the map where you took them.", r.photos, ::allowPhotos)
            }
        }
        Column(Modifier.padding(top = 18.dp, bottom = 24.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Box(
                Modifier
                    .fillMaxWidth()
                    .height(54.dp)
                    .clip(RoundedCornerShape(14.dp))
                    .background(InkText)
                    .clickable(role = Role.Button, onClick = ::close),
                contentAlignment = Alignment.Center,
            ) { Text("Open the map", color = Color.White, fontSize = 17.sp, fontWeight = FontWeight(650)) }
            if (r.required > 0) { // Settings offers Finish setting up only then; photos alone are extra
                Text("You can finish this later in Settings (tap your picture on the map).", color = Muted, fontSize = 13.5.sp, textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth())
            }
        }
    }
}

/** "Three taps now, and Hesh runs all day on its own..." with the real count. */
private fun lead(required: Int): String {
    val rest = "Hesh runs all day on its own. It starts by itself when you reach the mountain."
    if (required <= 0) return rest
    val n = listOf("One", "Two", "Three").getOrElse(required - 1) { required.toString() }
    return "$n ${if (required == 1) "tap" else "taps"} now, and $rest"
}

@Composable
private fun SetupRow(title: String, text: String, allowed: Boolean, onAllow: () -> Unit) {
    Row(Modifier.fillMaxWidth().padding(vertical = 14.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(title, color = InkText, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            Spacer(Modifier.height(2.dp))
            Text(text, color = Muted, fontSize = 13.5.sp, lineHeight = 18.sp)
        }
        Spacer(Modifier.size(14.dp))
        if (allowed) {
            Box(
                Modifier.size(28.dp).background(GreenTint, CircleShape).semantics { contentDescription = "Allowed" },
                contentAlignment = Alignment.Center,
            ) { Check() }
        } else {
            Box(
                Modifier
                    .minimumInteractiveComponentSize()
                    .clip(RoundedCornerShape(999.dp))
                    .background(InkText)
                    .clickable(onClickLabel = "Allow $title", role = Role.Button, onClick = onAllow)
                    .padding(horizontal = 14.dp, vertical = 8.dp),
            ) { Text("Allow", color = Color.White, fontSize = 14.sp, fontWeight = FontWeight(650)) }
        }
    }
    Box(Modifier.fillMaxWidth().height(1.dp).background(Line))
}

/** The design's check: M5 12.5l4.5 4.5L19 7.5 on a 24 grid, 2.4 stroke. */
@Composable
private fun Check() {
    Canvas(Modifier.size(18.dp)) {
        val u = size.width / 24f
        val p = Path().apply {
            moveTo(5f * u, 12.5f * u)
            lineTo(9.5f * u, 17f * u)
            lineTo(19f * u, 7.5f * u)
        }
        drawPath(p, Green, style = Stroke(width = 2.4f * u, cap = StrokeCap.Round, join = StrokeJoin.Round))
    }
}
