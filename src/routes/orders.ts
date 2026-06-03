import { Router, Request, Response } from 'express';
import { trace, SpanStatusCode, context } from '@opentelemetry/api';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { submitEvalsBatch, isInitialized } from '@nirikshaai/sdk';

const otelLogger = logs.getLogger('node-api-poc-orders', '1.0.0');
import { query, withTransaction } from '../db';
import { invalidateCacheKeys } from '../cache';
import { parsePositiveInt } from '../validation';

const router = Router();
const tracer = trace.getTracer('orders-route');

function isValidQuantity(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 10000;
}

function toMoneyString(value: number): string {
  return (Math.round(value * 100) / 100).toFixed(2);
}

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
      otelLogger.emit({ severityNumber: SeverityNumber.ERROR, severityText: 'ERROR', body: 'route_error', attributes: { 'http.route': 'GET /orders', 'error.message': err.message }, context: context.active() });
      res.status(500).json({ error: 'Failed to fetch orders' });
    } finally {
      span.end();
    }
  });
});

router.get('/user/:userId', async (req: Request, res: Response) => {
  const userId = parsePositiveInt(req.params.userId);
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
      otelLogger.emit({ severityNumber: SeverityNumber.ERROR, severityText: 'ERROR', body: 'route_error', attributes: { 'http.route': 'GET /orders/user/:userId', 'error.message': err.message }, context: context.active() });
      res.status(500).json({ error: 'Failed to fetch orders' });
    } finally {
      span.end();
    }
  });
});

router.get('/:id', async (req: Request, res: Response) => {
  const id = parsePositiveInt(req.params.id);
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
      otelLogger.emit({ severityNumber: SeverityNumber.ERROR, severityText: 'ERROR', body: 'route_error', attributes: { 'http.route': 'GET /orders/:id', 'error.message': err.message }, context: context.active() });
      res.status(500).json({ error: 'Failed to fetch order' });
    } finally {
      span.end();
    }
  });
});

router.post('/', async (req: Request, res: Response) => {
  const { user_id, product_id, quantity } = req.body ?? {};

  const userId = parsePositiveInt(user_id);
  const productId = parsePositiveInt(product_id);

  if (userId === null) { res.status(400).json({ error: 'valid user_id required' }); return; }
  if (productId === null) { res.status(400).json({ error: 'valid product_id required' }); return; }
  if (!isValidQuantity(quantity)) { res.status(400).json({ error: 'quantity must be an integer between 1 and 10000' }); return; }

  await tracer.startActiveSpan('orders.create', async (span) => {
    span.setAttribute('order.user_id', userId);
    span.setAttribute('order.product_id', productId);
    span.setAttribute('order.quantity', quantity);

    try {
      const createdOrder = await withTransaction(async (tx) => {
        const userCheck = await tx.query('SELECT id FROM users WHERE id = $1', [userId]);
        if (userCheck.rows.length === 0) {
          span.setAttribute('order.user_found', false);
          return { kind: 'user_missing' } as const;
        }
        span.setAttribute('order.user_found', true);

        const productCheck = await tx.query(
          'SELECT id, price, stock FROM products WHERE id = $1 FOR UPDATE',
          [productId],
        );
        if (productCheck.rows.length === 0) {
          span.setAttribute('order.product_found', false);
          return { kind: 'product_missing' } as const;
        }

        const product = productCheck.rows[0] as { id: number; price: string; stock: number };
        const unitPrice = Number(product.price);
        const inStock = product.stock >= quantity;
        const totalPrice = toMoneyString(unitPrice * quantity);

        span.setAttribute('order.product_found', true);
        span.setAttribute('order.stock_available', product.stock);
        span.setAttribute('order.in_stock', inStock);
        span.setAttribute('order.total_price', Number(totalPrice));

        if (!inStock) {
          return {
            kind: 'insufficient_stock',
            available: product.stock,
            stock: product.stock,
            inStock,
          } as const;
        }

        const inserted = await tx.query(
          'INSERT INTO orders (user_id, product_id, quantity, total_price) VALUES ($1, $2, $3, $4) RETURNING id, user_id, product_id, quantity, total_price, status, created_at',
          [userId, productId, quantity, totalPrice],
        );

        const stockUpdate = await tx.query(
          'UPDATE products SET stock = stock - $1 WHERE id = $2 RETURNING stock',
          [quantity, productId],
        );

        return {
          kind: 'created',
          order: inserted.rows[0],
          remainingStock: stockUpdate.rows[0]?.stock,
          stock: product.stock,
          inStock,
        } as const;
      });

      if (createdOrder.kind === 'user_missing') {
        res.status(404).json({ error: 'User not found' });
        return;
      }
      if (createdOrder.kind === 'product_missing') {
        res.status(404).json({ error: 'Product not found' });
        return;
      }
      if (createdOrder.kind === 'insufficient_stock') {
        await submitStockEval(span.spanContext().traceId, productId, createdOrder.stock, quantity, createdOrder.inStock);
        res.status(409).json({ error: `Insufficient stock - available: ${createdOrder.available}, requested: ${quantity}` });
        return;
      }

      await submitStockEval(span.spanContext().traceId, productId, createdOrder.stock, quantity, createdOrder.inStock);
      const cacheInvalidated = await invalidateCacheKeys(`products:${productId}`, 'products:all');
      span.setAttribute('order.id', createdOrder.order.id);
      span.setAttribute('product.stock_remaining', createdOrder.remainingStock ?? -1);
      span.setAttribute('cache.invalidated', cacheInvalidated);
      res.status(201).json(createdOrder.order);
    } catch (err: any) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      console.error(JSON.stringify({ type: 'route_error', route: 'POST /orders', message: err.message, timestamp: new Date().toISOString() }));
      otelLogger.emit({ severityNumber: SeverityNumber.ERROR, severityText: 'ERROR', body: 'route_error', attributes: { 'http.route': 'POST /orders', 'error.message': err.message }, context: context.active() });
      res.status(500).json({ error: 'Failed to create order' });
    } finally {
      span.end();
    }
  });
});

async function submitStockEval(traceId: string, productId: number, stock: number, requested: number, inStock: boolean): Promise<void> {
  if (!isInitialized()) return;

  try {
    const result = await submitEvalsBatch([{
      traceId,
      metricName: 'stock_availability',
      score: inStock ? 1.0 : 0.0,
      label: inStock ? 'in_stock' : 'out_of_stock',
      evalType: 'rule_based',
      explanation: `product_id=${productId} stock=${stock}, requested=${requested}`,
    }]);
    if (result?.error) console.warn('[Eval] stock_availability error:', result.error);
  } catch (err: any) {
    console.warn('[Eval] orders submitEvalsBatch failed:', err.message);
  }
}

export default router;
