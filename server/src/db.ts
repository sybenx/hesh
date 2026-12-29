import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type DB = Database.Database;

const MIGRATIONS: string[] = [
  // 1: Phase 1 storage. Media and message tables are here too so later phases
  // only add columns.
  `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    code_salt TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    palette TEXT NOT NULL,
    tunables TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  );

  CREATE TABLE riders (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL REFERENCES groups(id),
    name TEXT NOT NULL,
    color TEXT NOT NULL,
    avatar_path TEXT,
    media_public INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX riders_name ON riders(group_id, lower(name));
  CREATE UNIQUE INDEX riders_color ON riders(group_id, color);

  CREATE TABLE devices (
    id TEXT PRIMARY KEY,
    rider_id TEXT NOT NULL REFERENCES riders(id),
    platform TEXT NOT NULL,
    device_name TEXT,
    token_hash TEXT NOT NULL UNIQUE,
    push_kind TEXT,
    push_token TEXT,
    push_sub TEXT,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );
  CREATE INDEX devices_rider ON devices(rider_id);

  CREATE TABLE resorts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    timezone TEXT NOT NULL,
    lifts_close TEXT NOT NULL,
    buffer_m REAL NOT NULL,
    boundary TEXT NOT NULL,
    package_version TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE trips (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL REFERENCES groups(id),
    resort_id TEXT NOT NULL REFERENCES resorts(id),
    start_date TEXT NOT NULL,
    end_date TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX trips_group ON trips(group_id, start_date);

  -- src: 0 phone, 1 garmin, 2 owntracks. alt_best is set by processing when
  -- it improves on the GPS altitude. merged = 0 hides a fix the processed
  -- track does not use (phone under Garmin).
  CREATE TABLE points (
    rider_id TEXT NOT NULL,
    src INTEGER NOT NULL,
    t INTEGER NOT NULL,
    trip_id TEXT NOT NULL,
    day TEXT NOT NULL,
    lat REAL NOT NULL,
    lon REAL NOT NULL,
    alt REAL,
    p REAL,
    spd REAL,
    acc REAL,
    alt_best REAL,
    merged INTEGER NOT NULL DEFAULT 1,
    seq INTEGER NOT NULL,
    PRIMARY KEY (rider_id, src, t)
  ) WITHOUT ROWID;
  CREATE INDEX points_day ON points(trip_id, day, rider_id, t);
  CREATE INDEX points_seq ON points(trip_id, day, seq);

  CREATE TABLE batches (
    id TEXT PRIMARY KEY,
    rider_id TEXT NOT NULL,
    lines INTEGER NOT NULL,
    result TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE events (
    id TEXT PRIMARY KEY,
    rider_id TEXT NOT NULL,
    trip_id TEXT NOT NULL,
    day TEXT NOT NULL,
    t INTEGER NOT NULL,
    type TEXT NOT NULL,
    airtime_ms INTEGER,
    state TEXT,
    reason TEXT,
    low_power INTEGER,
    seq INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX events_day ON events(trip_id, day, t);

  CREATE TABLE segments (
    rider_id TEXT NOT NULL,
    trip_id TEXT NOT NULL,
    day TEXT NOT NULL,
    idx INTEGER NOT NULL,
    type TEXT NOT NULL,
    start INTEGER NOT NULL,
    "end" INTEGER NOT NULL,
    osm_id TEXT,
    name TEXT,
    difficulty TEXT,
    vertical_m REAL NOT NULL,
    distance_m REAL NOT NULL,
    top_speed_mps REAL NOT NULL,
    PRIMARY KEY (rider_id, trip_id, day, idx)
  );

  CREATE TABLE day_stats (
    rider_id TEXT NOT NULL,
    trip_id TEXT NOT NULL,
    day TEXT NOT NULL,
    vertical_m REAL NOT NULL,
    distance_m REAL NOT NULL,
    top_speed_mps REAL NOT NULL,
    run_count INTEGER NOT NULL,
    named_runs TEXT NOT NULL,
    biggest_air_ms INTEGER,
    processed_until INTEGER NOT NULL,
    processed_seq INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    PRIMARY KEY (rider_id, trip_id, day)
  );

  CREATE TABLE last_seen (
    rider_id TEXT PRIMARY KEY,
    t INTEGER NOT NULL,
    state TEXT NOT NULL,
    reason TEXT,
    low_power INTEGER,
    batt INTEGER,
    fix TEXT,
    src INTEGER NOT NULL,
    anchor_lat REAL,
    anchor_lon REAL,
    moved_at INTEGER,
    stale INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE media (
    id TEXT PRIMARY KEY,
    rider_id TEXT NOT NULL,
    trip_id TEXT NOT NULL,
    day TEXT NOT NULL,
    kind TEXT NOT NULL,
    taken_at INTEGER NOT NULL,
    lat REAL,
    lon REAL,
    position_source TEXT NOT NULL,
    duration_ms INTEGER,
    width INTEGER,
    height INTEGER,
    file_name TEXT,
    public_override INTEGER,
    preview_spec TEXT NOT NULL,
    preview_offset INTEGER NOT NULL DEFAULT 0,
    original_spec TEXT,
    original_offset INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    seq INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX media_day ON media(trip_id, day, taken_at);

  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    rider_id TEXT NOT NULL,
    group_id TEXT NOT NULL,
    trip_id TEXT,
    day TEXT,
    t INTEGER NOT NULL,
    text TEXT NOT NULL,
    seq INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX messages_group ON messages(group_id, t);
  CREATE INDEX messages_day ON messages(trip_id, day, t);
  `,
  // 2: Phase 2. FIT imports, chat pushes held while a rider rides.
  `
  CREATE TABLE fit_imports (
    id TEXT PRIMARY KEY,
    rider_id TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    result TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (rider_id, sha256)
  );

  CREATE TABLE push_held (
    rider_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (rider_id, message_id)
  );

  CREATE INDEX media_rider ON media(rider_id);
  `,
  // 3: contract 0.2.3, when the rider entered their current state.
  `
  ALTER TABLE last_seen ADD COLUMN state_since INTEGER;
  `,
  // 4: contract 0.2.6. Change number of the last processing that took fixes
  // out of a rider's merged track; a top-up from before it gets the whole track.
  `
  ALTER TABLE day_stats ADD COLUMN reset_seq INTEGER NOT NULL DEFAULT 0;
  `,
  // 5: contract 0.3.0, why a phone cannot record right now.
  `
  ALTER TABLE last_seen ADD COLUMN fault TEXT;
  ALTER TABLE events ADD COLUMN fault TEXT;
  `,
  // 6: contract 0.5, trips build themselves. A trip's days are the dates
  // with data filed under it; its dates are its first and last ride day.
  // Existing trips are recomputed from their data; trips without data go.
  `
  CREATE TABLE trip_days (trip_id TEXT NOT NULL, day TEXT NOT NULL, PRIMARY KEY (trip_id, day)) WITHOUT ROWID;
  INSERT OR IGNORE INTO trip_days SELECT DISTINCT trip_id, day FROM points;
  INSERT OR IGNORE INTO trip_days SELECT DISTINCT trip_id, day FROM events;
  INSERT OR IGNORE INTO trip_days SELECT DISTINCT trip_id, day FROM media WHERE deleted = 0;
  INSERT OR IGNORE INTO trip_days SELECT DISTINCT trip_id, day FROM messages WHERE trip_id IS NOT NULL AND day IS NOT NULL;
  UPDATE trips SET
    start_date = (SELECT MIN(day) FROM trip_days WHERE trip_id = trips.id),
    end_date = (SELECT MAX(day) FROM trip_days WHERE trip_id = trips.id)
  WHERE EXISTS (SELECT 1 FROM trip_days WHERE trip_id = trips.id);
  DELETE FROM trips WHERE NOT EXISTS (SELECT 1 FROM trip_days WHERE trip_id = trips.id);
  CREATE INDEX trips_resort ON trips(group_id, resort_id);
  `,
  // 7: contract 0.6.0. Organizers (each group's first rider to start with)
  // and hidden resorts (private test areas).
  `
  ALTER TABLE riders ADD COLUMN organizer INTEGER NOT NULL DEFAULT 0;
  UPDATE riders SET organizer = 1 WHERE id IN (
    SELECT (SELECT r2.id FROM riders r2 WHERE r2.group_id = g.id ORDER BY r2.created_at, r2.id LIMIT 1) FROM groups g
  );
  ALTER TABLE resorts ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX events_rider ON events(rider_id);
  CREATE INDEX messages_rider ON messages(rider_id);
  `,
  // 8: contract 0.7.0. The resort's own status page, and the newest run and
  // lift status riders shared from it.
  `
  ALTER TABLE resorts ADD COLUMN status_url TEXT;
  UPDATE resorts SET status_url = 'https://www.vail.com/the-mountain/mountain-conditions/terrain-and-lift-status.aspx' WHERE lower(name) = 'vail' AND status_url IS NULL;
  CREATE TABLE resort_status (
    resort_id TEXT PRIMARY KEY,
    source_time INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    body TEXT NOT NULL
  );
  `,
  // 9: contract 0.8.0. The group code as set, for riders to copy; the
  // session resort, current speed and activity, and when the recording
  // began and will end, on each rider's last ping.
  `
  ALTER TABLE groups ADD COLUMN code TEXT;
  ALTER TABLE last_seen ADD COLUMN resort_id TEXT;
  ALTER TABLE last_seen ADD COLUMN speed_mps REAL;
  ALTER TABLE last_seen ADD COLUMN activity TEXT;
  ALTER TABLE last_seen ADD COLUMN recording_since INTEGER;
  ALTER TABLE last_seen ADD COLUMN day_over_at INTEGER;
  -- When a session that began waiting reached its resort; and the
  -- drive-bys found that way (contract 0.8.2), whose data is filed under no
  -- ride day (trip_id '').
  ALTER TABLE last_seen ADD COLUMN arrived_at INTEGER;
  CREATE TABLE drive_bys (
    rider_id TEXT NOT NULL,
    start INTEGER NOT NULL,
    "end" INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX drive_bys_rider ON drive_bys(rider_id, start);
  `,
  // 10: contract 0.8.4. For a rider-day with both phone and Garmin fixes,
  // each source processed on its own (src 0 phone, 1 garmin), kept beside
  // the merged segments and day_stats for a phone vs watch comparison.
  `
  CREATE TABLE source_days (
    rider_id TEXT NOT NULL,
    trip_id TEXT NOT NULL,
    day TEXT NOT NULL,
    src INTEGER NOT NULL,
    stats TEXT NOT NULL,
    segments TEXT NOT NULL,
    PRIMARY KEY (rider_id, trip_id, day, src)
  );
  `,
  // 11: contract 0.9.0. Resorts made from a ski area ("At <ski area>?"),
  // with their full map still building.
  `
  ALTER TABLE resorts ADD COLUMN ski_area_id TEXT;
  ALTER TABLE resorts ADD COLUMN map_building INTEGER NOT NULL DEFAULT 0;
  CREATE UNIQUE INDEX resorts_ski_area ON resorts(ski_area_id) WHERE ski_area_id IS NOT NULL;
  `,
  // 12: contract 0.9.4. Which version of track processing made a day's
  // segments and stats (PROCESSING_VERSION): days made by an older one are
  // processed again on startup.
  `
  ALTER TABLE day_stats ADD COLUMN proc_version INTEGER NOT NULL DEFAULT 0;
  `,
  // 13: contract 0.9.5. Where a rider is after leaving the ski area (live
  // only, never a track point), and when the server got it.
  `
  ALTER TABLE last_seen ADD COLUMN away TEXT;
  ALTER TABLE last_seen ADD COLUMN away_at INTEGER;
  -- Far reports (JSON array, newest last) and when the rider got back to their lodging.
  ALTER TABLE last_seen ADD COLUMN far TEXT;
  ALTER TABLE last_seen ADD COLUMN back_at INTEGER;
  `,
  // 14: contract 0.9.9. "Compare me with the others": 1 yes, 0 no, NULL not asked yet.
  `
  ALTER TABLE riders ADD COLUMN compare INTEGER;
  `,
  // 15: logs for how live tracking went (no contract change, nothing reads
  // them over the API). Every live ping as it arrived: how late positions
  // reach the server, gaps between them, the battery through the day. Each
  // points batch's time span: how far behind the full track was. Each map
  // that watched live: how long it stayed connected and how many pings it got.
  `
  ALTER TABLE batches ADD COLUMN first_t INTEGER;
  ALTER TABLE batches ADD COLUMN last_t INTEGER;
  CREATE TABLE stream_log (
    group_id TEXT NOT NULL,
    rider_id TEXT,
    opened_at INTEGER NOT NULL,
    closed_at INTEGER NOT NULL,
    pings INTEGER NOT NULL,
    agent TEXT
  );
  CREATE INDEX stream_log_opened ON stream_log(opened_at);
  CREATE TABLE live_log (
    rider_id TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    t INTEGER,
    fix_t INTEGER,
    state TEXT NOT NULL,
    batt INTEGER,
    PRIMARY KEY (rider_id, received_at)
  ) WITHOUT ROWID;
  `,
  // 16: contract 0.9.8. A day's moments (moments.ts), found again each
  // time one of its riders is processed; rider_ids is a JSON array.
  `
  CREATE TABLE moments (
    id TEXT PRIMARY KEY,
    trip_id TEXT NOT NULL,
    day TEXT NOT NULL,
    kind TEXT NOT NULL,
    t INTEGER NOT NULL,
    start INTEGER NOT NULL,
    "end" INTEGER NOT NULL,
    rider_ids TEXT NOT NULL,
    lat REAL,
    lon REAL,
    place TEXT,
    what TEXT,
    value REAL,
    feed INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX moments_day ON moments(trip_id, day, t);
  `,
  // 17: contract 0.9.10. "Share my heart rate with the group" (on by
  // default), and what each imported watch file said about each day it
  // covers: heart rate readings (sum and count for the average, the top one
  // and when), calories and effort (training effect). Keyed by file, so
  // importing the same file again changes nothing.
  `
  ALTER TABLE riders ADD COLUMN share_hr INTEGER NOT NULL DEFAULT 1;
  CREATE TABLE watch_days (
    rider_id TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    trip_id TEXT NOT NULL,
    day TEXT NOT NULL,
    hr_sum REAL NOT NULL DEFAULT 0,
    hr_n INTEGER NOT NULL DEFAULT 0,
    hr_max INTEGER,
    hr_max_t INTEGER,
    calories INTEGER,
    effort REAL,
    PRIMARY KEY (rider_id, sha256, trip_id, day)
  );
  CREATE INDEX watch_days_day ON watch_days(trip_id, day);
  `,
  // 18: contract 0.9.11. "Let me know about big moments" (off by default):
  // moment cards as phone alerts (push.ts).
  `
  ALTER TABLE riders ADD COLUMN moment_alerts INTEGER NOT NULL DEFAULT 0;
  `,
  // 19: contract 0.9.15. The rider's latest barometer reading ({t, p} JSON),
  // from a ping's own reading or its fix's, kept across pings without one.
  `
  ALTER TABLE last_seen ADD COLUMN pressure TEXT;
  `,
  // 20: contract 0.9.17. A run's trails in order and its stops partway
  // down, as JSON arrays (NULL for other types and for days processed
  // before; PROCESSING_VERSION 4 redoes those).
  `
  ALTER TABLE segments ADD COLUMN trails TEXT;
  ALTER TABLE segments ADD COLUMN stops TEXT;
  `,
  // 21: contract 0.9.20. How much a rider has skied (NULL until someone
  // says), what the TV leaves out of a trip's show (JSON array of keys, NULL
  // for none), and "did something new" notes, filed under the trip and day
  // the rider they are about was riding at `t`.
  `
  ALTER TABLE riders ADD COLUMN level TEXT;
  ALTER TABLE trips ADD COLUMN tv_hidden TEXT;
  CREATE TABLE notes (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL,
    trip_id TEXT NOT NULL,
    day TEXT NOT NULL,
    rider_id TEXT NOT NULL,
    author_id TEXT NOT NULL,
    t INTEGER NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX notes_day ON notes(trip_id, day, t);
  CREATE INDEX notes_rider ON notes(rider_id);
  `,
  // 22: contract 0.9.23. Hard jolts read from the raw motion files (3 g or
  // more, m/s²), which moments.ts turns into wrecks, and which files have
  // been read (by their path under the motion folder).
  `
  CREATE TABLE motion_jolts (
    rider_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    t INTEGER NOT NULL,
    peak REAL NOT NULL,
    PRIMARY KEY (rider_id, device_id, t)
  );
  CREATE INDEX motion_jolts_t ON motion_jolts(rider_id, t);
  CREATE TABLE motion_scans (
    path TEXT PRIMARY KEY,
    rider_id TEXT NOT NULL,
    scanned_at INTEGER NOT NULL
  );
  `,
  // 23: contract 0.9.24. Around town: where an away position past
  // around_dot_m is (LastSeen.place, JSON), shown instead of the dot.
  `
  ALTER TABLE last_seen ADD COLUMN place TEXT;
  `,
  // 24: contract 0.9.25. The group's named places, and where and since when
  // an away rider has stayed put (JSON { lat, lon, t }).
  `
  CREATE TABLE spots (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL,
    name TEXT NOT NULL,
    lat REAL NOT NULL,
    lon REAL NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX spots_group ON spots(group_id);
  ALTER TABLE last_seen ADD COLUMN here TEXT;
  `,
  // 25: contract 0.9.29. The phone's latest PhoneHealth (JSON). When its
  // tracker was last heard from goes in last_used_at, unused until now.
  `
  ALTER TABLE devices ADD COLUMN health TEXT;
  `,
  // 26: contract 0.9.32. Ski days (dates and rider_ids are JSON arrays), and
  // each rider's own drive on one: where it stands, and its positions.
  `
  CREATE TABLE ski_days (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL,
    resort_id TEXT NOT NULL,
    dates TEXT NOT NULL,
    rider_ids TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX ski_days_group ON ski_days(group_id);
  CREATE TABLE drives (
    rider_id TEXT NOT NULL,
    day TEXT NOT NULL,
    resort_id TEXT NOT NULL,
    home_lat REAL,
    home_lon REAL,
    start_m REAL,
    left_at INTEGER,
    reached_at INTEGER,
    on_at INTEGER,
    back_at INTEGER,
    reports TEXT NOT NULL,
    PRIMARY KEY (rider_id, day)
  );
  CREATE TABLE drive_points (
    rider_id TEXT NOT NULL,
    day TEXT NOT NULL,
    t INTEGER NOT NULL,
    lat REAL NOT NULL,
    lon REAL NOT NULL,
    acc REAL,
    PRIMARY KEY (rider_id, day, t)
  ) WITHOUT ROWID;
  `,
];

/** Opens the database and brings it up to date (`upTo`: stop at that version, for tests). */
export function openDb(path: string, upTo = MIGRATIONS.length): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  migrate(db, upTo);
  return db;
}

function migrate(db: DB, upTo: number): void {
  const current = db.pragma('user_version', { simple: true }) as number;
  for (let v = current; v < Math.min(upTo, MIGRATIONS.length); v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}

/**
 * Monotonic change counter. Every stored or changed row carries the value at
 * its write; a day's `cursor` is the counter when the response was built.
 * The counter is saved in `meta` on every step, so it never goes back after a
 * restart, even when a step stored no row (an open map's cursor stays valid).
 */
export class Seq {
  private value: number;
  private save: Database.Statement;
  constructor(db: DB) {
    const row = db
      .prepare(
        `SELECT MAX(m) AS m FROM (
          SELECT MAX(seq) AS m FROM points UNION ALL
          SELECT MAX(seq) FROM events UNION ALL
          SELECT MAX(seq) FROM day_stats UNION ALL
          SELECT MAX(seq) FROM media UNION ALL
          SELECT MAX(seq) FROM messages UNION ALL
          SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'seq')`,
      )
      .get() as { m: number | null };
    this.value = row.m ?? 0;
    this.save = db.prepare(`INSERT INTO meta (key, value) VALUES ('seq', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  }
  next(): number {
    this.value++;
    this.save.run(String(this.value));
    return this.value;
  }
  current(): number {
    return this.value;
  }
}

export function getMeta(db: DB, key: string): string | null {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setMeta(db: DB, key: string, value: string): void {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}
