import type { Db } from '../core/db';
import type { AppConfig } from '../core/config';
import type { SecretBox } from '../core/crypto';
import type { Logger } from '../core/logger';
import type { NotificationKind } from '../domain/types';
import type { MetadataProvider } from '../metadata/provider';

export type FetchLike = typeof fetch;

export interface AppContext {
  db: Db;
  config: AppConfig;
  secrets: SecretBox;
  log: Logger;
  fetch: FetchLike;            // injectable for tests
  clock: () => Date;           // injectable for tests
  metadata: MetadataProvider[];   // pluggable metadata providers
  notifier?: { notify(kind: NotificationKind['kind'], title: string, message: string, data?: object): Promise<void> };
}
