import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { Db, migrate } from '../src/core/db';
import { SecretBox } from '../src/core/crypto';
import { configureLogger, createLogger } from '../src/core/logger';
import type { AppContext } from '../src/services/context';
import { loadConfig } from '../src/core/config';
import type { MetadataProvider, PromotionResult, EventResult } from '../src/metadata/provider';

configureLogger('error');

export function tmpDir(prefix = 'wrestlarr-') { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

export function testCtx(over: Partial<AppContext> = {}): AppContext {
  const db = new Db(':memory:');
  migrate(db);
  const dir = tmpDir();
  const config = loadConfig({ WRESTLARR_CONFIG_DIR: dir, WRESTLARR_DISABLE_SCHEDULER: '1' } as any);
  db.run('INSERT INTO settings (key, value) VALUES (?, ?)', 'metadata', JSON.stringify({ skyHookPosters: false }));   // tests never reach the network for artwork
  return {
    db, config, secrets: new SecretBox(Buffer.alloc(32, 7)), log: createLogger('test'), fetch: (() => { throw new Error('network disabled in tests'); }) as any,
    clock: () => new Date('2026-04-20T12:00:00Z'), metadata: [], ...over,
  };
}

export class MockProvider implements MetadataProvider {
  id = 'mock'; label = 'Mock';
  constructor(public promotions: PromotionResult[] = [], public events: EventResult[] = [], public failEvents = false) {}
  async searchPromotions(q: string) { return this.promotions.filter((p) => [p.name, ...p.aliases].some((n) => n.toLowerCase().includes(q.toLowerCase()))); }
  async getPromotion(id: string) { return this.promotions.find((p) => p.externalId === id) ?? null; }
  async listEvents() { if (this.failEvents) throw new Error('provider down'); return this.events; }
}

export const WWE: PromotionResult = { provider: 'mock', externalId: 'wwe-1', name: 'WWE', aliases: ['World Wrestling Entertainment'], country: 'United States', programmes: [{ name: 'Raw' }] };
export const ev = (o: Partial<EventResult> & { externalId: string; name: string }): EventResult => ({ provider: 'mock', promotionExternalId: 'wwe-1', type: 'ppv', status: 'scheduled', ...o });
