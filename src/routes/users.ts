import { Router, Request, Response } from 'express';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import { submitEvalsBatch, isInitialized } from '@nirikshaai/sdk';
import { query } from '../db';
import { redis, CACHE_TTL_SECONDS } from '../cache';
import { cacheHitsCounter, cacheMissCounter } from '../metrics';

const router = Router();
const tracer = trace.getTracer('users-route');

const CACHE_ALL    = 'users:all';
const cacheKey     = (id: number) => `users:${id}`;
const PG_INT_MAX   = 2_147_483_647; // PostgreSQL SERIAL max

// ── Input validators ─────────────────────────────────────────
function isValidEmail(v: unknown): v is string {
  return typeof v === 'string'
    && v.length >= 3
    && v.length <= 254
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
}

function isValidName(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0 && v.trim().length <= 100;
}

function parseId(raw: string): number | null {
  const id = parseInt(raw, 10);
  if (isNaN(id) || id < 1 || id > PG_INT_MAX) return null;
  return id;
}

// Safe JSON.parse — returns null on corrupt/invalid data instead of throwing
function safeJson(str: string): unknown {
  try { return JSON.parse(str); } catch { return null; }
}

// ── GET /users ───────────────────────────────────────────────
router.get('/', async (_req: Request, res: Response) => {
  await tracer.startActiveSpan('users.list', async (span) => {
    try {
      const cached = await redis.get(CACHE_ALL);
      if (cached) {
        const parsed = safeJson(cached);
        if (parsed !== null) {
          span.setAttribute('cache.hit', true);
          cacheHitsCounter.add(1, { route: '/users', operation: 'list' });
          await submitCacheEval(span.spanContext().traceId, true, 'list');
          res.json(parsed);
          return;
        }
        // Corrupted cache — delete and fall through to DB
        await redis.del(CACHE_ALL);
        console.warn(JSON.stringify({ type: 'cache_corrupt', key: CACHE_ALL, timestamp: new Date().toISOString() }));
      }

      span.setAttribute('cache.hit', false);
      cacheMissCounter.add(1, { route: '/users', operation: 'list' });
      const { rows } = await query('SELECT id, name, email, created_at FROM users ORDER BY created_at DESC');
      span.setAttribute('db.rows_returned', rows.length);
      await redis.setex(CACHE_ALL, CACHE_TTL_SECONDS, JSON.stringify(rows));
      await submitCacheEval(span.spanContext().traceId, false, 'list');
      res.json(rows);
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      console.error(JSON.stringify({ type: 'route_error', route: 'GET /users', message: err.message, timestamp: new Date().toISOString() }));
      res.status(500).json({ error: 'Failed to fetch users' });
    } finally {
      span.end();
    }
  });
});

// ── GET /users/:id ───────────────────────────────────────────
router.get('/:id', async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: 'id must be a positive integer' }); return; }

  await tracer.startActiveSpan('users.findOne', async (span) => {
    span.setAttribute('user.id', id);
    try {
      const key    = cacheKey(id);
      const cached = await redis.get(key);
      if (cached) {
        const parsed = safeJson(cached);
        if (parsed !== null) {
          span.setAttribute('cache.hit', true);
          cacheHitsCounter.add(1, { route: '/users/:id', operation: 'findOne' });
          await submitCacheEval(span.spanContext().traceId, true, 'findOne');
          res.json(parsed);
          return;
        }
        // Corrupted cache — delete and fall through to DB
        await redis.del(key);
        console.warn(JSON.stringify({ type: 'cache_corrupt', key, timestamp: new Date().toISOString() }));
      }

      span.setAttribute('cache.hit', false);
      cacheMissCounter.add(1, { route: '/users/:id', operation: 'findOne' });
      const { rows } = await query('SELECT id, name, email, created_at FROM users WHERE id = $1', [id]);
      if (rows.length === 0) {
        span.setAttribute('user.found', false);
        res.status(404).json({ error: 'User not found' });
        return;
      }
      span.setAttribute('user.found', true);
      await redis.setex(key, CACHE_TTL_SECONDS, JSON.stringify(rows[0]));
      await submitCacheEval(span.spanContext().traceId, false, 'findOne');
      res.json(rows[0]);
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      console.error(JSON.stringify({ type: 'route_error', route: 'GET /users/:id', message: err.message, timestamp: new Date().toISOString() }));
      res.status(500).json({ error: 'Failed to fetch user' });
    } finally {
      span.end();
    }
  });
});

// ── POST /users ──────────────────────────────────────────────
router.post('/', async (req: Request, res: Response) => {
  const { name, email } = req.body ?? {};
  if (!isValidName(name))   { res.status(400).json({ error: 'name must be 1–100 non-whitespace characters' }); return; }
  if (!isValidEmail(email)) { res.status(400).json({ error: 'valid email address required (max 254 chars)' }); return; }

  // Normalise before storage — trim whitespace, lowercase email
  const cleanName  = (name as string).trim();
  const cleanEmail = (email as string).trim().toLowerCase();

  await tracer.startActiveSpan('users.create', async (span) => {
    // No PII (name/email) in spans — stored in DB, not in telemetry
    try {
      const { rows } = await query(
        'INSERT INTO users (name, email) VALUES ($1, $2) RETURNING id, name, email, created_at',
        [cleanName, cleanEmail]
      );
      await redis.del(CACHE_ALL);
      span.setAttribute('user.id',          rows[0].id);
      span.setAttribute('cache.invalidated', true);
      res.status(201).json(rows[0]);
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      const isDuplicate = (err as any).code === '23505';
      console.error(JSON.stringify({ type: 'route_error', route: 'POST /users', message: err.message, is_duplicate: isDuplicate, timestamp: new Date().toISOString() }));
      res.status(isDuplicate ? 409 : 500).json({ error: isDuplicate ? 'Email already exists' : 'Failed to create user' });
    } finally {
      span.end();
    }
  });
});

// ── PUT /users/:id ───────────────────────────────────────────
router.put('/:id', async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: 'id must be a positive integer' }); return; }

  const { name, email } = req.body ?? {};
  if (name  !== undefined && !isValidName(name))   { res.status(400).json({ error: 'name must be 1–100 non-whitespace characters' }); return; }
  if (email !== undefined && !isValidEmail(email)) { res.status(400).json({ error: 'valid email address required (max 254 chars)' }); return; }
  if (!name && !email) { res.status(400).json({ error: 'Provide name or email to update' }); return; }

  // Normalise before storage
  const cleanName  = name  ? (name  as string).trim()                   : undefined;
  const cleanEmail = email ? (email as string).trim().toLowerCase()     : undefined;

  await tracer.startActiveSpan('users.update', async (span) => {
    span.setAttribute('user.id', id);
    try {
      const fields: string[] = [];
      const values: any[]    = [];
      if (cleanName)  { fields.push(`name  = $${fields.length + 1}`); values.push(cleanName); }
      if (cleanEmail) { fields.push(`email = $${fields.length + 1}`); values.push(cleanEmail); }
      values.push(id);

      const { rows } = await query(
        `UPDATE users SET ${fields.join(', ')} WHERE id = $${values.length} RETURNING id, name, email, created_at`,
        values
      );
      if (rows.length === 0) { res.status(404).json({ error: 'User not found' }); return; }
      await Promise.all([redis.del(CACHE_ALL), redis.del(cacheKey(id))]);
      span.setAttribute('cache.invalidated', true);
      res.json(rows[0]);
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      console.error(JSON.stringify({ type: 'route_error', route: 'PUT /users/:id', message: err.message, timestamp: new Date().toISOString() }));
      res.status(500).json({ error: 'Failed to update user' });
    } finally {
      span.end();
    }
  });
});

// ── DELETE /users/:id ────────────────────────────────────────
router.delete('/:id', async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: 'id must be a positive integer' }); return; }

  await tracer.startActiveSpan('users.delete', async (span) => {
    span.setAttribute('user.id', id);
    try {
      const { rowCount } = await query('DELETE FROM users WHERE id = $1', [id]);
      if (!rowCount) { res.status(404).json({ error: 'User not found' }); return; }
      await Promise.all([redis.del(CACHE_ALL), redis.del(cacheKey(id))]);
      span.setAttribute('cache.invalidated', true);
      res.status(204).send();
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      console.error(JSON.stringify({ type: 'route_error', route: 'DELETE /users/:id', message: err.message, timestamp: new Date().toISOString() }));
      res.status(500).json({ error: 'Failed to delete user' });
    } finally {
      span.end();
    }
  });
});

// ── Eval: cache hit rate ─────────────────────────────────────
async function submitCacheEval(traceId: string, hit: boolean, operation: string): Promise<void> {
  if (!isInitialized()) return;
  try {
    const result = await submitEvalsBatch([{
      traceId,
      metricName:  'cache_hit_rate',
      score:        hit ? 1.0 : 0.0,
      label:        hit ? 'hit' : 'miss',
      evalType:    'rule_based',
      explanation: `${operation}: ${hit ? 'served from Redis cache' : 'cache miss — fetched from PostgreSQL'}`,
    }]);
    if (result?.error) console.warn('[Eval] cache_hit_rate error:', result.error);
  } catch (err: any) {
    console.warn('[Eval] submitEvalsBatch failed:', err.message);
  }
}

export default router;
