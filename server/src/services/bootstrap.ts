import { openDb } from '../core/db';
import { SecretBox } from '../core/crypto';
import { createLogger } from '../core/logger';
import type { AppConfig } from '../core/config';
import type { AppContext, FetchLike } from './context';
import { CatalogueProvider } from '../metadata/catalogue';
import { TheSportsDbProvider } from '../metadata/thesportsdb';
import { WikipediaProvider } from '../metadata/wikipedia';
import { getSetting } from './settings';
import { createNotifier } from '../notifications/service';

export function createContext(config: AppConfig, overrides: Partial<AppContext> = {}): AppContext {
  const db = overrides.db ?? openDb(config.dbPath);
  const secrets = overrides.secrets ?? SecretBox.load(config.configDir, config.secretKey);
  const fetchImpl: FetchLike = overrides.fetch ?? ((...a) => fetch(...a));
  const ctx: AppContext = {
    db, config, secrets, log: createLogger('wrestlarr'), fetch: fetchImpl, clock: () => new Date(), metadata: [], ...overrides,
  };
  if (!overrides.metadata) {
    const providers = [new CatalogueProvider(), new TheSportsDbProvider((...a) => ctx.fetch(...a), () => getSetting(ctx, 'metadata').theSportsDbKey), new WikipediaProvider((...a) => ctx.fetch(...a), () => ctx.clock().getTime())];
    const enabled = getSetting(ctx, 'metadata').enabledProviders;
    ctx.metadata = providers.filter((p) => enabled.includes(p.id));
  }
  if (!overrides.notifier) ctx.notifier = createNotifier(() => ctx);
  return ctx;
}
