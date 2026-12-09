// Raw motion files (contract 0.9.16): what the phones' accelerometer,
// gyroscope and barometer saw while Riding, kept as plain files under
// <dataDir>/motion so they can be studied on the host. Never in the database:
// an upload in progress lives in motion/.incoming as <id>.part plus its
// declaration <id>.json; a finished one moves to
// motion/<rider>/<device>/<date>/<start>_<id8>.hmot.gz and leaves <id>.done.json
// behind for a while so a phone's retry is answered as complete.
import { createHash } from 'node:crypto';
import {
  chmodSync, closeSync, createReadStream, existsSync, ftruncateSync, mkdirSync, openSync, readdirSync, readFileSync,
  renameSync, rmSync, statfsSync, statSync, writeFileSync, writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { filePart } from './device-log.js';
import { MediaError } from './media.js';
import { localDate } from './time.js';
import type { S } from './contract.js';

export type MotionFileCreate = S['MotionFileCreate'];
export type MotionUpload = S['MotionUpload'];

export interface MotionLimits {
  /** Most bytes one device may send for one date. */
  dayMaxBytes: number;
  /** No more files once the motion folder holds this much. */
  maxBytes: number;
  /** No more files below this much free space. */
  minFreeBytes: number;
}

interface Declared {
  id: string;
  rider_id: string;
  device_id: string;
  /** Relative to the motion folder. */
  path: string;
  bytes: number;
  sha256: string;
  start: number;
  end?: number;
  resort_id?: string;
  created_at: number;
}

const DIR_MODE = 0o755;
const FILE_MODE = 0o644;
/** Unfinished uploads older than this are cleared. */
export const MOTION_INCOMPLETE_MAX_AGE_MS = 7 * 86_400_000;
/** A finished upload's id is remembered this long, so a late retry is answered as complete. */
export const MOTION_DONE_KEEP_MS = 30 * 86_400_000;

/** `20261207T160500Z` */
function stamp(t: number): string {
  return new Date(t).toISOString().replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '');
}

async function sha256File(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest('hex');
}

function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/** Bytes of every file under `dir`, skipping `.incoming`. */
function folderBytes(dir: string): number {
  let total = 0;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    if (e.name === '.incoming') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) total += folderBytes(p);
    else if (e.isFile()) total += sizeOf(p);
  }
  return total;
}

export class MotionFiles {
  readonly root: string;
  private readonly incoming: string;
  private verifying = new Set<string>();
  /** Bytes of finished files, worked out on first use. */
  private total: number | null = null;
  private readmeWritten = false;
  /** Called once a file is complete and filed (wrecks, 0.9.23). */
  onFiled?: (d: Declared) => void;
  /** Free bytes where the files go (replaced in tests). */
  freeBytes: () => number;

  constructor(dataDir: string, public limits: MotionLimits) {
    this.root = join(dataDir, 'motion');
    this.incoming = join(this.root, '.incoming');
    this.freeBytes = () => {
      const s = statfsSync(existsSync(this.root) ? this.root : dataDir);
      return s.bavail * s.bsize;
    };
  }

  private pendingPath(id: string) { return join(this.incoming, `${id}.json`); }
  private donePath(id: string) { return join(this.incoming, `${id}.done.json`); }
  private partPath(id: string) { return join(this.incoming, `${id}.part`); }

  private read(path: string): Declared | null {
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as Declared;
    } catch {
      return null;
    }
  }

  private status(d: Declared, done: boolean): MotionUpload {
    return { id: d.id, offset: done ? d.bytes : Math.min(sizeOf(this.partPath(d.id)), d.bytes), bytes: d.bytes, complete: done };
  }

  /** Bytes already kept or on their way for one device's date folder. */
  private dayBytes(dir: string): number {
    let n = folderBytes(join(this.root, dir));
    let names: string[] = [];
    try { names = readdirSync(this.incoming); } catch { /* nothing on its way */ }
    for (const f of names) {
      if (!f.endsWith('.json') || f.endsWith('.done.json')) continue;
      const d = this.read(join(this.incoming, f));
      if (d && dirname(d.path) === dir) n += d.bytes;
    }
    return n;
  }

  totalBytes(): number {
    if (this.total === null) this.total = folderBytes(this.root);
    return this.total;
  }

  private mkdirs(rel: string): void {
    // Every level readable on the host, including ones made before.
    let p = this.root;
    mkdirSync(p, { recursive: true, mode: DIR_MODE });
    try { chmodSync(p, DIR_MODE); } catch { /* not ours to change */ }
    for (const seg of rel.split('/')) {
      if (!seg) continue;
      p = join(p, seg);
      if (!existsSync(p)) mkdirSync(p, { mode: DIR_MODE });
      try { chmodSync(p, DIR_MODE); } catch { /* not ours to change */ }
    }
  }

  /** Step 1: declare a file, or ask how much of it the server has. */
  declare(rider: { id: string; name: string }, deviceId: string, body: MotionFileCreate, timezone: string | null, now = Date.now()): MotionUpload {
    const id = body.id.toLowerCase();
    const prior = this.read(this.donePath(id)) ?? this.read(this.pendingPath(id));
    if (prior) {
      if (prior.rider_id !== rider.id || prior.bytes !== body.bytes || prior.sha256 !== body.sha256) {
        throw new MediaError(409, 'spec_conflict', 'This motion file was declared differently before.');
      }
      return this.status(prior, existsSync(this.donePath(id)));
    }
    let date: string;
    try {
      date = localDate(body.start, timezone ?? 'UTC');
    } catch {
      date = localDate(body.start, 'UTC');
    }
    const dir = `${filePart(rider.name)}/${filePart(deviceId)}/${date}`;
    if (this.dayBytes(dir) + body.bytes > this.limits.dayMaxBytes) {
      throw new MediaError(413, 'too_large', `This device has sent its most motion data for ${date}.`);
    }
    const free = this.freeBytes();
    if (free - body.bytes < this.limits.minFreeBytes) {
      throw new MediaError(507, 'server_error', `The server is low on space (${Math.round(free / 1024 ** 2)} MB free); motion files wait on the phone.`);
    }
    if (this.totalBytes() + body.bytes > this.limits.maxBytes) {
      throw new MediaError(507, 'server_error', 'The server keeps no more motion files for now; they wait on the phone.');
    }
    const d: Declared = {
      id, rider_id: rider.id, device_id: deviceId,
      path: `${dir}/${stamp(body.start)}_${id.slice(0, 8)}.hmot.gz`,
      bytes: body.bytes, sha256: body.sha256, start: body.start, created_at: now,
    };
    if (body.end !== undefined) d.end = body.end;
    if (body.resort_id !== undefined) d.resort_id = body.resort_id;
    this.mkdirs('.incoming');
    writeFileSync(this.pendingPath(id), JSON.stringify(d), { mode: FILE_MODE });
    return this.status(d, false);
  }

  /** Step 2: append one chunk. The chunk that reaches the declared size is checked and filed. */
  async append(riderId: string, rawId: string, offset: number, chunk: Buffer, maxChunk: number): Promise<MotionUpload> {
    const id = rawId.toLowerCase();
    const done = this.read(this.donePath(id));
    if (done && done.rider_id === riderId) {
      if (offset !== done.bytes || chunk.length) throw new MediaError(409, 'offset_mismatch', 'The server already has all of this file.', done.bytes);
      return this.status(done, true);
    }
    const d = this.read(this.pendingPath(id));
    if (!d || d.rider_id !== riderId) throw new MediaError(404, 'not_found', 'No such motion file; declare it first.');
    const part = this.partPath(id);
    const have = Math.min(sizeOf(part), d.bytes);
    if (this.verifying.has(id) || offset !== have) throw new MediaError(409, 'offset_mismatch', 'Upload-Offset does not match.', have);
    if (chunk.length > maxChunk) throw new MediaError(413, 'too_large', 'Chunk is larger than max_chunk_bytes.');
    if (have + chunk.length > d.bytes) throw new MediaError(413, 'too_large', 'Chunk goes past the declared size.');
    if (!chunk.length) return this.status(d, false);
    const fd = openSync(part, existsSync(part) ? 'r+' : 'w', FILE_MODE);
    try {
      ftruncateSync(fd, have);
      writeSync(fd, chunk, 0, chunk.length, have);
    } finally {
      closeSync(fd);
    }
    const next = have + chunk.length;
    if (next < d.bytes) return this.status(d, false);
    this.verifying.add(id);
    let sum: string;
    try {
      sum = await sha256File(part);
    } finally {
      this.verifying.delete(id);
    }
    if (sum !== d.sha256) {
      rmSync(part, { force: true });
      throw new MediaError(422, 'checksum_mismatch', 'The file does not match its sha256; start again from 0.', 0);
    }
    this.mkdirs(dirname(d.path));
    const final = join(this.root, d.path);
    renameSync(part, final);
    try { chmodSync(final, FILE_MODE); } catch { /* still filed */ }
    writeFileSync(this.donePath(id), JSON.stringify(d), { mode: FILE_MODE });
    rmSync(this.pendingPath(id), { force: true });
    this.total = this.totalBytes() + d.bytes;
    this.writeReadme();
    this.onFiled?.(d);
    return this.status(d, true);
  }

  /** Clears unfinished uploads and old finished ids. Run at start. */
  sweep(now = Date.now()): { removed: number } {
    let removed = 0;
    let names: string[] = [];
    try { names = readdirSync(this.incoming); } catch { return { removed }; }
    for (const f of names) {
      const p = join(this.incoming, f);
      if (f.endsWith('.done.json')) {
        const d = this.read(p);
        if (!d || now - d.created_at > MOTION_DONE_KEEP_MS) rmSync(p, { force: true });
      } else if (f.endsWith('.json')) {
        const d = this.read(p);
        if (!d || now - d.created_at > MOTION_INCOMPLETE_MAX_AGE_MS) {
          rmSync(p, { force: true });
          if (d) rmSync(this.partPath(d.id), { force: true });
          removed++;
        }
      } else if (f.endsWith('.part') && !existsSync(this.pendingPath(f.slice(0, -5)))) {
        rmSync(p, { force: true });
      }
    }
    this.total = null;
    if (existsSync(this.root)) this.writeReadme();
    return { removed };
  }

  private writeReadme(): void {
    if (this.readmeWritten) return;
    const p = join(this.root, 'README.md');
    try {
      if (!existsSync(p) || readFileSync(p, 'utf8') !== MOTION_README) writeFileSync(p, MOTION_README, { mode: FILE_MODE });
      chmodSync(p, FILE_MODE);
      this.readmeWritten = true;
    } catch { /* the files matter more than their description */ }
  }
}

export const MOTION_README = `# Raw motion files

What each phone's accelerometer, gyroscope and barometer saw while it was
recording a ski day (Riding, and not in battery saver), so the data can be
studied later: wrecks, landings, turns. Contract 0.9.16, \`POST /api/motion\`.
The server reads each finished file for hard jolts (contract 0.9.23), which
show on the map as wrecks when the rider stopped right after.

Layout: \`<rider name>/<device id>/<date>/<start>_<id8>.hmot.gz\`. \`<date>\` is
the resort's local date; \`<start>\` is when the file begins, in UTC
(\`20261207T160500Z\`). One file covers up to \`motion_chunk_s\` (5 minutes).
\`.incoming/\` holds uploads still on their way.

Limits (server settings): \`MOTION_DAY_MAX_BYTES\` per device per date (256 MiB),
\`MOTION_MAX_BYTES\` for this whole folder (20 GiB), and nothing new while the
data folder has less than \`MOTION_MIN_FREE_BYTES\` free (twice
\`MIN_FREE_BYTES\`, 10 GB), so photos keep their room. Rates and on/off are
the \`motion_*\` tunables (\`cli group tunables\`).

## Format (version 1)

gzip, possibly several members back to back (\`zcat\` and Python's \`gzip\`
read them as one stream). Decompressed, little-endian:

1. \`HESHMOT1\` (8 ASCII bytes), u32 \`n\`, then \`n\` bytes of JSON: the header.
   \`t0\` is the UTC ms the file began, which every record's time counts from; \`recording\` and
   \`seq\` tie the files of one stretch of Riding together; \`accel\`, \`gyro\`,
   \`baro\` give each sensor's \`hz\`, \`scale\`, \`unit\` and what the phone says
   about it (or null when not recorded); \`records\` gives each record kind's
   size in bytes (kind byte included) so unknown kinds can be skipped.
2. Records, each a u8 kind and then:
   - 1, accelerometer: i32 dt, i16 x, y, z. Times \`accel.scale\` = m/s²,
     gravity included (a phone lying face up reads z = +9.81).
   - 2, gyroscope: i32 dt, i16 x, y, z. Times \`gyro.scale\` = rad/s.
   - 3, barometer: i32 dt, f32 hPa.

   Axes are the phone's: x to the right, y up the screen, z out of the
   screen. A record's time is \`t0 + dt / 10\` UTC ms (dt counts tenths of a
   millisecond), the same clock as the track points. dt can be slightly
   negative (readings arrive in batches), and different kinds may
   interleave a few seconds out of order: sort by time if it matters.

## Reading one in Python

\`\`\`python
import gzip, json, struct

def read_hmot(path):
    raw = gzip.open(path).read()
    assert raw[:8] == b'HESHMOT1'
    n = struct.unpack_from('<I', raw, 8)[0]
    head = json.loads(raw[12:12 + n])
    sizes = {int(k): v for k, v in head['records'].items()}
    out = {1: [], 2: [], 3: []}
    i = 12 + n
    while i < len(raw):
        kind = raw[i]
        if kind in (1, 2):
            dt, x, y, z = struct.unpack_from('<ihhh', raw, i + 1)
            s = head['accel' if kind == 1 else 'gyro']['scale']
            out[kind].append((head['t0'] + dt / 10, x * s, y * s, z * s))
        elif kind == 3:
            dt, hpa = struct.unpack_from('<if', raw, i + 1)
            out[3].append((head['t0'] + dt / 10, hpa))
        i += sizes[kind]
    return head, out
\`\`\`

Phones write each gzip member in one go, so a file whose recording was cut
short (the app stopped) simply ends early: the last record's time is when
it stopped.
`;
