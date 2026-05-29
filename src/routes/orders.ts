import { Router, Request, Response } from 'express';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import { submitEvalsBatch, isInitialized } from '@nirikshaai/sdk';
import { query } from '../db';
import { redis } from '../cache';

const router  = Router();
const tracer  = trace.getTracer('orders-route');

const PG_INT_MAX = 2_147_483_647;

// Orders are never cached — financial data must always be accurate

// ── Input validators ─────────────────────────────────────────
function parseId(raw: string): number | null {
  const id = parseInt(raw, 10);
  if (isNaN(id) || id < 1 || id > PG_INT_MAX) return null;
  return id;
}

function isValidQuantity(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 10000;
}

// ── GET /orders ──────────────────────────────────────────────
router.get('/', async (_req: Request, res: Response) => {
  await tracer.startActiveSpan('orders.list', async (span) => {
    try {
      const { rows } = await query(`
        SELECT o.id, o.quantity, o.total_price, o.status, o.created_at,
               u.id AS user_id,    u.name AS user_name,
               p.id AS product_id, p.name AS product_name, p.price AS product_price
        FROM   orders o
        JOIN   users    u ON u.id = o.user_id
        JOIN   products p ON p.id = o.product_id
        ORDER  BY o.created_at DESC
      `);
      span.setAttribute('db.rows_returned', rows.length);
      res.json(rows);
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      console.error(JSON.stringify({ type: 'route_error', route: 'GET /orders', message: err.message, timestamp: new Date().toISOString() }));
      res.status(500).json({ error: 'Failed to fetch orders' });
    } finally {
      span.end();
    }
  });
});

// ── GET /orders/user/:userId — must be before /:id ───────────
router.get('/user/:userId', async (req: Request, res: Response) => {
  const userId = parseId(req.params.userId);
  if (userId === null) { res.status(400).json({ error: 'userId must be a positive integer' }); return; }

  await tracer.startActiveSpan('orders.listByUser', async (span) => {
    span.setAttribute('user.id', userId);
    try {
      const { rows } = await query(`
        SELECT o.id, o.quantity, o.total_price, o.status, o.created_at,
               p.id AS product_id, p.name AS product_name, p.price AS product_price
        FROM   orders o
        JOIN   products p ON p.id = o.product_id
        WHERE  o.user_id = $1
        ORDER  BY o.created_at DESC
      `, [userId]);
      span.setAttribute('db.rows_returned', rows.length);
      res.json(rows);
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      console.error(JSON.stringify({ type: 'route_error', route: 'GET /orders/user/:userId', message: err.message, timestamp: new Date().toISOString() }));
      res.status(500).json({ error: 'Failed to fetch orders' });
    } finally {
      span.end();
    }
  });
});

// ── GET /orders/:id ──────────────────────────────────────────
router.get('/:id', async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: 'id must be a positive integer' }); return; }

  await tracer.startActiveSpan('orders.findOne', async (span) => {
    span.setAttribute('order.id', id);
    try {
      const { rows } = await query(`
        SELECT o.id, o.quantity, o.total_price, o.status, o.created_at,
               u.id AS user_id,    u.name AS user_name,
               p.id AS product_id, p.name AS product_name, p.price AS product_price
        FROM   orders o
        JOIN   users    u ON u.id = o.user_id
        JOIN   products p ON p.id = o.product_id
        WHERE  o.id = $1
      `, [id]);
      if (rows.length === 0) {
        span.setAttribute('order.found', false);
        res.status(404).json({ error: 'Order not found' });
        return;
      }
      span.setAttribute('order.found', true);
      res.json(rows[0]);
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      console.error(JSON.stringify({ type: 'route_error', route: 'GET /orders/:id', message: err.message, timestamp: new Date().toISOString() }));
      res.status(500).json({ error: 'Failed to fetch order' });
    } finally {
      span.end();
    }
  });
});

// ── POST /orders ─────────────────────────────────────────────
// Flow: validate user → validate product + check stock → insert order → deduct stock
router.post('/', async (req: Request, res: Response) => {
  const { user_id, product_id, quantity } = req.body ?? {};

  const userId    = typeof user_id    === 'number' ? user_id    : parseInt(user_id, 10);
  const productId = typeof product_id === 'number' ? product_id : parseInt(product_id, 10);

  if (isNaN(userId)    || userId    < 1 || userId    > PG_INT_MAX) { res.status(400).json({ error: 'valid user_id required' }); return; }
  if (isNaN(productId) || productId < 1 || productId > PG_INT_MAX) { res.status(400).json({ error: 'valid product_id required' }); return; }
  if (!isValidQuantity(quantity)) { res.status(400).json({ error: 'quantity must be an integer between 1 and 10000' }); return; }

  await tracer.startActiveSpan('orders.create', async (span) => {
    span.setAttribute('order.user_id',    userId);
    span.setAttribute('order.product_id', productId);
    span.setAttribute('order.quantity',   quantity);
    try {
      // 1 — Verify user exists
      const userCheck = await query('SELECT id FROM users WHERE id = $1', [userId]);
      if (userCheck.rows.length === 0) {
        span.setAttribute('order.user_found', false);
        res.status(404).json({ error: 'User not found' });
        return;
      }
      span.setAttribute('order.user_found', true);

      // 2 — Verify product exists and has enough stock
      const productCheck = await query('SELECT id, price, stock FROM products WHERE id = $1', [productId]);
      if (productCheck.rows.length === 0) {
        span.setAttribute('order.product_found', false);
        res.status(404).json({ error: 'Product not found' });
        return;
      }

      const product    = productCheck.rows[0];
      const inStock    = product.stock >= quantity;
      const totalPrice = parseFloat(product.price) * quantity;

      span.setAttribute('order.product_found',  true);
      span.setAttribute('order.stock_available', product.stock);
      span.setAttribute('order.in_stock',        inStock);
      span.setAttribute('order.total_price',     totalPrice);

      // Submit stock availability eval — Niriksha AI tracks depletion trends
      await submitStockEval(span.spanContext().traceId, productId, product.stock, quantity, inStock);

      if (!inStock) {
        res.status(409).json({ error: `Insufficient stock — available: ${product.stock}, requested: ${quantity}` });
        return;
      }

      // 3 — Insert order
      const { rows } = await query(
        'INSERT INTO orders (user_id, product_id, quantity, total_price) VALUES ($1, $2, $3, $4) RETURNING id, user_id, product_id, quantity, total_price, status, created_at',
        [userId, productId, quantity, totalPrice]
      );

      // 4 — Deduct stock
      await query('UPDATE products SET stock = stock - $1 WHERE id = $2', [quantity, productId]);

      // Invalidate product cache — stock changed
      await Promise.all([
        redis.del(`products:${productId}`),
        redis.del('products:all'),
      ]);

      span.setAttribute('order.id',               rows[0].id);
      span.setAttribute('cache.invalidated',       true);
      res.status(201).json(rows[0]);
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      console.error(JSON.stringify({ type: 'route_error', route: 'POST /orders', message: err.message, timestamp: new Date().toISOString() }));
      res.status(500).json({ error: 'Failed to create order' });
    } finally {
      span.end();
    }
  });
});

// ── Eval: stock availability ─────────────────────────────────
async function submitStockEval(traceId: string, productId: number, stock: number, requested: number, inStock: boolean): Promise<void> {
  if (!isInitialized()) return;
  try {
    const result = await submitEvalsBatch([{
      traceId,
      metricName:  'stock_availability',
      score:        inStock ? 1.0 : 0.0,
      label:        inStock ? 'in_stock' : 'out_of_stock',
      evalType:    'rule_based',
      explanation: `product_id=${productId} stock=${stock}, requested=${requested}`,
    }]);
    if (result?.error) console.warn('[Eval] stock_availability error:', result.error);
  } catch (err: any) {
    console.warn('[Eval] orders submitEvalsBatch failed:', err.message);
  }
}

export default router;
