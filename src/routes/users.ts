import { Router, Request, Response } from 'express';
import { trace, SpanStatusCode, context } from '@opentelemetry/api';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { submitEvalsBatch, isInitialized } from '@nirikshaai/sdk';

const otelLogger = logs.getLogger('node-api-poc-users', '1.0.0');
import { query } from '../db';
import { CACHE_TTL_SECONDS, invalidateCacheKeys, readCacheValue, writeCacheValue } from '../cache';
import { cacheHitsCounter, cacheMissCounter } from '../metrics';
import { parsePositiveInt } from '../validation';

const router = Router();
const tracer = trace.getTracer('users-route');

const CACHE_ALL = 'users:all';
const cacheKey = (id: number) => `users:${id}`;

function isValidEmail(v: unknown): v is string {
  return typeof v === 'string'
    && v.length >= 3
    && v.length <= 254
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
}

function isValidName(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0 && v.trim().length <= 100;
}

function safeJson(str: string): unknown {
  try { return JSON.parse(str); } catch { return null; }
}

router.get('/', async (_req: Request, res: Response) => {
  await tracer.startActiveSpan('users.list', async (span) => {
    try {
      const cached = await readCacheValue(CACHE_ALL);
      span.setAttribute('cache.available', cached.available);

      if (cached.value) {
        const parsed = safeJson(cached.value);
        if (parsed !== null) {
          span.setAttribute('cache.hit', true);
          cacheHitsCounter.add(1, { route: '/users', operation: 'list' });
          await submitCacheEval(span.spanContext().traceId, true, 'list');
          res.json(parsed);
          return;
        }

        await invalidateCacheKeys(CACHE_ALL);
        console.warn(JSON.stringify({ type: 'cache_corrupt', key: CACHE_ALL, timestamp: new Date().toISOString() }));
      }

      span.setAttribute('cache.hit', false);
      if (cached.available) {
        cacheMissCounter.add(1, { route: '/users', operation: 'list' });
      }

      const { rows } = await query('SELECT id, name, email, created_at FROM users ORDER BY created_at DESC');
      span.setAttribute('db.rows_returned', rows.length);

      const stored = await writeCacheValue(CACHE_ALL, CACHE_TTL_SECONDS, JSON.stringify(rows));
      span.setAttribute('cache.store_success', stored);

      await submitCacheEval(span.spanContext().traceId, false, 'list');
      res.json(rows);
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      console.error(JSON.stringify({ type: 'route_error', route: 'GET /users', message: err.message, timestamp: new Date().toISOString() }));
      otelLogger.emit({ severityNumber: SeverityNumber.ERROR, severityText: 'ERROR', body: 'route_error', attributes: { 'http.route': 'GET /users', 'error.message': err.message }, context: context.active() });
      res.status(500).json({ error: 'Failed to fetch users' });
    } finally {
      span.end();
    }
  });
});

router.get('/:id', async (req: Request, res: Response) => {
  const id = parsePositiveInt(req.params.id);
  if (id === null) { res.status(400).json({ error: 'id must be a positive integer' }); return; }

  await tracer.startActiveSpan('users.findOne', async (span) => {
    span.setAttribute('user.id', id);
    try {
      const key = cacheKey(id);
      const cached = await readCacheValue(key);
      span.setAttribute('cache.available', cached.available);

      if (cached.value) {
        const parsed = safeJson(cached.value);
        if (parsed !== null) {
          span.setAttribute('cache.hit', true);
          cacheHitsCounter.add(1, { route: '/users/:id', operation: 'findOne' });
          await submitCacheEval(span.spanContext().traceId, true, 'findOne');
          res.json(parsed);
          return;
        }

        await invalidateCacheKeys(key);
        console.warn(JSON.stringify({ type: 'cache_corrupt', key, timestamp: new Date().toISOString() }));
      }

      span.setAttribute('cache.hit', false);
      if (cached.available) {
        cacheMissCounter.add(1, { route: '/users/:id', operation: 'findOne' });
      }

      const { rows } = await query('SELECT id, name, email, created_at FROM users WHERE id = $1', [id]);
      if (rows.length === 0) {
        span.setAttribute('user.found', false);
        res.status(404).json({ error: 'User not found' });
        return;
      }

      span.setAttribute('user.found', true);
      const stored = await writeCacheValue(key, CACHE_TTL_SECONDS, JSON.stringify(rows[0]));
      span.setAttribute('cache.store_success', stored);

      await submitCacheEval(span.spanContext().traceId, false, 'findOne');
      res.json(rows[0]);
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      console.error(JSON.stringify({ type: 'route_error', route: 'GET /users/:id', message: err.message, timestamp: new Date().toISOString() }));
      otelLogger.emit({ severityNumber: SeverityNumber.ERROR, severityText: 'ERROR', body: 'route_error', attributes: { 'http.route': 'GET /users/:id', 'error.message': err.message }, context: context.active() });
      res.status(500).json({ error: 'Failed to fetch user' });
    } finally {
      span.end();
    }
  });
});

router.post('/', async (req: Request, res: Response) => {
  const { name, email } = req.body ?? {};
  if (!isValidName(name))   { res.status(400).json({ error: 'name must be 1-100 non-whitespace characters' }); return; }
  if (!isValidEmail(email)) { res.status(400).json({ error: 'valid email address required (max 254 chars)' }); return; }

  const cleanName = (name as string).trim();
  const cleanEmail = (email as string).trim().toLowerCase();

  await tracer.startActiveSpan('users.create', async (span) => {
    try {
      const { rows } = await query(
        'INSERT INTO users (name, email) VALUES ($1, $2) RETURNING id, name, email, created_at',
        [cleanName, cleanEmail],
      );

      const cacheInvalidated = await invalidateCacheKeys(CACHE_ALL);
      span.setAttribute('user.id', rows[0].id);
      span.setAttribute('cache.invalidated', cacheInvalidated);
      res.status(201).json(rows[0]);
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      const isDuplicate = err.code === '23505';
      console.error(JSON.stringify({ type: 'route_error', route: 'POST /users', message: err.message, is_duplicate: isDuplicate, timestamp: new Date().toISOString() }));
      otelLogger.emit({ severityNumber: SeverityNumber.ERROR, severityText: 'ERROR', body: 'route_error', attributes: { 'http.route': 'POST /users', 'error.message': err.message, 'error.is_duplicate': isDuplicate }, context: context.active() });
      res.status(isDuplicate ? 409 : 500).json({ error: isDuplicate ? 'Email already exists' : 'Failed to create user' });
    } finally {
      span.end();
    }
  });
});

router.put('/:id', async (req: Request, res: Response) => {
  const id = parsePositiveInt(req.params.id);
  if (id === null) { res.status(400).json({ error: 'id must be a positive integer' }); return; }

  const { name, email } = req.body ?? {};
  if (name !== undefined && !isValidName(name))   { res.status(400).json({ error: 'name must be 1-100 non-whitespace characters' }); return; }
  if (email !== undefined && !isValidEmail(email)) { res.status(400).json({ error: 'valid email address required (max 254 chars)' }); return; }
  if (name === undefined && email === undefined) { res.status(400).json({ error: 'Provide name or email to update' }); return; }

  const cleanName = typeof name === 'string' ? name.trim() : undefined;
  const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : undefined;

  await tracer.startActiveSpan('users.update', async (span) => {
    span.setAttribute('user.id', id);
    try {
      const fields: string[] = [];
      const values: any[] = [];

      if (cleanName !== undefined) {
        fields.push(`name = $${fields.length + 1}`);
        values.push(cleanName);
      }
      if (cleanEmail !== undefined) {
        fields.push(`email = $${fields.length + 1}`);
        values.push(cleanEmail);
      }
      values.push(id);

      const { rows } = await query(
        `UPDATE users SET ${fields.join(', ')} WHERE id = $${values.length} RETURNING id, name, email, created_at`,
        values,
      );
      if (rows.length === 0) { res.status(404).json({ error: 'User not found' }); return; }

      const cacheInvalidated = await invalidateCacheKeys(CACHE_ALL, cacheKey(id));
      span.setAttribute('cache.invalidated', cacheInvalidated);
      res.json(rows[0]);
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      const isDuplicate = err.code === '23505';
      console.error(JSON.stringify({ type: 'route_error', route: 'PUT /users/:id', message: err.message, is_duplicate: isDuplicate, timestamp: new Date().toISOString() }));
      otelLogger.emit({ severityNumber: SeverityNumber.ERROR, severityText: 'ERROR', body: 'route_error', attributes: { 'http.route': 'PUT /users/:id', 'error.message': err.message, 'error.is_duplicate': isDuplicate }, context: context.active() });
      res.status(isDuplicate ? 409 : 500).json({ error: isDuplicate ? 'Email already exists' : 'Failed to update user' });
    } finally {
      span.end();
    }
  });
});

router.delete('/:id', async (req: Request, res: Response) => {
  const id = parsePositiveInt(req.params.id);
  if (id === null) { res.status(400).json({ error: 'id must be a positive integer' }); return; }

  await tracer.startActiveSpan('users.delete', async (span) => {
    span.setAttribute('user.id', id);
    try {
      const { rowCount } = await query('DELETE FROM users WHERE id = $1', [id]);
      if (!rowCount) { res.status(404).json({ error: 'User not found' }); return; }

      const cacheInvalidated = await invalidateCacheKeys(CACHE_ALL, cacheKey(id));
      span.setAttribute('cache.invalidated', cacheInvalidated);
      res.status(204).send();
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      console.error(JSON.stringify({ type: 'route_error', route: 'DELETE /users/:id', message: err.message, timestamp: new Date().toISOString() }));
      otelLogger.emit({ severityNumber: SeverityNumber.ERROR, severityText: 'ERROR', body: 'route_error', attributes: { 'http.route': 'DELETE /users/:id', 'error.message': err.message }, context: context.active() });
      res.status(500).json({ error: 'Failed to delete user' });
    } finally {
      span.end();
    }
  });
});

async function submitCacheEval(traceId: string, hit: boolean, operation: string): Promise<void> {
  if (!isInitialized()) return;

  try {
    const result = await submitEvalsBatch([{
      traceId,
      metricName: 'cache_hit_rate',
      score: hit ? 1.0 : 0.0,
      label: hit ? 'hit' : 'miss',
      evalType: 'rule_based',
      explanation: `${operation}: ${hit ? 'served from Redis cache' : 'cache miss - fetched from PostgreSQL'}`,
    }]);
    if (result?.error) console.warn('[Eval] cache_hit_rate error:', result.error);
  } catch (err: any) {
    console.warn('[Eval] submitEvalsBatch failed:', err.message);
  }
}

export default router;
