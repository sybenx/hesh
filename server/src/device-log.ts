// POST /api/device/log (contract 0.9.12): a phone's latest tracker log, kept
// as one plain file per device under <dataDir>/logs so the host can read it
// over ssh. Replaced on every send; never in the database.
import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The contract's limit for one log, bytes. */
export const DEVICE_LOG_MAX_BYTES = 512 * 1024;

/** A file name part: letters, digits, dot, dash and underscore only. */
function part(s: string): string {
  return s.normalize('NFKD').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+|_+$/g, '').slice(0, 40) || 'rider';
}

export function deviceLogPath(dataDir: string, riderName: string, deviceId: string): string {
  return join(dataDir, 'logs', `${part(riderName)}-${part(deviceId)}.txt`);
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
