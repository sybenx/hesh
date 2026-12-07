package cc.aaro.corduroy.tracker

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import cc.aaro.corduroy.core.BookmarkRules
import cc.aaro.corduroy.data.EventRow
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.data.TrackDb
import cc.aaro.corduroy.log.DebugLog
import cc.aaro.corduroy.upload.Uploads
import java.time.ZoneId
import java.util.UUID

/**
 * Bookmarks (contract 0.9.13): a `bookmark` event into the tracker's event
 * queue (the `events` table, sent by the events worker and retried until a
 * 200), so a tap with no signal still arrives later.
 */
object Bookmarks {
    data class Mark(val id: String, val t: Long)

    /**
     * Queues a bookmark for now. Null when this phone isn't signed in to a
     * rider or the write failed. Writes to the database: call it off the
     * main thread.
     */
    fun add(context: Context, from: String): Mark? {
        val app = context.applicationContext
        val prefs = Prefs(app)
        if (prefs.token == null || prefs.riderId == null) return null
        val t = System.currentTimeMillis()
        val id = UUID.randomUUID().toString()
        val session = StatusHub.session.value ?: prefs.session()
        val json = BookmarkRules.event(id, t, BookmarkRules.resortFor(session, t, ZoneId.systemDefault()))
        return runCatching {
            TrackDb.get(app).dao().insertEvent(EventRow(id, t, json.toString()))
            Uploads.kickEvents(app)
            DebugLog.log("Bookmark from the $from")
            Mark(id, t)
        }.onFailure { DebugLog.log("Bookmark from the $from not saved: $it") }.getOrNull()
    }

    /** A short buzz: the tap worked, without opening the app. */
    fun buzz(context: Context) {
        runCatching {
            val v = if (Build.VERSION.SDK_INT >= 31) {
                context.getSystemService(VibratorManager::class.java)?.defaultVibrator
            } else {
                @Suppress("DEPRECATION")
                context.getSystemService(Vibrator::class.java)
            }
            if (v?.hasVibrator() == true) v.vibrate(VibrationEffect.createOneShot(40, VibrationEffect.DEFAULT_AMPLITUDE))
        }
    }
}

/** The Recording notification's Bookmark button. Works from the lock screen; never opens the app. */
class BookmarkReceiver : BroadcastReceiver() {
    companion object {
        const val ACTION = "cc.aaro.corduroy.action.BOOKMARK"
    }

    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION) return
        DebugLog.init(context.applicationContext)
        val pending = goAsync()
        Thread {
            try {
                val mark = Bookmarks.add(context, "notification")
                if (mark != null) {
                    Bookmarks.buzz(context)
                    Handler(Looper.getMainLooper()).post { TrackerService.instance?.showBookmarked() }
                }
            } finally {
                pending.finish()
            }
        }.start()
    }
}
