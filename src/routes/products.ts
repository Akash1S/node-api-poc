import { Router, Request, Response } from 'express';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import { submitEvalsBatch, isInitialized } from '@nirikshaai/sdk';
import { query } from '../db';
import { redis } from '../cache';
import { cacheHitsCounter, cacheMissCounter } from '../metrics';

const router  = Router();
const tracer  = trace.getTracer('products-route');

const CACHE_ALL     = 'products:all';
const cacheKey      = (id: number) => `products:${id}`;
const CACHE_TTL     = 300; // 5 min — products change rarely
const PG_INT_MAX    = 2_147_483_647;

// ── Input validators ─────────────────────────────────────────
function isValidName(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0 && v.trim().length <= 200;
}

function isValidPrice(v: unknown): v is number {
  return typeof v === 'number' && isFinite(v) && v >= 0;
}

function isValidStock(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function parseId(raw: string): number | null {
  const id = parseInt(raw, 10);
  if (isNaN(id) || id < 1 || id > PG_INT_MAX) return null;
  return id;
}

function safeJson(str: string): unknown {
  try { return JSON.parse(str); } catch { return null; }
}

// ── GET /products ────────────────────────────────────────────
router.get('/', async (_req: Request, res: Response) => {
  await tracer.startActiveSpan('products.list', async (span) => {
    try {
      const cached = await redis.get(CACHE_ALL);
      if (cached) {
        const parsed = safeJson(cached);
        if (parsed !== null) {
          span.setAttribute('cache.hit', true);
          cacheHitsCounter.add(1, { route: '/products', operation: 'list' });
          await submitCacheEval(span.spanContext().traceId, true, 'list');
          res.json(parsed);
          return;
        }
        await redis.del(CACHE_ALL);
        console.warn(JSON.stringify({ type: 'cache_corrupt', key: CACHE_ALL, timestamp: new Date().toISOString() }));
      }

      span.setAttribute('cache.hit', false);
      cacheMissCounter.add(1, { route: '/products', operation: 'list' });
      const { rows } = await query('SELECT id, name, description, price, stock, created_at FROM products ORDER BY created_at DESC');
      span.setAttribute('db.rows_returned', rows.length);
      await redis.setex(CACHE_ALL, CACHE_TTL, JSON.stringify(rows));
      await submitCacheEval(span.spanContext().traceId, false, 'list');
      res.json(rows);
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      console.error(JSON.stringify({ type: 'route_error', route: 'GET /products', message: err.message, timestamp: new Date().toISOString() }));
      res.status(500).json({ error: 'Failed to fetch products' });
    } finally {
      span.end();
    }
  });
});

// ── GET /products/:id ────────────────────────────────────────
router.get('/:id', async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: 'id must be a positive integer' }); return; }

  await tracer.startActiveSpan('products.findOne', async (span) => {
    span.setAttribute('product.id', id);
    try {
      const key    = cacheKey(id);
      const cached = await redis.get(key);
      if (cached) {
        const parsed = safeJson(cached);
        if (parsed !== null) {
          span.setAttribute('cache.hit', true);
          cacheHitsCounter.add(1, { route: '/products/:id', operation: 'findOne' });
          await submitCacheEval(span.spanContext().traceId, true, 'findOne');
          res.json(parsed);
          return;
        }
        await redis.del(key);
        console.warn(JSON.stringify({ type: 'cache_corrupt', key, timestamp: new Date().toISOString() }));
      }

      span.setAttribute('cache.hit', false);
      cacheMissCounter.add(1, { route: '/products/:id', operation: 'findOne' });
      const { rows } = await query('SELECT id, name, description, price, stock, created_at FROM products WHERE id = $1', [id]);
      if (rows.length === 0) {
        span.setAttribute('product.found', false);
        res.status(404).json({ error: 'Product not found' });
        return;
      }
      span.setAttribute('product.found', true);
      span.setAttribute('product.stock', rows[0].stock);
      await redis.setex(key, CACHE_TTL, JSON.stringify(rows[0]));
      await submitCacheEval(span.spanContext().traceId, false, 'findOne');
      res.json(rows[0]);
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      console.error(JSON.stringify({ type: 'route_error', route: 'GET /products/:id', message: err.message, timestamp: new Date().toISOString() }));
      res.status(500).json({ error: 'Failed to fetch product' });
    } finally {
      span.end();
    }
  });
});

// ── POST /products ───────────────────────────────────────────
router.post('/', async (req: Request, res: Response) => {
  const { name, description, price, stock } = req.body ?? {};
  if (!isValidName(name))    { res.status(400).json({ error: 'name must be 1–200 characters' }); return; }
  if (!isValidPrice(price))  { res.status(400).json({ error: 'price must be a non-negative number' }); return; }
  if (stock !== undefined && !isValidStock(stock)) { res.status(400).json({ error: 'stock must be a non-negative integer' }); return; }

  const cleanName        = (name as string).trim();
  const cleanDescription = typeof description === 'string' ? description.trim().slice(0, 500) : null;
  const cleanStock       = isValidStock(stock) ? stock : 0;

  await tracer.startActiveSpan('products.create', async (span) => {
    try {
      const { rows } = await query(
        'INSERT INTO products (name, description, price, stock) VALUES ($1, $2, $3, $4) RETURNING id, name, description, price, stock, created_at',
        [cleanName, cleanDescription, price, cleanStock]
      );
      await redis.del(CACHE_ALL);
      span.setAttribute('product.id',         rows[0].id);
      span.setAttribute('product.stock',       rows[0].stock);
      span.setAttribute('cache.invalidated',   true);
      res.status(201).json(rows[0]);
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      console.error(JSON.stringify({ type: 'route_error', route: 'POST /products', message: err.message, timestamp: new Date().toISOString() }));
      res.status(500).json({ error: 'Failed to create product' });
    } finally {
      span.end();
    }
  });
});

// ── PUT /products/:id ────────────────────────────────────────
router.put('/:id', async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: 'id must be a positive integer' }); return; }

  const { name, description, price, stock } = req.body ?? {};
  if (name  !== undefined && !isValidName(name))   { res.status(400).json({ error: 'name must be 1–200 characters' }); return; }
  if (price !== undefined && !isValidPrice(price)) { res.status(400).json({ error: 'price must be a non-negative number' }); return; }
  if (stock !== undefined && !isValidStock(stock)) { res.status(400).json({ error: 'stock must be a non-negative integer' }); return; }
  if (name === undefined && price === undefined && stock === undefined && description === undefined) {
    res.status(400).json({ error: 'Provide at least one field to update' }); return;
  }

  await tracer.startActiveSpan('products.update', async (span) => {
    span.setAttribute('product.id', id);
    try {
      const fields: string[] = [];
      const values: any[]    = [];
      if (name        !== undefined) { fields.push(`name        = $${fields.length + 1}`); values.push((name as string).trim()); }
      if (description !== undefined) { fields.push(`description = $${fields.length + 1}`); values.push(typeof description === 'string' ? description.trim().slice(0, 500) : null); }
      if (price       !== undefined) { fields.push(`price       = $${fields.length + 1}`); values.push(price); }
      if (stock       !== undefined) { fields.push(`stock       = $${fields.length + 1}`); values.push(stock); }
      values.push(id);

      const { rows } = await query(
        `UPDATE products SET ${fields.join(', ')} WHERE id = $${values.length} RETURNING id, name, description, price, stock, created_at`,
        values
      );
      if (rows.length === 0) { res.status(404).json({ error: 'Product not found' }); return; }
      await Promise.all([redis.del(CACHE_ALL), redis.del(cacheKey(id))]);
      span.setAttribute('cache.invalidated', true);
      res.json(rows[0]);
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      console.error(JSON.stringify({ type: 'route_error', route: 'PUT /products/:id', message: err.message, timestamp: new Date().toISOString() }));
      res.status(500).json({ error: 'Failed to update product' });
    } finally {
      span.end();
    }
  });
});

// ── DELETE /products/:id ─────────────────────────────────────
router.delete('/:id', async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: 'id must be a positive integer' }); return; }

  await tracer.startActiveSpan('products.delete', async (span) => {
    span.setAttribute('product.id', id);
    try {
      const { rowCount } = await query('DELETE FROM products WHERE id = $1', [id]);
      if (!rowCount) { res.status(404).json({ error: 'Product not found' }); return; }
      await Promise.all([redis.del(CACHE_ALL), redis.del(cacheKey(id))]);
      span.setAttribute('cache.invalidated', true);
      res.status(204).send();
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      console.error(JSON.stringify({ type: 'route_error', route: 'DELETE /products/:id', message: err.message, timestamp: new Date().toISOString() }));
      res.status(500).json({ error: 'Failed to delete product' });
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
      explanation: `products.${operation}: ${hit ? 'served from Redis (TTL 5min)' : 'cache miss — fetched from PostgreSQL'}`,
    }]);
    if (result?.error) console.warn('[Eval] products cache_hit_rate error:', result.error);
  } catch (err: any) {
    console.warn('[Eval] products submitEvalsBatch failed:', err.message);
  }
}

export default router;
