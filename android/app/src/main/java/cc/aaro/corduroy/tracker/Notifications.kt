package cc.aaro.corduroy.tracker

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import cc.aaro.corduroy.R
import cc.aaro.corduroy.ui.MainActivity

object Notifications {
    const val CH_TRACKING = "tracking"
    const val CH_ALERTS = "alerts"
    const val CH_CHAT = "chat"
    const val CH_UPDATES = "updates"
    const val EXTRA_MAP_PATH = "map_path"
    const val ID_TRACKING = 1
    const val ID_STOPPED = 2
    const val ID_PROBLEM = 3
    const val ID_AWAY = 4
    const val CH_AWAY = "away"

    fun createChannels(context: Context) {
        if (Build.VERSION.SDK_INT < 26) return
        val nm = context.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(
            NotificationChannel(CH_TRACKING, "Recording your day", NotificationManager.IMPORTANCE_LOW).apply {
                description = "Shows while Hesh records your runs."
                setShowBadge(false)
            },
        )
        nm.createNotificationChannel(
            NotificationChannel(CH_AWAY, "Sharing where you are", NotificationManager.IMPORTANCE_MIN).apply {
                setShowBadge(false)
            },
        )
        nm.createNotificationChannel(
            NotificationChannel(CH_UPDATES, "App updates", NotificationManager.IMPORTANCE_DEFAULT).apply {
                description = "Only when an update needs one tap. Most install on their own."
                setShowBadge(false)
            },
        )
        nm.createNotificationChannel(
            NotificationChannel(CH_CHAT, "Chat", NotificationManager.IMPORTANCE_DEFAULT).apply {
                description = "Messages from your group. They wait while you ride and arrive when you stop."
            },
        )
        nm.createNotificationChannel(
            NotificationChannel(CH_ALERTS, "Tracking ended", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "Tells you when recording stops on its own, or needs a tap to keep going."
            },
        )
    }

    private fun openApp(context: Context): PendingIntent = PendingIntent.getActivity(
        context,
        0,
        Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    /** The Bookmark button: a broadcast, so it works from the lock screen without opening the app. */
    private fun bookmarkTap(context: Context): PendingIntent = PendingIntent.getBroadcast(
        context,
        8,
        Intent(context, BookmarkReceiver::class.java).setAction(BookmarkReceiver.ACTION),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    /** The tracker's ongoing notification; [bookmark] adds the Bookmark button (only while recording). */
    fun tracking(context: Context, title: String, text: String, bookmark: Boolean = false) =
        NotificationCompat.Builder(context, CH_TRACKING)
            .setSmallIcon(R.drawable.ic_stat_track)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setContentIntent(openApp(context))
            .apply {
                if (bookmark) {
                    addAction(
                        NotificationCompat.Action.Builder(R.drawable.ic_stat_track, "Bookmark", bookmarkTap(context))
                            .setAuthenticationRequired(false)
                            .build(),
                    )
                }
            }
            .build()

    /** Away (contract 0.9.4): the quiet notice the location stream needs after leaving the ski area. */
    fun away(context: Context) =
        NotificationCompat.Builder(context, CH_AWAY)
            .setSmallIcon(R.drawable.ic_stat_track)
            .setContentTitle("Sharing where you are with your group")
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setContentIntent(openApp(context))
            .build()

    fun stopped(context: Context, title: String, text: String) = alert(context, ID_STOPPED, title, text)

    fun problem(context: Context, title: String, text: String) = alert(context, ID_PROBLEM, title, text)

    fun clearProblem(context: Context) = NotificationManagerCompat.from(context).cancel(ID_PROBLEM)

    /** A chat alert; a tap opens the map at [path] (relative to the server). */
    fun chat(context: Context, title: String, body: String, path: String?, tag: String) {
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) return
        val open = PendingIntent.getActivity(
            context,
            tag.hashCode(),
            Intent(context, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK)
                .putExtra(EXTRA_MAP_PATH, path ?: "/"),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val n = NotificationCompat.Builder(context, CH_CHAT)
            .setSmallIcon(R.drawable.ic_stat_track)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setAutoCancel(true)
            .setContentIntent(open)
            .build()
        NotificationManagerCompat.from(context).notify(tag, 10, n)
    }

    private fun alert(context: Context, id: Int, title: String, text: String) {
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            cc.aaro.corduroy.log.DebugLog.log("Could not show notification (no permission): $title")
            return
        }
        val n = NotificationCompat.Builder(context, CH_ALERTS)
            .setSmallIcon(R.drawable.ic_stat_track)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setAutoCancel(true)
            .setContentIntent(openApp(context))
            .build()
        NotificationManagerCompat.from(context).notify(id, n)
    }
}
