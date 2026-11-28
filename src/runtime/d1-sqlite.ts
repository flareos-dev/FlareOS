import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1DatabaseLike, D1PreparedStatementLike } from '../worker/types';

class SqlitePreparedStatement implements D1PreparedStatementLike {
  private readonly db: DatabaseSync;
  private readonly query: string;
  private readonly params: unknown[];

  constructor(db: DatabaseSync, query: string, params: unknown[] = []) {
    this.db = db;
    this.query = query;
    this.params = params;
  }

  bind(...values: unknown[]): D1PreparedStatementLike {
    return new SqlitePreparedStatement(this.db, this.query, values);
  }

  private normalizeParams(): Array<string | number | Uint8Array | null> {
    return this.params.map((v) => {
      if (v === undefined || v === null) return null;
      if (typeof v === 'boolean') return v ? 1 : 0;
      if (typeof v === 'string' || typeof v === 'number' || v instanceof Uint8Array) return v;
      return String(v);
    });
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const stmt = this.db.prepare(this.query);
    const row = stmt.get(...this.normalizeParams()) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (colName) {
      return (row[colName] as T) ?? null;
    }
    return row as T;
  }

  async all<T = Record<string, unknown>>(): Promise<{
    results: T[];
    success: boolean;
    meta?: Record<string, unknown>;
  }> {
    const stmt = this.db.prepare(this.query);
    const results = stmt.all(...this.normalizeParams()) as T[];
    return { results, success: true };
  }

  async run(): Promise<{ success: boolean; meta?: { changes?: number; last_row_id?: number } }> {
    const stmt = this.db.prepare(this.query);
    const res = stmt.run(...this.normalizeParams());
    return {
      success: true,
      meta: {
        changes: Number(res.changes ?? 0),
        last_row_id: Number(res.lastInsertRowid ?? 0),
      },
    };
  }
}

export class LocalD1Database implements D1DatabaseLike {
  public readonly raw: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.raw = new DatabaseSync(dbPath);
    this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  }

  prepare(query: string): D1PreparedStatementLike {
    return new SqlitePreparedStatement(this.raw, query);
  }

  async batch<T = unknown>(statements: D1PreparedStatementLike[]): Promise<T[]> {
    const results: T[] = [];
    this.raw.exec('BEGIN');
    try {
      for (const stmt of statements) {
        results.push((await stmt.all()) as T);
      }
      this.raw.exec('COMMIT');
      return results;
    } catch (err) {
      this.raw.exec('ROLLBACK');
      throw err;
    }
  }

  async exec(query: string): Promise<unknown> {
    this.raw.exec(query);
    return { success: true };
  }

  applyMigrations(migrationsDir: string): void {
    if (!fs.existsSync(migrationsDir)) return;
    this.raw.exec(
      `CREATE TABLE IF NOT EXISTS _wm_migrations (
        name TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      );`
    );

    const appliedRows = this.raw.prepare(`SELECT name FROM _wm_migrations`).all() as Array<{ name: string }>;
    const applied = new Set(appliedRows.map((r) => r.name));

    // Handle pre-existing database created before _wm_migrations existed
    if (applied.size === 0) {
      const usersTable = this.raw
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'users'`)
        .get() as { name?: string } | undefined;
      if (usersTable?.name) {
        this.raw
          .prepare(`INSERT OR IGNORE INTO _wm_migrations (name, applied_at) VALUES (?, ?)`)
          .run('0001_initial.sql', new Date().toISOString());
        applied.add('0001_initial.sql');
      }
    }

    const files = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      this.raw.exec('BEGIN');
      try {
        this.raw.exec(sql);
        this.raw
          .prepare(`INSERT INTO _wm_migrations (name, applied_at) VALUES (?, ?)`)
          .run(file, new Date().toISOString());
        this.raw.exec('COMMIT');
      } catch (err) {
        this.raw.exec('ROLLBACK');
        throw err;
      }
    }
  }
}
