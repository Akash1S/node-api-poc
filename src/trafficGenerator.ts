import 'dotenv/config';

const BASE_URL = process.env.BASE_URL ?? `http://127.0.0.1:${process.env.PORT ?? 3000}`;
const INTERVAL_MS = Number(process.env.TRAFFIC_INTERVAL_MS ?? 2000);

// ── Data pools ────────────────────────────────────────────────
const USERS = [
  { name: 'Alice Johnson',  email: () => `alice.${Date.now()}@example.com`  },
  { name: 'Bob Smith',      email: () => `bob.${Date.now()}@example.com`    },
  { name: 'Carol White',    email: () => `carol.${Date.now()}@example.com`  },
  { name: 'David Brown',    email: () => `david.${Date.now()}@example.com`  },
  { name: 'Eve Davis',      email: () => `eve.${Date.now()}@example.com`    },
];

const PRODUCTS = [
  { name: 'Laptop Pro',          description: '16GB RAM, 512GB SSD',      price: 1299.99, stock: 50  },
  { name: 'Wireless Mouse',      description: 'Ergonomic, silent clicks', price: 49.99,   stock: 200 },
  { name: 'USB-C Hub',           description: '7-in-1 multiport adapter', price: 39.99,   stock: 150 },
  { name: 'Mechanical Keyboard', description: 'RGB backlit, TKL layout',  price: 129.99,  stock: 80  },
  { name: 'Monitor 27"',         description: '4K IPS, 144Hz',            price: 599.99,  stock: 30  },
];

// ── HTTP helpers ──────────────────────────────────────────────
async function request(method: string, path: string, body?: object): Promise<{ status: number; data: any }> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

// ── Logger ────────────────────────────────────────────────────
function log(tag: string, method: string, path: string, status: number, detail: string): void {
  const icon = status >= 500 ? '🔴' : status >= 400 ? '🟡' : '🟢';
  console.log(`[${new Date().toISOString()}] ${icon} ${tag.padEnd(8)} ${method.padEnd(6)} ${path.padEnd(20)} ${status}  ${detail}`);
}

// ── Happy-path scenarios ──────────────────────────────────────
async function createUser(state: State): Promise<void> {
  const u = USERS[Math.floor(Math.random() * USERS.length)];
  const { status, data } = await request('POST', '/users', { name: u.name, email: u.email() });
  if (data.id) { state.userIds.push(data.id); if (state.userIds.length > 30) state.userIds.shift(); }
  log('HAPPY', 'POST', '/users', status, data.id ? `created user #${data.id}` : data.error);
}

async function createProduct(state: State): Promise<void> {
  const p = PRODUCTS[Math.floor(Math.random() * PRODUCTS.length)];
  const { status, data } = await request('POST', '/products', { ...p, price: +(p.price + Math.random() * 10).toFixed(2) });
  if (data.id) { state.productIds.push(data.id); if (state.productIds.length > 30) state.productIds.shift(); }
  log('HAPPY', 'POST', '/products', status, data.id ? `created product #${data.id}` : data.error);
}

async function createOrder(state: State): Promise<void> {
  if (!state.userIds.length || !state.productIds.length) return;
  const user_id    = state.userIds[Math.floor(Math.random() * state.userIds.length)];
  const product_id = state.productIds[Math.floor(Math.random() * state.productIds.length)];
  const quantity   = Math.floor(Math.random() * 3) + 1;
  const { status, data } = await request('POST', '/orders', { user_id, product_id, quantity });
  log('HAPPY', 'POST', '/orders', status, data.id ? `order #${data.id} (u${user_id} × p${product_id} × qty ${quantity})` : data.error);
}

async function listUsers(): Promise<void> {
  const { status, data } = await request('GET', '/users');
  const count = Array.isArray(data) ? data.length : (data.data?.length ?? '?');
  log('HAPPY', 'GET', '/users', status, `${count} users`);
}

async function listProducts(): Promise<void> {
  const { status, data } = await request('GET', '/products');
  const count = Array.isArray(data) ? data.length : (data.data?.length ?? '?');
  log('HAPPY', 'GET', '/products', status, `${count} products`);
}

async function getUser(state: State): Promise<void> {
  if (!state.userIds.length) return;
  const id = state.userIds[Math.floor(Math.random() * state.userIds.length)];
  const { status, data } = await request('GET', `/users/${id}`);
  log('HAPPY', 'GET', `/users/${id}`, status, data.name ?? data.error ?? '?');
}

// ── Negative-test scenarios ───────────────────────────────────

// 400 — missing required fields
async function missingRequiredFields(_state: State): Promise<void> {
  const { status, data } = await request('POST', '/users', { name: 'No Email' });
  log('NEG', 'POST', '/users', status, `missing email → ${data.error ?? JSON.stringify(data)}`);
}

// 400 — invalid price
async function invalidProductPrice(_state: State): Promise<void> {
  const { status, data } = await request('POST', '/products', { name: 'Bad Product', description: 'test', price: -50, stock: 10 });
  log('NEG', 'POST', '/products', status, `negative price → ${data.error ?? JSON.stringify(data)}`);
}

// 400 — zero quantity on order
async function zeroQuantityOrder(state: State): Promise<void> {
  if (!state.userIds.length || !state.productIds.length) return;
  const { status, data } = await request('POST', '/orders', {
    user_id: state.userIds[0], product_id: state.productIds[0], quantity: 0,
  });
  log('NEG', 'POST', '/orders', status, `zero qty → ${data.error ?? JSON.stringify(data)}`);
}

// 404 — non-existent user
async function notFoundUser(_state: State): Promise<void> {
  const fakeId = 999999 + Math.floor(Math.random() * 1000);
  const { status, data } = await request('GET', `/users/${fakeId}`);
  log('NEG', 'GET', `/users/${fakeId}`, status, `non-existent → ${data.error ?? JSON.stringify(data)}`);
}

// 404 — non-existent product
async function notFoundProduct(_state: State): Promise<void> {
  const fakeId = 999999 + Math.floor(Math.random() * 1000);
  const { status, data } = await request('GET', `/products/${fakeId}`);
  log('NEG', 'GET', `/products/${fakeId}`, status, `non-existent → ${data.error ?? JSON.stringify(data)}`);
}

// 409 — duplicate email (postgres unique constraint)
async function duplicateEmail(_state: State): Promise<void> {
  const fixedEmail = 'duplicate.test@example.com';
  // First insert might succeed or already exist — second will always conflict
  await request('POST', '/users', { name: 'First Insert', email: fixedEmail });
  const { status, data } = await request('POST', '/users', { name: 'Duplicate', email: fixedEmail });
  log('NEG', 'POST', '/users', status, `duplicate email → ${data.error ?? JSON.stringify(data)}`);
}

// 404 — order referencing a non-existent user
async function invalidForeignKey(_state: State): Promise<void> {
  const { status, data } = await request('POST', '/orders', { user_id: 999999, product_id: 999999, quantity: 1 });
  log('NEG', 'POST', '/orders', status, `invalid FK → ${data.error ?? JSON.stringify(data)}`);
}

// ── Latency scenarios ──────────────────────────────────────────

// Heavy JOIN — list all orders (grows over time, naturally slower)
async function latencyHeavyList(_state: State): Promise<void> {
  const t0 = Date.now();
  const { status, data } = await request('GET', '/orders');
  const ms = Date.now() - t0;
  const count = Array.isArray(data) ? data.length : '?';
  log('LATENCY', 'GET', '/orders', status, `${count} rows in ${ms}ms`);
}

// Sequential burst — 5 rapid GETs to see per-request variance
async function latencyBurst(_state: State): Promise<void> {
  const times: number[] = [];
  for (let i = 0; i < 5; i++) {
    const t0 = Date.now();
    await request('GET', '/products');
    times.push(Date.now() - t0);
  }
  const avg = Math.round(times.reduce((a, b) => a + b, 0) / times.length);
  const max = Math.max(...times);
  const min = Math.min(...times);
  log('LATENCY', 'GET', '/products', 200, `burst×5 avg=${avg}ms min=${min}ms max=${max}ms`);
}

// Orders by user — filtered JOIN query
async function latencyUserOrders(state: State): Promise<void> {
  if (!state.userIds.length) return;
  const id = state.userIds[Math.floor(Math.random() * state.userIds.length)];
  const t0 = Date.now();
  const { status, data } = await request('GET', `/orders/user/${id}`);
  const ms = Date.now() - t0;
  const count = Array.isArray(data) ? data.length : '?';
  log('LATENCY', 'GET', `/orders/user/${id}`, status, `${count} orders in ${ms}ms`);
}

// 400 — malformed JSON body
async function malformedJson(_state: State): Promise<void> {
  try {
    const res = await fetch(`${BASE_URL}/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{ bad json :::',
    });
    const data = await res.json().catch(() => ({})) as any;
    log('NEG', 'POST', '/users', res.status, `malformed JSON → ${data.error ?? JSON.stringify(data)}`);
  } catch (err: any) {
    log('NEG', 'POST', '/users', 0, `fetch error: ${err.message}`);
  }
}

// ── DB-logs scenarios ─────────────────────────────────────────

async function dbLogsDiagnostics(_state: State): Promise<void> {
  const t0 = Date.now();
  const { status, data } = await request('GET', '/db-logs');
  const ms = Date.now() - t0;
  const tables = Array.isArray(data.table_stats) ? data.table_stats.length : '?';
  log('DBLOGS', 'GET', '/db-logs', status, `pool=${JSON.stringify(data.pool)} tables=${tables} in ${ms}ms`);
}

async function dbLogsErrors(_state: State): Promise<void> {
  const { status, data } = await request('GET', '/db-logs/errors');
  log('DBLOGS', 'GET', '/db-logs/errors', status, `${data.count ?? '?'} db error events`);
}

async function dbLogsTestError(_state: State): Promise<void> {
  const { status, data } = await request('POST', '/db-logs/test-error');
  log('DBLOGS', 'POST', '/db-logs/test-error', status, `triggered=${data.triggered} → ${data.error ?? 'no error'}`);
}

// ── Main cycle ────────────────────────────────────────────────
interface State { userIds: number[]; productIds: number[] }

const HAPPY_SCENARIOS   = [createUser, createProduct, createOrder, createOrder, listUsers, listProducts, getUser];
const NEG_SCENARIOS     = [missingRequiredFields, invalidProductPrice, zeroQuantityOrder, notFoundUser, notFoundProduct, duplicateEmail, invalidForeignKey, malformedJson];
const LATENCY_SCENARIOS = [latencyHeavyList, latencyBurst, latencyUserOrders];
const DBLOG_SCENARIOS   = [dbLogsDiagnostics, dbLogsErrors, dbLogsTestError];

async function runCycle(state: State): Promise<void> {
  try {
    const roll = Math.random();
    if (roll < 0.55) {
      // 55% happy path
      const fn = HAPPY_SCENARIOS[Math.floor(Math.random() * HAPPY_SCENARIOS.length)];
      await fn(state);
    } else if (roll < 0.75) {
      // 20% negative / error tests
      const fn = NEG_SCENARIOS[Math.floor(Math.random() * NEG_SCENARIOS.length)];
      await fn(state);
    } else if (roll < 0.90) {
      // 15% latency tests
      const fn = LATENCY_SCENARIOS[Math.floor(Math.random() * LATENCY_SCENARIOS.length)];
      await fn(state);
    } else {
      // 10% db-logs diagnostics
      const fn = DBLOG_SCENARIOS[Math.floor(Math.random() * DBLOG_SCENARIOS.length)];
      await fn(state);
    }
  } catch (err: any) {
    console.error(`[traffic] unexpected error: ${err.message}`);
  }
}

// ── Wait for server ───────────────────────────────────────────
async function waitForServer(retries = 20): Promise<void> {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(`${BASE_URL}/health`);
      if (res.ok) { console.log(`[traffic] server ready at ${BASE_URL}`); return; }
    } catch {}
    console.log(`[traffic] waiting for server... (${i + 1}/${retries})`);
    await new Promise(r => setTimeout(r, 3000));
  }
  throw new Error(`Server not reachable at ${BASE_URL} after ${retries} attempts`);
}

// ── Entry point ───────────────────────────────────────────────
async function main(): Promise<void> {
  console.log(`Traffic generator → ${BASE_URL}  (interval: ${INTERVAL_MS}ms)`);
  console.log('70% happy path  |  30% negative tests (4xx/5xx errors)\n');

  await waitForServer();

  const state: State = { userIds: [], productIds: [] };

  // Seed initial data so orders can start immediately
  for (let i = 0; i < 3; i++) {
    const u = USERS[i];
    const uRes = await request('POST', '/users', { name: u.name, email: u.email() });
    if (uRes.data.id) state.userIds.push(uRes.data.id);

    const p = PRODUCTS[i];
    const pRes = await request('POST', '/products', { ...p });
    if (pRes.data.id) state.productIds.push(pRes.data.id);
  }
  console.log(`Seeded ${state.userIds.length} users, ${state.productIds.length} products.\n`);

  setInterval(() => runCycle(state), INTERVAL_MS);
}

main().catch(err => {
  console.error('Fatal:', err.message);
  process.exit(1);
});
