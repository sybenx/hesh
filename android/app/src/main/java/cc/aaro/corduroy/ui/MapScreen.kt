package cc.aaro.corduroy.ui

import android.annotation.SuppressLint
import android.app.Activity
import android.app.DownloadManager
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.MediaStore
import android.provider.Settings
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.FileProvider
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import cc.aaro.corduroy.BuildConfig
import cc.aaro.corduroy.core.BookmarkRules
import cc.aaro.corduroy.core.Bridge
import cc.aaro.corduroy.core.LeaveRules
import cc.aaro.corduroy.core.PageLoad
import cc.aaro.corduroy.core.TrackerState
import cc.aaro.corduroy.data.Api
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.data.TrackDb
import cc.aaro.corduroy.log.DebugLog
import cc.aaro.corduroy.push.Push
import cc.aaro.corduroy.tracker.AutoTrack
import cc.aaro.corduroy.tracker.Bookmarks
import cc.aaro.corduroy.tracker.Health
import cc.aaro.corduroy.tracker.StatusHub
import cc.aaro.corduroy.tracker.TrackerService
import cc.aaro.corduroy.update.Updater
import cc.aaro.corduroy.upload.Uploads
import com.google.android.gms.location.CurrentLocationRequest
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import com.google.android.gms.tasks.Tasks
import java.io.File
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject

/** The token the page should hold: the rider's, unless the server stopped taking it (needs a new join). */
private fun pageToken(prefs: Prefs): String? = prefs.token?.takeIf { !prefs.needsJoin }

/** What the page was last told, so it hears only changes (and everything again after each load). */
private class Told {
    /** The page on the screen is ours and has loaded. */
    var ready = false
    var tokenSent = false
    var token: String? = null
    var state: String? = null
    /** The next load is the root after signing out: no Back into the old rider's pages. */
    var clearHistory = false
    /** The page now ending its load is an error page, not ours. */
    var loadFailed = false

    fun reset() {
        tokenSent = false
        state = null
    }
}

/**
 * The app's screen: the server's web map, full screen, at the site root. It
 * draws everything (joining, the map, recording states, You); the app adds
 * `window.CorduroyApp` (see [AppBridge]) and keeps the page told about the
 * rider's token and the recording state. Save buttons download through the
 * phone's Downloads; links to other sites open in the browser.
 */
@SuppressLint("SetJavaScriptEnabled")
@Composable
fun MapScreen(onOpenSetup: (SetupRequest) -> Unit, onOpenStatus: (String) -> Unit) {
    val context = LocalContext.current
    val app = context.applicationContext
    val prefs = remember { Prefs(context) }
    val base = remember { prefs.server.trimEnd('/') }
    val host = remember { Uri.parse(base).host }
    val showSetup by rememberUpdatedState(onOpenSetup)
    val showStatus by rememberUpdatedState(onOpenStatus)
    val scope = rememberCoroutineScope()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var web by remember { mutableStateOf<WebView?>(null) }
    val told = remember { Told() }
    val page = remember { PageLoad() }
    // The map can't be fetched: a screen that says so instead of a blank page.
    var noMap by remember { mutableStateOf(false) }
    var signOutAsk by remember { mutableStateOf<LeaveRules.Warning?>(null) }
    var signingOut by remember { mutableStateOf(false) }
    val asker = rememberPermissionAsk()

    // The web map's file inputs (profile picture, "Add watch file") open Android's picker.
    val pendingFiles = remember { arrayOfNulls<ValueCallback<Array<Uri>>>(1) }
    val captured = remember { arrayOfNulls<Uri>(1) }
    val fileLauncher = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
        val callback = pendingFiles[0] ?: return@rememberLauncherForActivityResult
        pendingFiles[0] = null
        var uris = pickedFiles(res.resultCode, res.data)
        if (uris == null && res.resultCode == Activity.RESULT_OK) uris = captured[0]?.let { arrayOf(it) }
        callback.onReceiveValue(uris)
    }

    /** Tells the page what changed: the token first (it may decide what shows), then the recording state. */
    suspend fun tell(w: WebView) {
        if (!told.ready) return
        val token = pageToken(prefs)
        if (!told.tokenSent || told.token != token) {
            told.token = token
            told.tokenSent = true
            val js = if (token != null) "c.setToken && c.setToken(${JSONObject.quote(token)})" else "c.clearToken && c.clearToken()"
            w.evaluateJavascript("(function(){var c=window.Corduroy;if(c){$js;}})()", null)
        }
        val state = withContext(Dispatchers.IO) { trackerUiJson(app, prefs) }
        if (!told.ready || state == told.state) return
        told.state = state
        w.evaluateJavascript(
            "(function(){var c=window.Corduroy;if(c&&c.onTrackerState)c.onTrackerState(${JSONObject.quote(state)});})()",
            null,
        )
    }

    fun open(w: WebView, url: String) {
        page.asked(url, SystemClock.elapsedRealtime())
        w.loadUrl(url)
    }

    /** The page again. A server's own error page already sits at the same address, where loading it again would do nothing. */
    fun openAgain(w: WebView, url: String) {
        page.asked(url, SystemClock.elapsedRealtime())
        if (w.url?.substringBefore('#') == url.substringBefore('#')) w.reload() else w.loadUrl(url)
    }

    fun signOutNow() {
        if (signingOut) return
        signingOut = true
        scope.launch {
            val s = StatusHub.session.value ?: prefs.session()
            if (s.state.running || StatusHub.starting.value || TrackerService.instance != null) {
                runCatching { TrackerService.send(context, TrackerService.ACTION_STOP) }
                // The stop is saved and sent while the rider is still signed in.
                withTimeoutOrNull(5_000) { while (TrackerService.instance != null) delay(100) }
            }
            leaveGroup(context, prefs)
            AutoTrack.sync(context) // signed out: no geofences
            web?.let { w ->
                told.clearHistory = true
                tell(w) // clearToken
                open(w, "$base/") // from our own page (the bridge acts only there), so still ours
            }
            signingOut = false
        }
    }

    val actions = remember {
        object : AppBridge.Actions {
            override fun start(anyway: Boolean) {
                if (!Health.hasLocation(context)) {
                    showSetup(SetupRequest(welcome = false, pendingStart = true, anyway = anyway))
                    return
                }
                startTracker(context, anyway)
            }

            override fun stop() {
                val s = StatusHub.session.value ?: prefs.session()
                if (s.state.running || StatusHub.starting.value) {
                    // Stopped by hand: no auto start again today (contract 0.8.6).
                    AutoTrack.stoppedByHand(context)
                    runCatching { TrackerService.send(context, TrackerService.ACTION_STOP) }
                        .onFailure { DebugLog.log("Stop didn't reach the tracker: ${it.javaClass.simpleName}") }
                } else {
                    StatusHub.refusal.value = null // a refused Start's card, put away
                }
            }

            override fun openLocationSettings() {
                if (Health.locationOn(context) && !Health.hasLocation(context)) {
                    showSetup(SetupRequest(welcome = false)) // the phone's location is on; Hesh may not use it
                } else {
                    openSettings(context, Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS))
                }
            }

            override fun askPlace() {
                scope.launch {
                    val json = phonePlace(context)
                    if (told.ready) web?.evaluateJavascript(
                        "(function(){var c=window.Corduroy;if(c&&c.onPlace)c.onPlace(${JSONObject.quote(json)});})()", null,
                    )
                }
            }

            override fun openSetup() = showSetup(SetupRequest(welcome = false))

            override fun openStatus(resortId: String) = showStatus(resortId)

            override fun joined(token: String, riderId: String) {
                val fresh = !prefs.joined || prefs.needsJoin || prefs.token != token || prefs.riderId != riderId
                prefs.token = token
                prefs.needsJoin = false
                prefs.riderId = riderId
                if (!fresh) return
                DebugLog.log("Joined as ${riderId.take(8)} on ${prefs.server}")
                ConfigHub.riderName.value = null
                val server = prefs.server
                thread(name = "me") {
                    try {
                        val api = Api(server, token)
                        val r = api.me()
                        if (r.ok) {
                            val me = api.parseMe(r)
                            prefs.riderName = me.rider.name
                            prefs.riderColor = me.rider.color
                            prefs.avatarUrl = me.rider.avatarUrl
                            prefs.groupId = me.groupId
                            prefs.groupName = me.groupName
                            ConfigHub.riderName.value = me.rider.name
                        }
                    } catch (e: Exception) {
                        DebugLog.log("After joining, couldn't read the rider: ${Api.problem(e)}")
                    }
                }
                Updater.start(app, again = true)
                ConfigHub.refresh(prefs, now = true) // the resorts and their pages, right away
                Push.register(app)
                Uploads.schedulePeriodic(app)
                Uploads.kickPoints(app) // after joining again, a kept track goes up now
                if (SetupChecks.missing(context) > 0) showSetup(SetupRequest(welcome = true))
            }

            override fun signOut() {
                if (signingOut || signOutAsk != null) return
                val s = StatusHub.session.value ?: prefs.session()
                val running = s.state.running || StatusHub.starting.value
                scope.launch {
                    val counts = withContext(Dispatchers.IO) {
                        runCatching {
                            val dao = TrackDb.get(app).dao()
                            Triple(dao.pendingPointCount(), dao.quarantinedCount(), dao.mediaPending())
                        }.getOrDefault(Triple(0, 0, 0))
                    }
                    val warn = LeaveRules.signOutWarning(
                        running = running,
                        points = counts.first,
                        photos = counts.third,
                        setAside = counts.second,
                        waiting = s.state == TrackerState.WAITING,
                    )
                    if (warn == null) signOutNow() else signOutAsk = warn
                }
            }

            override fun addSkiArea(id: String) {
                val o = TrackHere.offer.value?.takeIf { it.skiAreaId == id } ?: return
                TrackHere.accept(app, o)
            }

            override fun skipSkiArea(id: String) {
                val o = TrackHere.offer.value?.takeIf { it.skiAreaId == id } ?: return
                TrackHere.decline(app, o)
            }

            override fun setAutoTrack(on: Boolean) {
                if (prefs.autoTrack == on) return
                prefs.autoTrack = on
                DebugLog.log("Track automatically ${if (on) "on" else "off"}")
                AutoTrack.sync(app)
                cc.aaro.corduroy.tracker.Around.ensure(app, "Track automatically ${if (on) "on" else "off"}")
            }

            override fun setCellUpload(on: Boolean) {
                if (prefs.cellUpload == on) return
                prefs.cellUpload = on
                DebugLog.log("Photos and videos over cell ${if (on) "on" else "off"}")
                Uploads.kickMediaOriginals(app, replace = true)
                Uploads.kickMotion(app, replace = true)
            }

            override fun allowPhotos() = askForPhotos(context, asker)

            override fun shareLog() = shareDebugLog(context, prefs)

            override fun installUpdate() = Updater.onTap(context)

            override fun share(text: String) = shareText(context, text)

            // While a replay, the highlights or the TV view plays: the screen stays on, like a video.
            override fun keepScreenOn(on: Boolean) {
                web?.keepScreenOn = on
            }
        }
    }
    val bridge = remember { AppBridge(app, prefs, actions) }

    // A tapped chat alert: open the map where it points.
    val askedPath by ConfigHub.mapPath.collectAsState()
    LaunchedEffect(askedPath, web) {
        val w = web ?: return@LaunchedEffect
        val p = askedPath ?: return@LaunchedEffect
        ConfigHub.mapPath.value = null
        Bridge.path(p)?.let {
            bridge.onOurPage = true
            open(w, base + it)
        }
    }

    // While the app is on screen, keep the page told: at once on a state change, and every 2 s for
    // what the phone changes on its own (battery, permissions, the location switch).
    LaunchedEffect(web) {
        val w = web ?: return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            var lastKey: Any? = null
            var lastAt = 0L
            while (true) {
                val key = listOf(
                    StatusHub.session.value, StatusHub.starting.value, StatusHub.startingSince.value,
                    StatusHub.refusal.value, StatusHub.battery.value, pageToken(prefs),
                    TrackHere.offer.value, prefs.autoTrack,
                )
                val now = SystemClock.elapsedRealtime()
                if (key != lastKey || now - lastAt >= 2_000) {
                    lastKey = key
                    lastAt = now
                    tell(w)
                }
                delay(250)
            }
        }
    }

    // Under that screen sits the browser's own error page: not for a screen reader.
    LaunchedEffect(web, noMap) {
        web?.importantForAccessibility =
            if (noMap) View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS else View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
    }

    // Until our page answers: say so when it can't be fetched, and ask again by itself.
    LaunchedEffect(web, noMap) {
        val w = web ?: return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (!page.arrived || page.covered) {
                w.evaluateJavascript("!!window.Corduroy") {
                    if (it == "true") {
                        page.answered()
                        noMap = page.covered
                    }
                }
                page.look(SystemClock.elapsedRealtime())?.let { openAgain(w, it) }
                noMap = page.covered
                delay(500)
            }
        }
    }

    // Back in front (from a system question, Settings, the share sheet): the state again even when
    // nothing in it changed, so the page can read appInfo() afresh (photos allowed, an update).
    DisposableEffect(lifecycle, web) {
        val w = web
        val observer = LifecycleEventObserver { _, e ->
            if (e == Lifecycle.Event.ON_RESUME && w != null) {
                told.state = null
                scope.launch { tell(w) }
            }
        }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }

    // Back closes what's open on the map first (a card, a page, chat, an earlier time),
    // the way its own close button would; with nothing open, Hesh goes to the background.
    BackHandler {
        val w = web
        val leave = {
            if (w != null && w.canGoBack()) w.goBack() else (context as? Activity)?.moveTaskToBack(true)
        }
        if (noMap) (context as? Activity)?.moveTaskToBack(true)
        else if (w == null) leave()
        else w.evaluateJavascript(
            "(function(){try{var c=window.Corduroy;return !!(c&&c.back&&c.back())}catch(e){return false}})()"
        ) { closed -> if (closed != "true") leave() }
    }

    // Full screen between the status bar and the navigation bar (and above the keyboard, for the join code).
    Box(Modifier.fillMaxSize().background(Color(0xFFF4F5F7)).windowInsetsPadding(WindowInsets.systemBars.union(WindowInsets.ime))) {
        AndroidView(
            modifier = Modifier.fillMaxSize(),
            factory = { ctx ->
                WebView(ctx).apply {
                    settings.javaScriptEnabled = true
                    settings.domStorageEnabled = true
                    settings.setGeolocationEnabled(false)
                    webViewClient = object : WebViewClient() {
                        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                            val u = request.url
                            if (u.host == host && (u.scheme == "https" || u.scheme == "http")) return false
                            runCatching { ctx.startActivity(Intent(Intent.ACTION_VIEW, u)) }
                            return true
                        }

                        override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                            told.ready = false
                            view.keepScreenOn = false // a new page asks again if it plays
                            bridge.onOurPage = Uri.parse(url ?: "").host == host
                        }

                        override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
                            bridge.onOurPage = Uri.parse(url ?: "").host == host
                        }

                        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                            if (request.isForMainFrame) failed(request, "${error.errorCode} ${error.description}")
                        }

                        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
                            // The server, or the tunnel in front of it, is down.
                            if (request.isForMainFrame && response.statusCode >= 500) failed(request, "HTTP ${response.statusCode}")
                        }

                        private fun failed(request: WebResourceRequest, why: String) {
                            DebugLog.log("The map didn't load: $why")
                            told.loadFailed = true
                            page.failed(request.url.toString(), SystemClock.elapsedRealtime())
                            noMap = true
                        }

                        override fun onPageFinished(view: WebView, url: String?) {
                            // Comes after the failure of the same load.
                            if (told.loadFailed) {
                                told.loadFailed = false
                                return
                            }
                            if (told.clearHistory) {
                                told.clearHistory = false
                                view.clearHistory()
                            }
                            if (Uri.parse(url ?: "").host != host) return
                            // Every load: the token (or none), then the recording state.
                            told.reset()
                            told.ready = true
                            scope.launch { tell(view) }
                        }
                    }
                    setDownloadListener { url, _, disposition, mime, _ -> download(ctx, url, disposition, mime) }
                    addJavascriptInterface(bridge, "CorduroyApp")
                    webChromeClient = object : WebChromeClient() {
                        override fun onProgressChanged(view: WebView, newProgress: Int) = page.progress(SystemClock.elapsedRealtime())

                        override fun onShowFileChooser(
                            view: WebView,
                            callback: ValueCallback<Array<Uri>>,
                            params: FileChooserParams,
                        ): Boolean {
                            pendingFiles[0]?.onReceiveValue(null)
                            pendingFiles[0] = callback
                            captured[0] = null
                            val intent = fileChooserIntent(ctx, params) { captured[0] = it }
                            return try {
                                fileLauncher.launch(intent)
                                true
                            } catch (e: Exception) {
                                pendingFiles[0] = null
                                callback.onReceiveValue(null)
                                false
                            }
                        }
                    }
                    // A chat alert that opened the app picks the first page; else the map's root.
                    val first = ConfigHub.mapPath.value?.let(Bridge::path) ?: "/"
                    ConfigHub.mapPath.value = null
                    val token = pageToken(prefs)
                    // Our own address: the page's first scripts get answers even before onPageStarted runs here.
                    bridge.onOurPage = true
                    // The token rides along in the fragment so the first paint already has it (web/README.md).
                    open(this, if (token != null && '#' !in first) "$base$first#token=${Uri.encode(token)}" else "$base$first")
                    web = this
                }
            },
        )
        if (noMap) NoMapScreen(prefs, onStart = { anyway -> actions.start(anyway) })
    }

    signOutAsk?.let { w ->
        AlertDialog(
            onDismissRequest = { signOutAsk = null },
            title = { Text(w.title) },
            text = { Text(w.text) },
            confirmButton = {
                TextButton(onClick = {
                    signOutAsk = null
                    signOutNow()
                }) { Text(w.confirm) }
            },
            dismissButton = { TextButton(onClick = { signOutAsk = null }) { Text(w.cancel) } },
        )
    }

    DisposableEffect(Unit) {
        onDispose { web?.destroy() }
    }
}

/** Where the phone is for the dot on the big map: a place it already knows, else one quick look without GPS. "" when it can't tell. */
private suspend fun phonePlace(c: Context): String = withContext(Dispatchers.IO) {
    if (!Health.hasLocation(c) && !Health.hasCoarse(c)) return@withContext ""
    val loc = try {
        val client = LocationServices.getFusedLocationProviderClient(c)
        val req = CurrentLocationRequest.Builder()
            .setPriority(Priority.PRIORITY_BALANCED_POWER_ACCURACY)
            .setMaxUpdateAgeMillis(10 * 60_000L)
            .setDurationMillis(8_000)
            .build()
        runCatching { Tasks.await(client.getCurrentLocation(req, null), 9, TimeUnit.SECONDS) }.getOrNull()
            ?: Tasks.await(client.lastLocation, 2, TimeUnit.SECONDS)
    } catch (e: Exception) {
        null
    } ?: return@withContext ""
    Bridge.place(loc.latitude, loc.longitude, (SystemClock.elapsedRealtimeNanos() - loc.elapsedRealtimeNanos) / 1_000_000)
}

/**
 * `window.CorduroyApp`: what the web map can ask of the app. Strings in and
 * out, safe to call at any time in any state: every argument is checked
 * ([Bridge]), and anything that acts runs on the main thread. Only our own
 * pages get answers; the map never navigates elsewhere in this view.
 */
class AppBridge(private val app: Context, private val prefs: Prefs, private val actions: Actions) {
    /** What the bridge's calls do, on the main thread. */
    interface Actions {
        fun start(anyway: Boolean)
        fun stop()
        fun openLocationSettings()
        fun openSetup()
        fun openStatus(resortId: String)
        fun joined(token: String, riderId: String)
        fun signOut()
        fun setCellUpload(on: Boolean)
        fun setAutoTrack(on: Boolean)
        /** "At <ski area>?" on the map: Add (make the resort, then start) or Not now (0.9.0). */
        fun addSkiArea(id: String)
        fun skipSkiArea(id: String)
        fun allowPhotos()
        fun shareLog()
        fun installUpdate()
        fun share(text: String)
        fun keepScreenOn(on: Boolean)
        /** Your dot on the map of all the mountains: answered with `Corduroy.onPlace`. */
        fun askPlace()
    }

    /** The page on screen is on the group's server. */
    @Volatile var onOurPage = false

    private val main = Handler(Looper.getMainLooper())

    private fun act(name: String, block: (Actions) -> Unit) {
        if (!onOurPage) return
        main.post {
            try {
                block(actions)
            } catch (e: Exception) {
                DebugLog.log("Map asked for $name, which failed: ${e.javaClass.simpleName} ${e.message}")
            }
        }
    }

    @JavascriptInterface
    fun trackerState(): String = if (!onOurPage) "" else runCatching { trackerUiJson(app, prefs) }.getOrDefault("")

    @JavascriptInterface
    fun start() = act("start") { it.start(anyway = false) }

    @JavascriptInterface
    fun stop() = act("stop") { it.stop() }

    @JavascriptInterface
    fun startAnyway() = act("startAnyway") { it.start(anyway = true) }

    @JavascriptInterface
    fun openLocationSettings() = act("openLocationSettings") { it.openLocationSettings() }

    @JavascriptInterface
    fun openSetup() = act("openSetup") { it.openSetup() }

    @JavascriptInterface
    fun openStatus(resortId: String?) {
        val id = Bridge.id(resortId) ?: return
        act("openStatus") { it.openStatus(id) }
    }

    @JavascriptInterface
    fun joined(token: String?, riderId: String?) {
        val t = Bridge.token(token) ?: return
        val r = Bridge.id(riderId) ?: return
        act("joined") { it.joined(t, r) }
    }

    @JavascriptInterface
    fun signOut() = act("signOut") { it.signOut() }

    @JavascriptInterface
    fun appInfo(): String {
        if (!onOurPage) return ""
        return runCatching {
            val dao = TrackDb.get(app).dao()
            val unsent = runCatching { dao.pendingPointCount() }.getOrDefault(0)
            val setAside = runCatching { dao.quarantinedCount() }.getOrDefault(0)
            val u = Updater.view.value
            Bridge.appInfo(
                versionName = BuildConfig.VERSION_NAME,
                versionCode = BuildConfig.VERSION_CODE.toLong(),
                update = u.status,
                updateName = u.newName,
                photosAllowed = SetupChecks.photos(app),
                cellUpload = prefs.cellUpload,
                autoTrack = prefs.autoTrack,
                server = prefs.server,
                unsentPoints = unsent,
                setAsidePoints = setAside,
            ).toString()
        }.getOrDefault("")
    }

    @JavascriptInterface
    fun setCellUpload(on: String?) {
        val v = Bridge.flag(on) ?: return
        act("setCellUpload") { it.setCellUpload(v) }
    }

    @JavascriptInterface
    fun setAutoTrack(on: String?) {
        val v = Bridge.flag(on) ?: return
        act("setAutoTrack") { it.setAutoTrack(v) }
    }

    @JavascriptInterface
    fun addSkiArea(id: String?) {
        val v = Bridge.id(id) ?: return
        act("addSkiArea") { it.addSkiArea(v) }
    }

    @JavascriptInterface
    fun skipSkiArea(id: String?) {
        val v = Bridge.id(id) ?: return
        act("skipSkiArea") { it.skipSkiArea(v) }
    }

    @JavascriptInterface
    fun allowPhotos() = act("allowPhotos") { it.allowPhotos() }

    @JavascriptInterface
    fun shareLog() = act("shareLog") { it.shareLog() }

    @JavascriptInterface
    fun installUpdate() = act("installUpdate") { it.installUpdate() }

    /** This phone's id for joining, the same one every join from the app sends. */
    @JavascriptInterface
    fun deviceId(): String = if (!onOurPage) "" else prefs.deviceId

    @JavascriptInterface
    fun deviceName(): String = if (!onOurPage) "" else Api.deviceName()

    /** "true" while something plays on the map (a replay, the highlights, the TV view); "false" after. */
    @JavascriptInterface
    fun keepScreenOn(on: String?) {
        val v = Bridge.flag(on) ?: return
        act("keepScreenOn") { it.keepScreenOn(v) }
    }

    /** Where this phone is, roughly; the answer comes as `Corduroy.onPlace(json)`, "" when unknown. Never asks the person. */
    @JavascriptInterface
    fun askPlace() = act("askPlace") { it.askPlace() }

    @JavascriptInterface
    fun share(text: String?) {
        val t = Bridge.text(text) ?: return
        act("share") { it.share(t) }
    }

    /**
     * Bookmark this moment (contract 0.9.13), recording or not: queued like
     * the tracker's other events. `{"id":"<uuid>","t":<ms>}`, or "" when
     * this phone isn't signed in to a rider. Runs on the bridge's own
     * thread, so the database write is fine here.
     */
    @JavascriptInterface
    fun bookmark(): String {
        if (!onOurPage) return ""
        return runCatching { Bookmarks.add(app, "map")?.let { BookmarkRules.reply(it.id, it.t) } }.getOrNull() ?: ""
    }
}

/** START or Start anyway, from a tap while the app is on screen. */
fun startTracker(context: Context, anyway: Boolean) {
    StatusHub.message.value = null
    runCatching { TrackerService.send(context, if (anyway) TrackerService.ACTION_START_ANYWAY else TrackerService.ACTION_START) }
        .onFailure { DebugLog.log("Start didn't reach the tracker: ${it.javaClass.simpleName} ${it.message}") }
}

/** What was picked: every file when several were (parseResult alone gives only one), else the one. */
private fun pickedFiles(resultCode: Int, data: Intent?): Array<Uri>? {
    val clip = data?.clipData
    if (resultCode != Activity.RESULT_OK || clip == null || clip.itemCount == 0) return WebChromeClient.FileChooserParams.parseResult(resultCode, data)
    return (0 until clip.itemCount).mapNotNull { clip.getItemAt(it).uri }.distinct().toTypedArray().takeIf { it.isNotEmpty() }
}

/**
 * What a web file input opens: the system picker for its accept types, plus
 * the camera when it asks for a picture (the photo lands in [onCapture]'s URI).
 */
private fun fileChooserIntent(context: Context, params: WebChromeClient.FileChooserParams, onCapture: (Uri) -> Unit): Intent {
    val pick = params.createIntent().addCategory(Intent.CATEGORY_OPENABLE)
    if (params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
    val wantsPicture = params.acceptTypes.any { it.startsWith("image") }
    if (!wantsPicture) return pick
    val file = File(File(context.cacheDir, "share").apply { mkdirs() }, "picture-${System.currentTimeMillis()}.jpg")
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", file)
    onCapture(uri)
    val camera = Intent(MediaStore.ACTION_IMAGE_CAPTURE)
        .putExtra(MediaStore.EXTRA_OUTPUT, uri)
        .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
    camera.clipData = ClipData.newRawUri("", uri)
    return Intent.createChooser(pick, "Choose a picture").putExtra(Intent.EXTRA_INITIAL_INTENTS, arrayOf(camera))
}

/** Photos, videos and whole-day zips from the map's Save buttons, URL as given. */
private fun download(context: Context, url: String, disposition: String?, mime: String?) {
    try {
        val name = URLUtil.guessFileName(url, disposition, mime)
        val req = DownloadManager.Request(Uri.parse(url))
            .setTitle(name)
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
        if (!mime.isNullOrBlank()) req.setMimeType(mime)
        if (Build.VERSION.SDK_INT >= 29) req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
        (context.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager).enqueue(req)
        Toast.makeText(context, "Saving to Downloads", Toast.LENGTH_SHORT).show()
    } catch (e: Exception) {
        DebugLog.log("Download failed: ${e.javaClass.simpleName} ${e.message}")
        Toast.makeText(context, "Couldn't save that one", Toast.LENGTH_SHORT).show()
    }
}
