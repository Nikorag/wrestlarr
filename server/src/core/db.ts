import { createRequire } from 'node:module';
import type { DatabaseSync as DatabaseSyncT, SQLInputValue } from 'node:sqlite';
// Loaded via require so bundlers/test runners that don't know the `node:sqlite` builtin leave it alone.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

export type Row = Record<string, any>;

export class Db {
  readonly raw: DatabaseSyncT;
  constructor(file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.raw = new DatabaseSync(file);
    this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  }
  all<T = Row>(sql: string, ...params: SQLInputValue[]): T[] { return this.raw.prepare(sql).all(...params) as T[]; }
  get<T = Row>(sql: string, ...params: SQLInputValue[]): T | undefined { return this.raw.prepare(sql).get(...params) as T | undefined; }
  run(sql: string, ...params: SQLInputValue[]) { return this.raw.prepare(sql).run(...params); }
  exec(sql: string) { this.raw.exec(sql); }
  /** Run fn inside a transaction; nested calls join the outer transaction. */
  private depth = 0;
  tx<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.raw.exec('BEGIN IMMEDIATE');
    this.depth++;
    try { const r = fn(); this.raw.exec('COMMIT'); return r; }
    catch (e) { this.raw.exec('ROLLBACK'); throw e; }
    finally { this.depth--; }
  }
  close() { this.raw.close(); }
}

export const uuid = () => crypto.randomUUID();
export const now = () => new Date().toISOString();
export const j = (v: unknown) => JSON.stringify(v ?? null);
export function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (s == null || s === '') return fallback;
  try { return JSON.parse(s) as T; } catch { return fallback; }
}

export function migrate(db: Db, dir?: string) {
  const migDir = dir ?? findMigrationsDir();
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const applied = new Set(db.all<{ name: string }>('SELECT name FROM schema_migrations').map((r) => r.name));
  const files = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) {
    if (applied.has(f)) continue;
    const sql = fs.readFileSync(path.join(migDir, f), 'utf8');
    db.tx(() => { db.exec(sql); db.run('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)', f, now()); });
  }
}

function findMigrationsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [process.env.WRESTLARR_MIGRATIONS_DIR, path.resolve(here, '../../migrations'), path.resolve(here, '../migrations'), path.resolve('server/migrations'), path.resolve('migrations')];
  for (const c of candidates) if (c && fs.existsSync(c)) return c;
  throw new Error('migrations directory not found');
}

export function openDb(file: string): Db { const d = new Db(file); migrate(d); return d; }
