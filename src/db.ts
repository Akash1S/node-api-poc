import { Pool, PoolClient, QueryResult } from 'pg';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import { dbQueryDuration } from './metrics';

export const pool = new Pool({
  host:     process.env.POSTGRES_HOST     ?? 'localhost',
  port:     Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB       ?? 'apidb',
  user:     process.env.POSTGRES_USER     ?? 'postgres',
  password: process.env.POSTGRES_PASSWORD ?? 'postgres',
  max:      parseInt(process.env.POSTGRES_POOL_MAX ?? '10', 10) || 10,
});

// ── Pool event logging (captured by Niriksha enableLogs) ─────
pool.on('connect', () => {
  console.log(JSON.stringify({ type: 'db_pool', event: 'connect', total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount, timestamp: new Date().toISOString() }));
});

pool.on('remove', () => {
  console.log(JSON.stringify({ type: 'db_pool', event: 'remove', total: pool.totalCount, idle: pool.idleCount, timestamp: new Date().toISOString() }));
});

pool.on('error', (err) => {
  console.error(JSON.stringify({ type: 'db_pool', event: 'error', message: err.message, timestamp: new Date().toISOString() }));
});

// ── Timed query wrapper — records duration + adds DB span attrs
type Queryable = {
  query: (text: string, params?: any[]) => Promise<QueryResult>;
};

async function runQuery(db: Queryable, text: string, params?: any[]): Promise<QueryResult> {
  const operation = text.trim().split(/\s+/)[0].toUpperCase(); // SELECT / INSERT / UPDATE / DELETE
  const startMs   = Date.now();

  const span = trace.getActiveSpan();
  if (span) {
    span.setAttribute('db.operation', operation);
    span.setAttribute('db.statement',  text.length > 200 ? text.slice(0, 200) + '…' : text);
    span.setAttribute('db.pool.total',   pool.totalCount);
    span.setAttribute('db.pool.idle',    pool.idleCount);
    span.setAttribute('db.pool.waiting', pool.waitingCount);
  }

  try {
    const result  = await db.query(text, params);
    const duration = Date.now() - startMs;
    dbQueryDuration.record(duration, { operation });
    if (span) {
      span.setAttribute('db.rows_affected', result.rowCount ?? 0);
      span.setAttribute('db.duration_ms',   duration);
    }
    // Log slow queries (> 500ms)
    if (duration > 500) {
      console.warn(JSON.stringify({ type: 'slow_query', operation, duration_ms: duration, query: text.slice(0, 200), timestamp: new Date().toISOString() }));
    }
    return result;
  } catch (err: any) {
    if (span) span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
    console.error(JSON.stringify({ type: 'db_error', operation, message: err.message, query: text.slice(0, 200), timestamp: new Date().toISOString() }));
    throw err;
  }
}

export async function query(text: string, params?: any[]): Promise<QueryResult> {
  return runQuery(pool, text, params);
}

export async function withTransaction<T>(
  fn: (tx: { query: (text: string, params?: any[]) => Promise<QueryResult> }) => Promise<T>,
): Promise<T> {
  const client: PoolClient = await pool.connect();

  try {
    await runQuery(client, 'BEGIN');
    const result = await fn({ query: (text, params) => runQuery(client, text, params) });
    await runQuery(client, 'COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr: any) {
      console.error(JSON.stringify({
        type: 'db_transaction',
        event: 'rollback_failed',
        message: rollbackErr.message,
        timestamp: new Date().toISOString(),
      }));
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function initDb(): Promise<void> {
  await query(`
    CREATE TABLE IF NOT EXISTS users (
      id         SERIAL PRIMARY KEY,
      name       TEXT        NOT NULL,
      email      TEXT UNIQUE NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS products (
      id          SERIAL PRIMARY KEY,
      name        TEXT           NOT NULL,
      description TEXT,
      price       NUMERIC(10,2)  NOT NULL CHECK (price >= 0),
      stock       INTEGER        NOT NULL DEFAULT 0 CHECK (stock >= 0),
      created_at  TIMESTAMPTZ    DEFAULT NOW()
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS orders (
      id          SERIAL PRIMARY KEY,
      user_id     INTEGER        NOT NULL REFERENCES users(id)    ON DELETE CASCADE,
      product_id  INTEGER        NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      quantity    INTEGER        NOT NULL CHECK (quantity > 0),
      total_price NUMERIC(10,2)  NOT NULL,
      status      TEXT           NOT NULL DEFAULT 'confirmed',
      created_at  TIMESTAMPTZ    DEFAULT NOW()
    )
  `);

  console.log(JSON.stringify({ type: 'db_init', status: 'ready', tables: ['users', 'products', 'orders'], timestamp: new Date().toISOString() }));
}

export async function closeDb(): Promise<void> {
  await pool.end();
}
