import { Pool, PoolClient, QueryResult } from 'pg';
import { trace, SpanStatusCode, context, SpanKind } from '@opentelemetry/api';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { dbQueryDuration } from './metrics';

const tracer    = trace.getTracer('node-api-poc-db', '1.0.0');
const otelLogger = logs.getLogger('node-api-poc-db', '1.0.0');

const DB_NAME = process.env.POSTGRES_DB ?? 'apidb';
const DB_USER = process.env.POSTGRES_USER ?? 'postgres';
const DB_HOST = process.env.POSTGRES_HOST ?? 'localhost';

function extractTable(sql: string): string {
  const m = sql.match(/(?:FROM|INTO|UPDATE|TABLE)\s+"?(\w+)"?/i);
  return m ? m[1] : 'unknown';
}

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
  otelLogger.emit({ severityNumber: SeverityNumber.INFO, severityText: 'INFO', body: 'db_pool_connect', attributes: { 'db.pool.total': pool.totalCount, 'db.pool.idle': pool.idleCount, 'db.pool.waiting': pool.waitingCount }, context: context.active() });
});

pool.on('remove', () => {
  console.log(JSON.stringify({ type: 'db_pool', event: 'remove', total: pool.totalCount, idle: pool.idleCount, timestamp: new Date().toISOString() }));
  otelLogger.emit({ severityNumber: SeverityNumber.INFO, severityText: 'INFO', body: 'db_pool_remove', attributes: { 'db.pool.total': pool.totalCount, 'db.pool.idle': pool.idleCount }, context: context.active() });
});

pool.on('error', (err) => {
  console.error(JSON.stringify({ type: 'db_pool', event: 'error', message: err.message, timestamp: new Date().toISOString() }));
  otelLogger.emit({ severityNumber: SeverityNumber.ERROR, severityText: 'ERROR', body: 'db_pool_error', attributes: { 'error.message': err.message }, context: context.active() });
});

// ── Timed query wrapper — creates a child DB span per query ──
type Queryable = {
  query: (text: string, params?: any[]) => Promise<QueryResult>;
};

async function runQuery(db: Queryable, text: string, params?: any[]): Promise<QueryResult> {
  const operation = text.trim().split(/\s+/)[0].toUpperCase();
  const table     = extractTable(text);
  const statement = text.length > 300 ? text.slice(0, 300) + '…' : text;
  const spanName  = `${operation} ${table}`;

  return tracer.startActiveSpan(spanName, { kind: SpanKind.CLIENT }, async (dbSpan) => {
    // OTel DB semantic conventions
    dbSpan.setAttribute('db.system',       'postgresql');
    dbSpan.setAttribute('db.name',         DB_NAME);
    dbSpan.setAttribute('db.user',         DB_USER);
    dbSpan.setAttribute('db.server.address', DB_HOST);
    dbSpan.setAttribute('db.operation',    operation);
    dbSpan.setAttribute('db.sql.table',    table);
    dbSpan.setAttribute('db.statement',    statement);
    dbSpan.setAttribute('db.pool.total',   pool.totalCount);
    dbSpan.setAttribute('db.pool.idle',    pool.idleCount);
    dbSpan.setAttribute('db.pool.waiting', pool.waitingCount);

    const startMs = Date.now();
    try {
      const result   = await db.query(text, params);
      const duration = Date.now() - startMs;

      dbSpan.setAttribute('db.rows_affected', result.rowCount ?? 0);
      dbSpan.setAttribute('db.duration_ms',   duration);
      dbSpan.setStatus({ code: SpanStatusCode.OK });
      dbQueryDuration.record(duration, { operation, table });

      const severity = duration > 500 ? SeverityNumber.WARN : SeverityNumber.INFO;
      const logType  = duration > 500 ? 'slow_query' : 'db_query';

      if (duration > 500) {
        console.warn(JSON.stringify({ type: logType, operation, table, duration_ms: duration, query: statement, timestamp: new Date().toISOString() }));
      }

      otelLogger.emit({
        severityNumber: severity,
        severityText:   duration > 500 ? 'WARN' : 'INFO',
        body:           logType,
        attributes: {
          'db.system':       'postgresql',
          'db.operation':    operation,
          'db.sql.table':    table,
          'db.statement':    statement,
          'db.duration_ms':  duration,
          'db.rows_affected': result.rowCount ?? 0,
          'db.pool.total':   pool.totalCount,
        },
        context: context.active(),
      });

      return result;
    } catch (err: any) {
      const duration = Date.now() - startMs;
      dbSpan.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      dbSpan.setAttribute('db.duration_ms', duration);
      dbSpan.setAttribute('error.type',     err.code ?? 'db_error');

      console.error(JSON.stringify({ type: 'db_error', operation, table, message: err.message, query: statement, timestamp: new Date().toISOString() }));
      otelLogger.emit({
        severityNumber: SeverityNumber.ERROR,
        severityText:   'ERROR',
        body:           'db_error',
        attributes: {
          'db.system':    'postgresql',
          'db.operation': operation,
          'db.sql.table': table,
          'db.statement': statement,
          'db.duration_ms': duration,
          'error.message': err.message,
          'error.code':    err.code ?? '',
        },
        context: context.active(),
      });
      throw err;
    } finally {
      dbSpan.end();
    }
  });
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
