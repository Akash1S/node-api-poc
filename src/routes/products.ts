import { Router, Request, Response } from 'express';
import { trace, SpanStatusCode, context } from '@opentelemetry/api';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { submitEvalsBatch, isInitialized } from '@nirikshaai/sdk';

const otelLogger = logs.getLogger('node-api-poc-products', '1.0.0');
import { query } from '../db';
import { invalidateCacheKeys, readCacheValue, writeCacheValue } from '../cache';
import { cacheHitsCounter, cacheMissCounter } from '../metrics';
import { parsePositiveInt } from '../validation';

const router = Router();
const tracer = trace.getTracer('products-route');

const CACHE_ALL = 'products:all';
const cacheKey = (id: number) => `products:${id}`;
const CACHE_TTL = 300;

function isValidName(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0 && v.trim().length <= 200;
}

function isValidPrice(v: unknown): v is number {
  return typeof v === 'number' && isFinite(v) && v >= 0;
}

function isValidStock(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function safeJson(str: string): unknown {
  try { return JSON.parse(str); } catch { return null; }
}

router.get('/', async (_req: Request, res: Response) => {
  await tracer.startActiveSpan('products.list', async (span) => {
    try {
      const cached = await readCacheValue(CACHE_ALL);
      span.setAttribute('cache.available', cached.available);

      if (cached.value) {
        const parsed = safeJson(cached.value);
        if (parsed !== null) {
          span.setAttribute('cache.hit', true);
          cacheHitsCounter.add(1, { route: '/products', operation: 'list' });
          await submitCacheEval(span.spanContext().traceId, true, 'list');
          res.json(parsed);
          return;
        }

        await invalidateCacheKeys(CACHE_ALL);
        console.warn(JSON.stringify({ type: 'cache_corrupt', key: CACHE_ALL, timestamp: new Date().toISOString() }));
      }

      span.setAttribute('cache.hit', false);
      if (cached.available) {
        cacheMissCounter.add(1, { route: '/products', operation: 'list' });
      }

      const { rows } = await query('SELECT id, name, description, price, stock, created_at FROM products ORDER BY created_at DESC');
      span.setAttribute('db.rows_returned', rows.length);

      const stored = await writeCacheValue(CACHE_ALL, CACHE_TTL, JSON.stringify(rows));
      span.setAttribute('cache.store_success', stored);

      await submitCacheEval(span.spanContext().traceId, false, 'list');
      res.json(rows);
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      console.error(JSON.stringify({ type: 'route_error', route: 'GET /products', message: err.message, timestamp: new Date().toISOString() }));
      otelLogger.emit({ severityNumber: SeverityNumber.ERROR, severityText: 'ERROR', body: 'route_error', attributes: { 'http.route': 'GET /products', 'error.message': err.message }, context: context.active() });
      res.status(500).json({ error: 'Failed to fetch products' });
    } finally {
      span.end();
    }
  });
});

router.get('/:id', async (req: Request, res: Response) => {
  const id = parsePositiveInt(req.params.id);
  if (id === null) { res.status(400).json({ error: 'id must be a positive integer' }); return; }

  await tracer.startActiveSpan('products.findOne', async (span) => {
    span.setAttribute('product.id', id);
    try {
      const key = cacheKey(id);
      const cached = await readCacheValue(key);
      span.setAttribute('cache.available', cached.available);

      if (cached.value) {
        const parsed = safeJson(cached.value);
        if (parsed !== null) {
          span.setAttribute('cache.hit', true);
          cacheHitsCounter.add(1, { route: '/products/:id', operation: 'findOne' });
          await submitCacheEval(span.spanContext().traceId, true, 'findOne');
          res.json(parsed);
          return;
        }

        await invalidateCacheKeys(key);
        console.warn(JSON.stringify({ type: 'cache_corrupt', key, timestamp: new Date().toISOString() }));
      }

      span.setAttribute('cache.hit', false);
      if (cached.available) {
        cacheMissCounter.add(1, { route: '/products/:id', operation: 'findOne' });
      }

      const { rows } = await query('SELECT id, name, description, price, stock, created_at FROM products WHERE id = $1', [id]);
      if (rows.length === 0) {
        span.setAttribute('product.found', false);
        res.status(404).json({ error: 'Product not found' });
        return;
      }

      span.setAttribute('product.found', true);
      span.setAttribute('product.stock', rows[0].stock);

      const stored = await writeCacheValue(key, CACHE_TTL, JSON.stringify(rows[0]));
      span.setAttribute('cache.store_success', stored);

      await submitCacheEval(span.spanContext().traceId, false, 'findOne');
      res.json(rows[0]);
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      console.error(JSON.stringify({ type: 'route_error', route: 'GET /products/:id', message: err.message, timestamp: new Date().toISOString() }));
      otelLogger.emit({ severityNumber: SeverityNumber.ERROR, severityText: 'ERROR', body: 'route_error', attributes: { 'http.route': 'GET /products/:id', 'error.message': err.message }, context: context.active() });
      res.status(500).json({ error: 'Failed to fetch product' });
    } finally {
      span.end();
    }
  });
});

router.post('/', async (req: Request, res: Response) => {
  const { name, description, price, stock } = req.body ?? {};
  if (!isValidName(name)) { res.status(400).json({ error: 'name must be 1-200 characters' }); return; }
  if (!isValidPrice(price)) { res.status(400).json({ error: 'price must be a non-negative number' }); return; }
  if (stock !== undefined && !isValidStock(stock)) { res.status(400).json({ error: 'stock must be a non-negative integer' }); return; }

  const cleanName = (name as string).trim();
  const cleanDescription = typeof description === 'string' ? description.trim().slice(0, 500) : null;
  const cleanStock = isValidStock(stock) ? stock : 0;

  await tracer.startActiveSpan('products.create', async (span) => {
    try {
      const { rows } = await query(
        'INSERT INTO products (name, description, price, stock) VALUES ($1, $2, $3, $4) RETURNING id, name, description, price, stock, created_at',
        [cleanName, cleanDescription, price, cleanStock],
      );

      const cacheInvalidated = await invalidateCacheKeys(CACHE_ALL);
      span.setAttribute('product.id', rows[0].id);
      span.setAttribute('product.stock', rows[0].stock);
      span.setAttribute('cache.invalidated', cacheInvalidated);
      res.status(201).json(rows[0]);
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      console.error(JSON.stringify({ type: 'route_error', route: 'POST /products', message: err.message, timestamp: new Date().toISOString() }));
      otelLogger.emit({ severityNumber: SeverityNumber.ERROR, severityText: 'ERROR', body: 'route_error', attributes: { 'http.route': 'POST /products', 'error.message': err.message }, context: context.active() });
      res.status(500).json({ error: 'Failed to create product' });
    } finally {
      span.end();
    }
  });
});

router.put('/:id', async (req: Request, res: Response) => {
  const id = parsePositiveInt(req.params.id);
  if (id === null) { res.status(400).json({ error: 'id must be a positive integer' }); return; }

  const { name, description, price, stock } = req.body ?? {};
  if (name !== undefined && !isValidName(name)) { res.status(400).json({ error: 'name must be 1-200 characters' }); return; }
  if (price !== undefined && !isValidPrice(price)) { res.status(400).json({ error: 'price must be a non-negative number' }); return; }
  if (stock !== undefined && !isValidStock(stock)) { res.status(400).json({ error: 'stock must be a non-negative integer' }); return; }
  if (name === undefined && price === undefined && stock === undefined && description === undefined) {
    res.status(400).json({ error: 'Provide at least one field to update' });
    return;
  }

  await tracer.startActiveSpan('products.update', async (span) => {
    span.setAttribute('product.id', id);
    try {
      const fields: string[] = [];
      const values: any[] = [];

      if (name !== undefined) {
        fields.push(`name = $${fields.length + 1}`);
        values.push((name as string).trim());
      }
      if (description !== undefined) {
        fields.push(`description = $${fields.length + 1}`);
        values.push(typeof description === 'string' ? description.trim().slice(0, 500) : null);
      }
      if (price !== undefined) {
        fields.push(`price = $${fields.length + 1}`);
        values.push(price);
      }
      if (stock !== undefined) {
        fields.push(`stock = $${fields.length + 1}`);
        values.push(stock);
      }
      values.push(id);

      const { rows } = await query(
        `UPDATE products SET ${fields.join(', ')} WHERE id = $${values.length} RETURNING id, name, description, price, stock, created_at`,
        values,
      );
      if (rows.length === 0) { res.status(404).json({ error: 'Product not found' }); return; }

      const cacheInvalidated = await invalidateCacheKeys(CACHE_ALL, cacheKey(id));
      span.setAttribute('cache.invalidated', cacheInvalidated);
      res.json(rows[0]);
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      console.error(JSON.stringify({ type: 'route_error', route: 'PUT /products/:id', message: err.message, timestamp: new Date().toISOString() }));
      otelLogger.emit({ severityNumber: SeverityNumber.ERROR, severityText: 'ERROR', body: 'route_error', attributes: { 'http.route': 'PUT /products/:id', 'error.message': err.message }, context: context.active() });
      res.status(500).json({ error: 'Failed to update product' });
    } finally {
      span.end();
    }
  });
});

router.delete('/:id', async (req: Request, res: Response) => {
  const id = parsePositiveInt(req.params.id);
  if (id === null) { res.status(400).json({ error: 'id must be a positive integer' }); return; }

  await tracer.startActiveSpan('products.delete', async (span) => {
    span.setAttribute('product.id', id);
    try {
      const { rowCount } = await query('DELETE FROM products WHERE id = $1', [id]);
      if (!rowCount) { res.status(404).json({ error: 'Product not found' }); return; }

      const cacheInvalidated = await invalidateCacheKeys(CACHE_ALL, cacheKey(id));
      span.setAttribute('cache.invalidated', cacheInvalidated);
      res.status(204).send();
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      console.error(JSON.stringify({ type: 'route_error', route: 'DELETE /products/:id', message: err.message, timestamp: new Date().toISOString() }));
      otelLogger.emit({ severityNumber: SeverityNumber.ERROR, severityText: 'ERROR', body: 'route_error', attributes: { 'http.route': 'DELETE /products/:id', 'error.message': err.message }, context: context.active() });
      res.status(500).json({ error: 'Failed to delete product' });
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
      explanation: `products.${operation}: ${hit ? 'served from Redis (TTL 5min)' : 'cache miss - fetched from PostgreSQL'}`,
    }]);
    if (result?.error) console.warn('[Eval] products cache_hit_rate error:', result.error);
  } catch (err: any) {
    console.warn('[Eval] products submitEvalsBatch failed:', err.message);
  }
}

export default router;
