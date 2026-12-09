import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { scheduleBackups } from './backup.js';

const cfg = loadConfig();
const { app, ctx } = await buildApp(cfg);

// One bad request must never take the server down unnoticed.
process.on('uncaughtException', (err) => app.log.error({ err }, 'uncaught exception'));
process.on('unhandledRejection', (err) => app.log.error({ err }, 'unhandled rejection'));

const swept = ctx.media.sweepIncomplete(3 * 86_400_000);
if (swept.removed || swept.reset) app.log.info(swept, 'cleared unfinished uploads older than 3 days');
const motionSwept = ctx.motion.sweep();
if (motionSwept.removed) app.log.info(motionSwept, 'cleared unfinished motion uploads older than 7 days');

// A consistent snapshot now and every day at BACKUP_HOUR, the newest BACKUP_KEEP kept.
const stopBackups = cfg.backupKeep > 0 ? scheduleBackups(ctx.db, cfg.dataDir, cfg.backupKeep, cfg.backupHour, app.log) : () => {};

const queued = ctx.processor.catchUp();
if (queued) app.log.info({ queued }, 'queued unprocessed days');

// Motion files not yet read for wrecks (sent before 0.9.23), in the background.
void ctx.wrecks.catchUp().then((n) => { if (n) app.log.info({ files: n }, 'read motion files for wrecks'); });

let closing = false;
const shutdown = async (signal: string) => {
  if (closing) return;
  closing = true;
  // Pending processing is not flushed: catchUp() redoes it on the next start.
  app.log.info({ signal }, 'shutting down');
  stopBackups();
  await app.close();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await app.listen({ port: cfg.port, host: cfg.host });
