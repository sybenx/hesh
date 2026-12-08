package cc.aaro.corduroy.upload

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import cc.aaro.corduroy.core.MotionRules
import cc.aaro.corduroy.data.Api
import cc.aaro.corduroy.data.Prefs
import cc.aaro.corduroy.data.TrackDb
import cc.aaro.corduroy.log.DebugLog
import cc.aaro.corduroy.media.MediaPrep
import cc.aaro.corduroy.media.unmetered
import cc.aaro.corduroy.tracker.MotionFiles
import java.io.File
import java.io.RandomAccessFile

/**
 * Raw motion files (contract 0.9.15) to the server: like full-size photos,
 * on wifi or with the rider's cell toggle, one file at a time, oldest first,
 * and never ahead of track points, events or photo previews. A file is
 * deleted once the server has all of it, or when it refuses it for good.
 */
class MotionWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    private sealed class Outcome {
        data object Done : Outcome()
        data class Drop(val why: String) : Outcome()
        data class Wait(val why: String) : Outcome()
    }

    override suspend fun doWork(): Result {
        val c = applicationContext
        DebugLog.init(c)
        val prefs = Prefs(c)
        val token = prefs.token ?: return Result.success()
        val s = prefs.config()?.tunables?.motion ?: return Result.success()
        if (!s.upload) return Result.success()
        val dir = MotionFiles.dir(c)
        MotionFiles.recover(dir)
        val files = MotionFiles.closed(dir)
        if (files.isEmpty()) return Result.success()
        val dao = TrackDb.get(c).dao()
        val api = Api(prefs.server, token)
        val chunk = (prefs.config()?.tunables?.maxChunkBytes ?: 8_388_608L).coerceAtMost(8_388_608L).toInt()
        var sent = 0
        var bytes = 0L
        try {
            for ((file, name) in files) {
                if (!MotionRules.mayUpload(unmetered(c), prefs.cellUpload, s)) {
                    DebugLog.log("Motion files wait for wifi")
                    return Result.retry()
                }
                // Track, events and photo previews go first; their uploads kick this one again.
                if (MotionRules.othersFirst(dao.pendingPointCount(), dao.eventCount(), dao.pendingPreviewCount())) {
                    return Result.success()
                }
                if (!file.exists()) continue
                when (val o = send(api, prefs, file, name, chunk)) {
                    Outcome.Done -> {
                        sent++
                        bytes += file.length()
                        file.delete()
                    }
                    is Outcome.Drop -> {
                        DebugLog.log("Motion file ${name.id.take(8)} dropped: ${o.why}")
                        file.delete()
                    }
                    is Outcome.Wait -> {
                        DebugLog.log("Motion files wait: ${o.why}")
                        return Result.retry()
                    }
                }
            }
            return Result.success()
        } catch (e: Exception) {
            DebugLog.log("Motion files wait: ${Api.problem(e)}")
            return Result.retry()
        } finally {
            if (sent > 0) DebugLog.log("Sent $sent motion files (${bytes / 1024} KB)")
        }
    }

    private fun send(api: Api, prefs: Prefs, file: File, name: MotionRules.Name, chunk: Int): Outcome {
        val (size, sha) = file.inputStream().use(MediaPrep::sha256)
        val body = MotionRules.createBody(name, size, sha)
        repeat(2) {
            val r = api.createMotion(body)
            when (MotionRules.onDeclare(r.code)) {
                MotionRules.Answer.SEND -> Unit
                MotionRules.Answer.DROP -> return Outcome.Drop("refused (${r.errorCode() ?: r.code})")
                MotionRules.Answer.REJOIN -> {
                    prefs.needsJoin = true
                    return Outcome.Wait("not signed in")
                }
                MotionRules.Answer.WAIT -> return Outcome.Wait("HTTP ${r.code} ${r.errorCode() ?: ""}".trim())
            }
            val o = runCatching { r.json() }.getOrNull() ?: return Outcome.Wait("unreadable answer")
            if (o.optBoolean("complete")) return Outcome.Done
            var offset = o.optLong("offset", 0L)
            val buf = ByteArray(chunk)
            var guard = 0
            RandomAccessFile(file, "r").use { raf ->
                while (offset < size && guard++ < 10_000) {
                    raf.seek(offset)
                    val n = raf.read(buf, 0, minOf(chunk.toLong(), size - offset).toInt())
                    if (n <= 0) return Outcome.Wait("file ended early")
                    val p = api.motionChunk(name.id, offset, buf, n)
                    when (p.code) {
                        200 -> {
                            if (runCatching { p.json().optBoolean("complete") }.getOrDefault(false)) return Outcome.Done
                            offset = p.header("Upload-Offset")?.toLongOrNull() ?: (offset + n)
                        }
                        409 -> offset = p.header("Upload-Offset")?.toLongOrNull() ?: return Outcome.Wait("offset unknown")
                        404 -> return@repeat // declare again
                        401 -> {
                            prefs.needsJoin = true
                            return Outcome.Wait("not signed in")
                        }
                        422 -> return Outcome.Wait("checksum did not match; sending it again later")
                        else -> return Outcome.Wait("HTTP ${p.code} ${p.errorCode() ?: ""}".trim())
                    }
                }
            }
            return if (offset >= size) Outcome.Done else Outcome.Wait("stopped at $offset of $size")
        }
        return Outcome.Wait("kept losing the upload")
    }
}
