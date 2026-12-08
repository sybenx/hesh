package cc.aaro.corduroy.upload

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import cc.aaro.corduroy.core.Json
import cc.aaro.corduroy.core.Quarantine
import cc.aaro.corduroy.core.UploadRules
import cc.aaro.corduroy.data.Api
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.data.TrackDb
import cc.aaro.corduroy.log.DebugLog
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.TimeUnit

/**
 * Uploads (contract 0.5.2). Track points go up as they are recorded, in gzip
 * NDJSON batches over any network; a batch keeps its id across retries and
 * its rows are deleted only after a 200. State events and photo previews go
 * on any network too. Only full-size photos and videos wait for wifi, unless
 * the rider turns on "Upload photos and videos over cell".
 */
object Uploads {
    private fun network(needsWifi: Boolean) = Constraints.Builder()
        .setRequiredNetworkType(if (needsWifi) NetworkType.UNMETERED else NetworkType.CONNECTED)
        .build()

    private fun pointsConstraints(context: Context) = network(UploadRules.trackNeedsWifi(Prefs(context).cellUpload))

    private fun originalsConstraints(context: Context) = network(UploadRules.originalsNeedWifi(Prefs(context).cellUpload))

    /**
     * Upload soon. [replace] swaps out work already waiting, such as a batch
     * queued by 0.3.0 that still waited for wifi.
     */
    fun kickPoints(context: Context, replace: Boolean = false) {
        val req = OneTimeWorkRequestBuilder<PointsWorker>()
            .setConstraints(pointsConstraints(context))
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(context)
            .enqueueUniqueWork("points", if (replace) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.KEEP, req)
    }

    fun kickEvents(context: Context) {
        val req = OneTimeWorkRequestBuilder<EventsWorker>()
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork("events", ExistingWorkPolicy.APPEND_OR_REPLACE, req)
    }

    /** Photo and video previews on any network, then originals by the wifi/cell rule. */
    fun kickMedia(context: Context) {
        val req = OneTimeWorkRequestBuilder<cc.aaro.corduroy.media.MediaPreviewWorker>()
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork("media-previews", ExistingWorkPolicy.APPEND_OR_REPLACE, req)
    }

    fun kickMediaOriginals(context: Context, replace: Boolean = false) {
        val req = OneTimeWorkRequestBuilder<cc.aaro.corduroy.media.MediaOriginalWorker>()
            .setConstraints(originalsConstraints(context))
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 60, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(context)
            .enqueueUniqueWork("media-originals", if (replace) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.KEEP, req)
    }

    /**
     * Raw motion files (contract 0.9.15): by the same wifi/cell rule as
     * originals, after the track, events and previews. [replace] picks up a
     * changed cell toggle.
     */
    fun kickMotion(context: Context, replace: Boolean = false) {
        val req = OneTimeWorkRequestBuilder<MotionWorker>()
            .setConstraints(originalsConstraints(context))
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 60, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(context)
            .enqueueUniqueWork("motion", if (replace) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.KEEP, req)
    }

    /** Backstop in case a one-off upload was lost: every hour, any network. Updated in place, so an old wifi-only one is replaced. */
    fun schedulePeriodic(context: Context, update: Boolean = true) {
        val req = PeriodicWorkRequestBuilder<PointsWorker>(1, TimeUnit.HOURS)
            .setConstraints(pointsConstraints(context))
            .build()
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(
            "points-periodic",
            if (update) ExistingPeriodicWorkPolicy.UPDATE else ExistingPeriodicWorkPolicy.KEEP,
            req,
        )
    }
}

class PointsWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        DebugLog.init(applicationContext)
        val prefs = Prefs(applicationContext)
        val token = prefs.token ?: return Result.success()
        val dao = TrackDb.get(applicationContext).dao()
        val api = Api(prefs.server, token)
        val max = prefs.config()?.tunables?.batchMaxPoints ?: 3600
        var sent = 0
        try {
            // Batches set aside on an earlier day get one more try (the server may have been fixed).
            val today = Quarantine.day(System.currentTimeMillis())
            for (tag in dao.quarantinedTags()) {
                val id = Quarantine.dueForRetry(tag, today) ?: continue
                dao.renameBatch(tag, id)
                DebugLog.log("Trying set-aside batch ${id.take(8)} again")
            }
            // Batches that already have an id go first, with the same id.
            for (id in dao.openBatches()) {
                if (!send(api, dao, prefs, id)) return Result.retry()
                sent++
            }
            while (true) {
                val id = UUID.randomUUID().toString()
                if (dao.newBatch(id, max) == 0) break
                if (!send(api, dao, prefs, id)) return Result.retry()
                sent++
                if (sent > 200) break
            }
            prefs.lastUploadProblem = null
            // Motion files wait for the track; now it is sent.
            Uploads.kickMotion(applicationContext)
            return Result.success()
        } catch (e: Exception) {
            prefs.lastUploadProblem = Api.problem(e)
            DebugLog.log("Upload failed: ${Api.problem(e)}")
            return Result.retry()
        }
    }

    private fun send(api: Api, dao: cc.aaro.corduroy.data.TrackDao, prefs: Prefs, id: String): Boolean {
        val rows = dao.batch(id)
        if (rows.isEmpty()) return true
        val r = api.pointsBatch(id, rows.map { Json.point(it.fix()) })
        if (r.code == 200) {
            dao.deleteBatch(id)
            prefs.lastUploadAt = System.currentTimeMillis()
            val o = runCatching { r.json() }.getOrNull() ?: JSONObject()
            DebugLog.log(
                "Uploaded ${rows.size} points: ${o.optInt("accepted")} new, ${o.optInt("duplicates")} repeats, " +
                    "${o.optInt("dropped")} dropped, ${o.optInt("rejected")} rejected",
            )
            return true
        }
        prefs.lastUploadProblem = "Server answered ${r.code}"
        if (r.code == 401) prefs.needsJoin = true
        if (r.code == 413 || r.code == 422) {
            // Refused for good: keep the rows on the phone, but out of the way of later batches.
            dao.renameBatch(id, Quarantine.tag(id, Quarantine.day(System.currentTimeMillis())))
            DebugLog.log("Batch ${id.take(8)} of ${rows.size} points refused (HTTP ${r.code}); set aside, trying again tomorrow")
            return true
        }
        DebugLog.log("Upload of ${rows.size} points refused: HTTP ${r.code} ${r.errorCode() ?: ""}")
        return false
    }
}

class EventsWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        DebugLog.init(applicationContext)
        val prefs = Prefs(applicationContext)
        val token = prefs.token ?: return Result.success()
        val dao = TrackDb.get(applicationContext).dao()
        return try {
            while (true) {
                val rows = dao.events(1000)
                if (rows.isEmpty()) break
                val r = Api(prefs.server, token).events(rows.map { JSONObject(it.json) })
                if (r.code != 200) {
                    DebugLog.log("Events refused: HTTP ${r.code} ${r.errorCode() ?: ""}")
                    if (r.code == 401) prefs.needsJoin = true
                    return Result.retry()
                }
                dao.deleteEvents(rows.map { it.id })
                DebugLog.log("Sent ${rows.size} events")
            }
            Uploads.kickMotion(applicationContext)
            Result.success()
        } catch (e: Exception) {
            DebugLog.log("Events failed: ${Api.problem(e)}")
            Result.retry()
        }
    }
}
