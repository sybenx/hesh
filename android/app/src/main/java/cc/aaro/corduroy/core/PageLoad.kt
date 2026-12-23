package cc.aaro.corduroy.core

/**
 * Whether the web map is there to look at, and when to ask for it again.
 * Without this a map that can't be fetched (no signal on the first open, the
 * server down) left an empty or a browser error page until the app was
 * closed. Pure, with the clock passed in, so it is unit tested;
 * [cc.aaro.corduroy.ui.MapScreen] acts on it. Times are ms on a clock that
 * only goes forward.
 */
class PageLoad {
    /** The page last asked for, asked for again while it doesn't come. */
    var url: String? = null
        private set

    /** Our page has shown at least once since the app opened. */
    var arrived = false
        private set

    /** The screen in place of the map is up. */
    var covered = false
        private set

    private var failed = false
    private var lastSignAt = 0L

    /** [url] is being asked for (the first time, or again). */
    fun asked(url: String, now: Long) {
        this.url = url
        failed = false
        lastSignAt = now
    }

    /** Something of the page came in: a slow connection, not a dead one, so it isn't started over. */
    fun progress(now: Long) {
        if (!failed) lastSignAt = now
    }

    /** The page didn't come: no connection, or the server (or what stands in front of it) is down. */
    fun failed(failedUrl: String, now: Long) {
        // The same page without its fragment: keep ours, which holds the rider's token.
        if (url?.substringBefore('#') != failedUrl.substringBefore('#')) url = failedUrl
        failed = true
        covered = true
        lastSignAt = now
    }

    /** Our page's own script answered. Not believed between a failure and the next try: that may be the page before. */
    fun answered() {
        if (failed) return
        arrived = true
        covered = false
    }

    /** Called about twice a second while the page isn't there. Returns the page to ask for again, if it is time. */
    fun look(now: Long): String? {
        if (!arrived && now - lastSignAt >= SLOW_MS) covered = true
        if (!covered) return null
        return url?.takeIf { now - lastSignAt >= if (failed) RETRY_MS else HUNG_MS }
    }

    companion object {
        /** A failed page is asked for again this soon. */
        const val RETRY_MS = 5_000L

        /** Nothing at all for this long on the first open: say so instead of a blank screen. */
        const val SLOW_MS = 10_000L

        /** No failure but nothing coming in either (one bar of signal): start over, or a returned signal isn't noticed for minutes. */
        const val HUNG_MS = 30_000L
    }
}
