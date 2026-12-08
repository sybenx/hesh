package cc.aaro.corduroy.data

import android.content.Context
import androidx.room.Dao
import androidx.room.Database
import androidx.room.Entity
import androidx.room.Index
import androidx.room.Insert
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.Transaction
import androidx.room.Update
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase
import cc.aaro.corduroy.core.Fix

/** Every fix, kept until the server answers 200 for the batch that carried it. */
@Entity(tableName = "points", indices = [Index("batchId"), Index("t")])
data class PointRow(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    val t: Long,
    val lat: Double,
    val lon: Double,
    val alt: Double?,
    val p: Double?,
    val spd: Double?,
    val acc: Double?,
    /** Set when the row joins a batch; the same id is reused on every retry. */
    val batchId: String? = null,
) {
    fun fix() = Fix(t, lat, lon, alt, spd, acc, p)

    companion object {
        fun of(f: Fix) = PointRow(t = f.t, lat = f.lat, lon = f.lon, alt = f.alt, p = f.p, spd = f.spd, acc = f.acc)
    }
}

/**
 * A photo or video taken while tracking, and how far its upload got. The
 * preview goes first on any network; the original on wifi (or cell, if the
 * rider allows). Rows stay until both are done, or the server refuses for good.
 */
@Entity(tableName = "media", indices = [Index(value = ["storeUri"], unique = true)])
data class MediaRow(
    /** Client-generated media id (contract `MediaCreate.id`). */
    @PrimaryKey val id: String,
    val storeUri: String,
    val kind: String,
    val takenAt: Long,
    val mime: String,
    val fileName: String?,
    val width: Int?,
    val height: Int?,
    val durationMs: Long?,
    val lat: Double? = null,
    val lon: Double? = null,
    val positionRead: Boolean = false,
    val previewPath: String? = null,
    val previewBytes: Long = 0,
    val previewSha: String? = null,
    val previewDone: Boolean = false,
    val originalBytes: Long = 0,
    val originalSha: String? = null,
    val originalDone: Boolean = false,
    /** Refused for good (outside every trip, invalid, or the file is gone). */
    val dropped: Boolean = false,
    val note: String? = null,
)

/** A tracker state event waiting for the server. The JSON is the contract's EventIn. */
@Entity(tableName = "events")
data class EventRow(
    @PrimaryKey val id: String,
    val t: Long,
    val json: String,
)

@Dao
interface TrackDao {
    @Insert
    fun insertPoint(p: PointRow)

    @Query("SELECT COUNT(*) FROM points")
    fun pointCount(): Int

    /** Batches waiting for a 200. Quarantined ones ("q:" prefix) are left out. */
    @Query("SELECT DISTINCT batchId FROM points WHERE batchId IS NOT NULL AND batchId NOT LIKE 'q:%'")
    fun openBatches(): List<String>

    /** Renames a batch: setting one aside (to a Quarantine tag) or bringing it back for a retry. */
    @Query("UPDATE points SET batchId = :to WHERE batchId = :from")
    fun renameBatch(from: String, to: String)

    /** Batches set aside after a 413/422 (Quarantine tags). */
    @Query("SELECT DISTINCT batchId FROM points WHERE batchId LIKE 'q:%'")
    fun quarantinedTags(): List<String>

    @Query("SELECT COUNT(*) FROM points WHERE batchId LIKE 'q:%'")
    fun quarantinedCount(): Int

    @Query("SELECT COUNT(*) FROM points WHERE batchId IS NULL OR batchId NOT LIKE 'q:%'")
    fun pendingPointCount(): Int

    @Query("SELECT * FROM points WHERE batchId = :batchId ORDER BY t")
    fun batch(batchId: String): List<PointRow>

    @Query("SELECT id FROM points WHERE batchId IS NULL ORDER BY t LIMIT :limit")
    fun unbatchedIds(limit: Int): List<Long>

    @Query("UPDATE points SET batchId = :batchId WHERE id IN (:ids)")
    fun assign(batchId: String, ids: List<Long>)

    @Query("DELETE FROM points WHERE batchId = :batchId")
    fun deleteBatch(batchId: String)

    @Transaction
    fun newBatch(batchId: String, limit: Int): Int {
        val ids = unbatchedIds(limit)
        if (ids.isNotEmpty()) ids.chunked(900).forEach { assign(batchId, it) }
        return ids.size
    }

    @Insert
    fun insertEvent(e: EventRow)

    @Query("SELECT * FROM events ORDER BY t LIMIT :limit")
    fun events(limit: Int): List<EventRow>

    @Query("DELETE FROM events WHERE id IN (:ids)")
    fun deleteEvents(ids: List<String>)

    @Query("SELECT COUNT(*) FROM events")
    fun eventCount(): Int

    @Insert(onConflict = androidx.room.OnConflictStrategy.IGNORE)
    fun insertMedia(m: MediaRow): Long

    @Update
    fun updateMedia(m: MediaRow)

    @Query("SELECT * FROM media WHERE id = :id")
    fun media(id: String): MediaRow?

    @Query("SELECT COUNT(*) FROM media WHERE NOT dropped AND NOT previewDone")
    fun pendingPreviewCount(): Int

    @Query("SELECT * FROM media WHERE NOT dropped AND NOT previewDone ORDER BY takenAt")
    fun mediaNeedingPreview(): List<MediaRow>

    @Query("SELECT * FROM media WHERE NOT dropped AND previewDone AND NOT originalDone ORDER BY takenAt")
    fun mediaNeedingOriginal(): List<MediaRow>

    @Query("SELECT COUNT(*) FROM media WHERE NOT dropped AND NOT originalDone")
    fun mediaPending(): Int

    @Query("SELECT storeUri FROM media")
    fun knownMediaUris(): List<String>
}

@Database(entities = [PointRow::class, EventRow::class, MediaRow::class], version = 2, exportSchema = false)
abstract class TrackDb : RoomDatabase() {
    abstract fun dao(): TrackDao

    companion object {
        @Volatile private var db: TrackDb? = null

        /** 0.1 phones keep their unsent points: only the media table is added. */
        val V1_TO_V2 = object : Migration(1, 2) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL(
                    "CREATE TABLE IF NOT EXISTS `media` (`id` TEXT NOT NULL, `storeUri` TEXT NOT NULL, `kind` TEXT NOT NULL, " +
                        "`takenAt` INTEGER NOT NULL, `mime` TEXT NOT NULL, `fileName` TEXT, `width` INTEGER, `height` INTEGER, " +
                        "`durationMs` INTEGER, `lat` REAL, `lon` REAL, `positionRead` INTEGER NOT NULL, `previewPath` TEXT, " +
                        "`previewBytes` INTEGER NOT NULL, `previewSha` TEXT, `previewDone` INTEGER NOT NULL, " +
                        "`originalBytes` INTEGER NOT NULL, `originalSha` TEXT, `originalDone` INTEGER NOT NULL, " +
                        "`dropped` INTEGER NOT NULL, `note` TEXT, PRIMARY KEY(`id`))",
                )
                db.execSQL("CREATE UNIQUE INDEX IF NOT EXISTS `index_media_storeUri` ON `media` (`storeUri`)")
            }
        }

        fun get(context: Context): TrackDb = db ?: synchronized(this) {
            db ?: Room.databaseBuilder(context.applicationContext, TrackDb::class.java, "track.db")
                .addMigrations(V1_TO_V2)
                .build().also { db = it }
        }
    }
}
