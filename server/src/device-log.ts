// POST /api/device/log (contract 0.9.12): a phone's latest tracker log, kept
// as one plain file per device under <dataDir>/logs so the host can read it
// over ssh. Replaced on every send; never in the database.
import { appendFileSync, chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The contract's limit for one log, bytes. */
export const DEVICE_LOG_MAX_BYTES = 512 * 1024;

/** A file name part: letters, digits, dot, dash and underscore only. */
export function filePart(s: string): string {
  return s.normalize('NFKD').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+|_+$/g, '').slice(0, 40) || 'rider';
}

export function deviceLogPath(dataDir: string, riderName: string, deviceId: string): string {
  return join(dataDir, 'logs', `${filePart(riderName)}-${filePart(deviceId)}.txt`);
}

/** Writes the log (its newest part when over the limit), readable by every user on the host. Returns the path. */
export function saveDeviceLog(dataDir: string, riderName: string, deviceId: string, body: Buffer): string {
  const dir = join(dataDir, 'logs');
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  try { chmodSync(dir, 0o755); } catch { /* not ours to change: the file still gets written */ }
  const data = body.length > DEVICE_LOG_MAX_BYTES ? body.subarray(body.length - DEVICE_LOG_MAX_BYTES) : body;
  const path = deviceLogPath(dataDir, riderName, deviceId);
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, data, { mode: 0o644 });
  chmodSync(tmp, 0o644);
  renameSync(tmp, path);
  return path;
}

// POST /api/device/frames (contract 0.9.14): how smoothly the map drew, per
// view. One JSON line per report, appended to <dataDir>/logs/frames-<rider>.jsonl
// so the host can read it over ssh. Never in the database.

/** The newest part of a rider's frame file that is kept, bytes. */
export const FRAMES_FILE_MAX_BYTES = 1024 * 1024;

export function framesPath(dataDir: string, riderName: string): string {
  return join(dataDir, 'logs', `frames-${filePart(riderName)}.jsonl`);
}

/** Appends one report line, trimming the file to its newest whole lines past the limit. Returns the path. */
export function saveFrameReport(dataDir: string, riderName: string, line: Record<string, unknown>): string {
  const dir = join(dataDir, 'logs');
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  try { chmodSync(dir, 0o755); } catch { /* not ours to change: the file still gets written */ }
  const path = framesPath(dataDir, riderName);
  appendFileSync(path, `${JSON.stringify(line)}\n`, { mode: 0o644 });
  if (statSync(path).size > FRAMES_FILE_MAX_BYTES) {
    const all = readFileSync(path);
    let from = all.length - Math.floor(FRAMES_FILE_MAX_BYTES * 0.75);
    from = all.indexOf(0x0a, from) + 1;
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, all.subarray(from), { mode: 0o644 });
    renameSync(tmp, path);
  }
  try { chmodSync(path, 0o644); } catch { /* still written */ }
  return path;
}
