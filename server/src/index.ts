import { loadConfig } from './core/config';
import { configureLogger, createLogger } from './core/logger';
import { buildServer } from './api/server';
import { createContext } from './services/bootstrap';
import { ensureDefaultProfiles } from './services/profiles';
import { getApiKey } from './services/settings';
import { startWorker } from './jobs/worker';

async function main() {
  const config = loadConfig();
  configureLogger(config.logLevel);
  const log = createLogger('main');
  const ctx = createContext(config);
  ensureDefaultProfiles(ctx);
  getApiKey(ctx);   // generate on first run
  const app = await buildServer(ctx);
  await app.listen({ port: config.port, host: config.host });
  log.info('Wrestlarr listening', { port: config.port, host: config.host, urlBase: config.urlBase || '/', db: config.dbPath });
  const worker = config.disableScheduler ? null : startWorker(ctx);
  const shutdown = async (sig: string) => {
    log.info('shutting down', { sig });
    await worker?.stop(); await app.close(); ctx.db.close(); process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}
main().catch((e) => { console.error(e); process.exit(1); });
