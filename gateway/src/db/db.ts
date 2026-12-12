import { mkdirSync } from 'node:fs';
import pg from 'pg';

/**
 * Thin database abstraction so the gateway runs on real PostgreSQL (production / Docker) and on an
 * embedded PGlite (WASM Postgres) for zero-install local runs and fast tests. Both speak the same SQL.
 */

export interface Queryable {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Queryable {
  kind: 'postgres' | 'pglite';
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

// int8 (BIGINT) arrives as a string by default; all our values stay far below 2^53.
pg.types.setTypeParser(20, (v) => Number(v));

export async function createDb(url: string): Promise<Db> {
  if (url.startsWith('pglite://')) return createPglite(url.slice('pglite://'.length));
  return createPostgres(url);
}

async function createPostgres(url: string): Promise<Db> {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  await pool.query('SELECT 1'); // fail fast with a clear error if the database is unreachable
  return {
    kind: 'postgres',
    async query(sql, params) {
      return (await pool.query(sql, params as any[])).rows;
    },
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn({ query: async (sql, params) => (await client.query(sql, params as any[])).rows });
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

async function createPglite(location: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  const inMemory = location === '' || location === 'memory';
  if (!inMemory) mkdirSync(location, { recursive: true });
  const db = inMemory ? new PGlite() : new PGlite(location);
  await db.waitReady;
  return {
    kind: 'pglite',
    async query(sql, params) {
      return (await db.query(sql, params as any[])).rows as any[];
    },
    async tx(fn) {
      return db.transaction(async (t) => fn({ query: async (sql, params) => (await t.query(sql, params as any[])).rows as any[] }));
    },
    close: () => db.close(),
  };
}
