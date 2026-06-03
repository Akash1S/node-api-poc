import { Router, Request, Response } from 'express';
import { trace, SpanStatusCode, context } from '@opentelemetry/api';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { query } from '../db';
import { pool } from '../db';

const otelLogger = logs.getLogger('node-api-poc-dblogs', '1.0.0');

const router = Router();
const tracer = trace.getTracer('dblogs-route');

// ── In-memory ring buffer for recent DB events ────────────────
interface DbEvent {
  timestamp: string;
  type: 'query' | 'slow_query' | 'error' | 'pool';
  operation?: string;
  duration_ms?: number;
  rows_affected?: number;
  table?: string;
  message?: string;
  event?: string;
}

const MAX_EVENTS = 100;
const recentEvents: DbEvent[] = [];

export function recordDbEvent(event: DbEvent): void {
  recentEvents.push(event);
  if (recentEvents.length > MAX_EVENTS) recentEvents.shift();
}

// ── GET /db-logs — pool stats + recent events + live diagnostics ──
router.get('/', async (_req: Request, res: Response) => {
  await tracer.startActiveSpan('dblogs.get', async (span) => {
    try {
      // Pool stats
      const poolStats = {
        total:   pool.totalCount,
        idle:    pool.idleCount,
        waiting: pool.waitingCount,
      };
      span.setAttribute('db.pool.total',   poolStats.total);
      span.setAttribute('db.pool.idle',    poolStats.idle);
      span.setAttribute('db.pool.waiting', poolStats.waiting);

      // Table row counts from live DB
      const { rows: tableCounts } = await query(`
        SELECT
          relname  AS table_name,
          n_live_tup AS live_rows,
          n_dead_tup AS dead_rows,
          last_vacuum,
          last_analyze
        FROM pg_stat_user_tables
        ORDER BY n_live_tup DESC
      `);

      // Slow query log from pg_stat_statements (if available)
      let slowQueries: any[] = [];
      try {
        const { rows } = await query(`
          SELECT
            LEFT(query, 120)          AS query,
            calls,
            ROUND(mean_exec_time::numeric, 2) AS avg_ms,
            ROUND(max_exec_time::numeric,  2) AS max_ms,
            ROUND(total_exec_time::numeric, 2) AS total_ms
          FROM pg_stat_statements
          WHERE query NOT LIKE '%pg_stat%'
          ORDER BY mean_exec_time DESC
          LIMIT 10
        `);
        slowQueries = rows;
      } catch {
        slowQueries = [{ note: 'pg_stat_statements extension not enabled' }];
      }

      // Active connections
      const { rows: activeConns } = await query(`
        SELECT pid, state, LEFT(query, 80) AS query, query_start
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND state IS NOT NULL
        ORDER BY query_start DESC
        LIMIT 10
      `);

      const payload = {
        timestamp:       new Date().toISOString(),
        pool:            poolStats,
        table_stats:     tableCounts,
        slow_queries:    slowQueries,
        active_conns:    activeConns,
        recent_events:   recentEvents.slice(-20).reverse(),
      };

      console.log(JSON.stringify({
        type:        'db_diagnostics',
        pool:        poolStats,
        table_stats: tableCounts.map(r => ({ table: r.table_name, rows: r.live_rows })),
        timestamp:   new Date().toISOString(),
      }));
      otelLogger.emit({ severityNumber: SeverityNumber.INFO, severityText: 'INFO', body: 'db_diagnostics', attributes: { 'db.pool.total': poolStats.total, 'db.pool.idle': poolStats.idle, 'db.pool.waiting': poolStats.waiting, 'db.tables': tableCounts.length }, context: context.active() });

      span.setStatus({ code: SpanStatusCode.OK });
      res.json(payload);
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      console.error(JSON.stringify({
        type:      'route_error',
        route:     'GET /db-logs',
        message:   err.message,
        timestamp: new Date().toISOString(),
      }));
      res.status(500).json({ error: 'Failed to fetch DB diagnostics' });
    } finally {
      span.end();
    }
  });
});

// ── GET /db-logs/errors — only error events from ring buffer ──
router.get('/errors', (_req: Request, res: Response) => {
  const errors = recentEvents
    .filter(e => e.type === 'error' || e.type === 'slow_query')
    .slice(-50)
    .reverse();

  console.log(JSON.stringify({
    type:      'db_error_log_fetched',
    count:     errors.length,
    timestamp: new Date().toISOString(),
  }));

  res.json({ count: errors.length, errors });
});

// ── POST /db-logs/test-error — intentionally trigger a DB error ──
router.post('/test-error', async (_req: Request, res: Response) => {
  await tracer.startActiveSpan('dblogs.testError', async (span) => {
    try {
      // This will fail — violates FK constraint
      await query(`INSERT INTO orders (user_id, product_id, quantity, total_price) VALUES (99999, 99999, 1, '0.00')`);
      res.json({ triggered: false, note: 'No error occurred (unexpected)' });
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });

      const event: DbEvent = {
        timestamp: new Date().toISOString(),
        type:      'error',
        operation: 'INSERT',
        table:     'orders',
        message:   err.message,
      };
      recordDbEvent(event);

      console.error(JSON.stringify({
        type:      'db_intentional_error',
        operation: 'INSERT',
        table:     'orders',
        message:   err.message,
        timestamp: new Date().toISOString(),
      }));
      otelLogger.emit({ severityNumber: SeverityNumber.ERROR, severityText: 'ERROR', body: 'db_intentional_error', attributes: { 'db.operation': 'INSERT', 'db.table': 'orders', 'error.message': err.message }, context: context.active() });

      res.status(500).json({
        triggered:  true,
        error:      err.message,
        event,
      });
    } finally {
      span.end();
    }
  });
});

export default router;
