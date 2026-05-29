import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import { expressMiddleware, flush, isInitialized } from '@nirikshaai/sdk';
import { initDb, pool } from './db';
import { connectRedis, redis } from './cache';
import { initMetrics } from './metrics';
import { requestLogger } from './middleware/logger';
import usersRouter    from './routes/users';
import productsRouter from './routes/products';
import ordersRouter   from './routes/orders';

// Validate PORT early — Number('abc') = NaN which causes a silent bind failure
const port = Number(process.env.PORT ?? 3000);
if (isNaN(port) || port < 1 || port > 65535) {
  console.error(`[FATAL] Invalid PORT: "${process.env.PORT}"`);
  process.exit(1);
}

const app = express();

// Trust reverse proxy (nginx, load balancer) so req.ip is the real client IP
app.set('trust proxy', 1);

app.use(helmet());                         // X-Frame-Options, HSTS, X-Content-Type-Options, etc.
app.use(express.json({ limit: '10kb' }));  // Reject oversized payloads — DoS prevention

app.use(expressMiddleware());
app.use(requestLogger());

// ── Health check — registered BEFORE rate limiter ────────────
// Monitoring systems poll this frequently; must not consume API rate limit budget
app.get('/health', async (_req, res) => {
  const span = trace.getTracer('api').startSpan('health.check');
  try {
    await pool.query('SELECT 1');
    await redis.ping();
    span.setAttribute('postgres.ok',     true);
    span.setAttribute('redis.ok',        true);
    span.setAttribute('db.pool.total',   pool.totalCount);
    span.setAttribute('db.pool.idle',    pool.idleCount);
    span.setAttribute('db.pool.waiting', pool.waitingCount);
    span.setStatus({ code: SpanStatusCode.OK });
    // Pool internals stay in spans only — not exposed in HTTP response
    res.json({ status: 'ok', postgres: 'up', redis: 'up' });
  } catch (err: any) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
    res.status(503).json({ status: 'error', message: 'Service unavailable' });
  } finally {
    span.end();
  }
});

// Rate limit: 100 requests per 15 minutes per IP — applied to API routes only
app.use(rateLimit({
  windowMs:        15 * 60 * 1000,
  max:             100,
  standardHeaders: true,
  legacyHeaders:   false,
  message:         { error: 'Too many requests — please try again later' },
}));

app.use('/users',    usersRouter);
app.use('/products', productsRouter);
app.use('/orders',   ordersRouter);

// ── Start ─────────────────────────────────────────────────────
async function start(): Promise<void> {
  initMetrics();
  await initDb();
  await connectRedis();

  app.listen(port, () => {
    console.log(JSON.stringify({ type: 'server_start', port, service: 'node-api-poc', timestamp: new Date().toISOString() }));
    console.log(`\n========================================`);
    console.log(`  node-api-poc listening on :${port}`);
    console.log(`  PostgreSQL + Redis + Niriksha AI`);
    console.log(`========================================`);
    console.log(`  GET    /health`);
    console.log(`  GET    /users          GET /users/:id`);
    console.log(`  POST   /users          PUT /users/:id          DELETE /users/:id`);
    console.log(`  GET    /products       GET /products/:id`);
    console.log(`  POST   /products       PUT /products/:id       DELETE /products/:id`);
    console.log(`  GET    /orders         GET /orders/:id         GET /orders/user/:userId`);
    console.log(`  POST   /orders\n`);
  });
}

start().catch((err) => {
  console.error(JSON.stringify({ type: 'fatal', message: err.message, timestamp: new Date().toISOString() }));
  process.exit(1);
});

async function shutdown(): Promise<void> {
  console.log(JSON.stringify({ type: 'server_shutdown', timestamp: new Date().toISOString() }));
  if (isInitialized()) {
    try { await flush(); } catch {}
  }
  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT',  shutdown);

// Catch unhandled errors — prevent silent crashes
process.on('uncaughtException', (err) => {
  console.error(JSON.stringify({ type: 'uncaught_exception', message: err.message, stack: err.stack, timestamp: new Date().toISOString() }));
  process.exit(1);
});

process.on('unhandledRejection', (reason: any) => {
  console.error(JSON.stringify({ type: 'unhandled_rejection', message: reason?.message ?? String(reason), timestamp: new Date().toISOString() }));
  process.exit(1);
});
