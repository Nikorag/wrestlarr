import path from 'node:path';

export interface AppConfig {
  port: number;
  host: string;
  configDir: string;
  dbPath: string;
  urlBase: string;          // e.g. "/wrestlarr" when behind a reverse proxy
  secretKey?: string;       // WRESTLARR_SECRET_KEY: overrides generated key file
  apiKey?: string;          // WRESTLARR__API_KEY: pin the API key
  webDir: string;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  disableScheduler: boolean;
  allowInsecureLocalhost: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const configDir = path.resolve(env.WRESTLARR_CONFIG_DIR ?? './config');
  let urlBase = (env.WRESTLARR_URL_BASE ?? '').trim();
  if (urlBase && !urlBase.startsWith('/')) urlBase = '/' + urlBase;
  urlBase = urlBase.replace(/\/+$/, '');
  return {
    port: Number(env.WRESTLARR_PORT ?? 6767),
    host: env.WRESTLARR_HOST ?? '0.0.0.0',
    configDir,
    dbPath: env.WRESTLARR_DB_PATH ?? path.join(configDir, 'wrestlarr.db'),
    urlBase,
    secretKey: env.WRESTLARR_SECRET_KEY,
    apiKey: env.WRESTLARR__API_KEY,
    webDir: path.resolve(env.WRESTLARR_WEB_DIR ?? './dist/web'),
    logLevel: (env.WRESTLARR_LOG_LEVEL as AppConfig['logLevel']) ?? 'info',
    disableScheduler: env.WRESTLARR_DISABLE_SCHEDULER === '1',
    allowInsecureLocalhost: env.WRESTLARR_ALLOW_INSECURE === '1',
  };
}
