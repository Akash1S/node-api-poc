import express, { NextFunction, Request, Response } from 'express';
import type { Server } from 'http';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import { expressMiddleware, flush, isInitialized } from '@nirikshaai/sdk';
import { closeDb, initDb, pool } from './db';
import { closeRedis, connectRedis, redis } from './cache';
import { initMetrics } from './metrics';
import { requestLogger } from './middleware/logger';
import usersRouter from './routes/users';
import productsRouter from './routes/products';
import ordersRouter from './routes/orders';
import dblogsRouter from './routes/dblogs';

const port = Number(process.env.PORT ?? 3000);
if (isNaN(port) || port < 1 || port > 65535) {
  console.error(`[FATAL] Invalid PORT: "${process.env.PORT}"`);
  process.exit(1);
}

const app = express();
let server: Server | null = null;
let shuttingDown = false;

app.disable('x-powered-by');

const trustProxy = process.env.TRUST_PROXY;
if (trustProxy !== undefined) {
  if (/^\d+$/.test(trustProxy)) {
    app.set('trust proxy', Number(trustProxy));
  } else if (/^(true|false)$/i.test(trustProxy)) {
    app.set('trust proxy', /^true$/i.test(trustProxy));
  } else {
    app.set('trust proxy', trustProxy);
  }
}

app.use(helmet());
app.use(express.json({ limit: '10kb' }));

app.use(expressMiddleware());
app.use(requestLogger());

app.get('/health', async (_req, res) => {
  const span = trace.getTracer('api').startSpan('health.check');
  try {
    await pool.query('SELECT 1');
    await redis.ping();
    span.setAttribute('postgres.ok', true);
    span.setAttribute('redis.ok', true);
    span.setAttribute('db.pool.total', pool.totalCount);
    span.setAttribute('db.pool.idle', pool.idleCount);
    span.setAttribute('db.pool.waiting', pool.waitingCount);
    span.setStatus({ code: SpanStatusCode.OK });
    res.json({ status: 'ok', postgres: 'up', redis: 'up' });
  } catch (err: any) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
    res.status(503).json({ status: 'error', message: 'Service unavailable' });
  } finally {
    span.end();
  }
});

app.use(rateLimit({
  windowMs: 15 * 60 * 1000,
  max: parseInt(process.env.RATE_LIMIT_MAX ?? '1000', 10),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests - please try again later' },
}));

app.use('/users', usersRouter);
app.use('/products', productsRouter);
app.use('/orders', ordersRouter);
app.use('/db-logs', dblogsRouter);

app.use((req: Request, res: Response) => {
  res.status(404).json({ error: `Route not found: ${req.method} ${req.originalUrl.split('?')[0]}` });
});

app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) {
    next(err);
    return;
  }

  if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
    res.status(400).json({ error: 'Invalid JSON body' });
    return;
  }

  console.error(JSON.stringify({
    type: 'express_error',
    message: err?.message ?? String(err),
    timestamp: new Date().toISOString(),
  }));
  res.status(500).json({ error: 'Internal server error' });
});

async function start(): Promise<void> {
  initMetrics();
  await initDb();
  await connectRedis();

  server = app.listen(port, () => {
    console.log(JSON.stringify({ type: 'server_start', port, service: 'node-api-poc', timestamp: new Date().toISOString() }));
    console.log('\n========================================');
    console.log(`  node-api-poc listening on :${port}`);
    console.log('  PostgreSQL + Redis + Niriksha AI');
    console.log('========================================');
    console.log('  GET    /health');
    console.log('  GET    /users          GET /users/:id');
    console.log('  POST   /users          PUT /users/:id          DELETE /users/:id');
    console.log('  GET    /products       GET /products/:id');
    console.log('  POST   /products       PUT /products/:id       DELETE /products/:id');
    console.log('  GET    /orders         GET /orders/:id         GET /orders/user/:userId');
    console.log('  POST   /orders');
    console.log('  GET    /db-logs        GET /db-logs/errors');
    console.log('  POST   /db-logs/test-error\n');
  });

  server.keepAliveTimeout = 61_000;
  server.headersTimeout = 65_000;
}

start().catch((err) => {
  console.error(JSON.stringify({ type: 'fatal', message: err.message, timestamp: new Date().toISOString() }));
  process.exit(1);
});

async function shutdown(exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;

  console.log(JSON.stringify({ type: 'server_shutdown', timestamp: new Date().toISOString() }));

  if (server) {
    await new Promise<void>((resolve) => {
      server?.close(() => resolve());
    });
  }

  await Promise.allSettled([
    closeDb(),
    closeRedis(),
    isInitialized() ? flush() : Promise.resolve(),
  ]);

  process.exit(exitCode);
}

process.on('SIGTERM', () => { void shutdown(0); });
process.on('SIGINT', () => { void shutdown(0); });

process.on('uncaughtException', (err) => {
  console.error(JSON.stringify({ type: 'uncaught_exception', message: err.message, stack: err.stack, timestamp: new Date().toISOString() }));
  void shutdown(1);
});

process.on('unhandledRejection', (reason: any) => {
  console.error(JSON.stringify({
    type: 'unhandled_rejection',
    message: reason?.message ?? String(reason),
    stack: reason?.stack,
    timestamp: new Date().toISOString(),
  }));
  void shutdown(1);
});
