# Node.js API POC — NirikshaAI Observability

A Node.js REST API that connects to PostgreSQL and Redis, integrated with NirikshaAI to collect traces, metrics, logs and evaluation scores. Built to test how NirikshaAI monitors a backend service and detects performance issues in real time.

---

## What this POC does

- Connects to PostgreSQL for data storage and Redis as a cache layer
- Every database query and Redis operation is traced automatically
- Sends evaluation scores to NirikshaAI after each request (cache hit rate, response time, error rate)
- All logs are structured JSON and tied to trace IDs

---

## Prerequisites

- Node.js 18+
- PostgreSQL
- Redis
- NirikshaAI account at [app.niriksha.ai](https://app.niriksha.ai)
- API key 

---

## Install

```bash
cd node-api-poc
npm install
```

---

## Configure

```bash
cp .env.example .env
```

Set these in `.env`:

```env
NIRIKSHA_API_KEY=nai_your_key_here
POSTGRES_HOST=localhost
POSTGRES_USER=postgres
POSTGRES_PASSWORD=yourpassword
POSTGRES_DB=apidb
REDIS_HOST=localhost
```

---

## Run

```bash
npm run dev
```

---

## Endpoints

**Health**

| Method | Route | Description |
|--------|-------|-------------|
| GET | `/health` | Check PostgreSQL and Redis are up |

**Users**

| Method | Route | Description |
|--------|-------|-------------|
| GET | `/users` | Get all users (Redis cache → PostgreSQL fallback, 60s TTL) |
| GET | `/users/:id` | Get user by ID (Redis cache → PostgreSQL fallback, 60s TTL) |
| POST | `/users` | Create user |
| PUT | `/users/:id` | Update user |
| DELETE | `/users/:id` | Delete user |

**Products**

| Method | Route | Description |
|--------|-------|-------------|
| GET | `/products` | Get all products (Redis cache → PostgreSQL fallback, 5min TTL) |
| GET | `/products/:id` | Get product by ID (Redis cache → PostgreSQL fallback, 5min TTL) |
| POST | `/products` | Create product |
| PUT | `/products/:id` | Update product |
| DELETE | `/products/:id` | Delete product |

**Orders** — no cache, always reads from PostgreSQL

| Method | Route | Description |
|--------|-------|-------------|
| GET | `/orders` | Get all orders with user and product details (JOIN) |
| GET | `/orders/:id` | Get order by ID with user and product details |
| GET | `/orders/user/:userId` | Get all orders placed by a user |
| POST | `/orders` | Place an order — validates user, checks stock, deducts stock |

---

## Testing

```bash
# Health
curl http://localhost:3000/health

# ── Users ────────────────────────────────────────────────────
curl -X POST http://localhost:3000/users \
  -H "Content-Type: application/json" \
  -d '{"name": "Akash Sharma", "email": "akash@example.com"}'

curl http://localhost:3000/users       # cache miss — hits PostgreSQL
curl http://localhost:3000/users       # cache hit  — served from Redis
curl http://localhost:3000/users/1

curl -X PUT http://localhost:3000/users/1 \
  -H "Content-Type: application/json" \
  -d '{"name": "Akash S"}'

# ── Products ─────────────────────────────────────────────────
curl -X POST http://localhost:3000/products \
  -H "Content-Type: application/json" \
  -d '{"name": "Laptop", "description": "16GB RAM", "price": 999.99, "stock": 50}'

curl -X POST http://localhost:3000/products \
  -H "Content-Type: application/json" \
  -d '{"name": "Mouse", "price": 29.99, "stock": 200}'

curl http://localhost:3000/products    # cache miss — hits PostgreSQL
curl http://localhost:3000/products    # cache hit  — served from Redis (5min TTL)
curl http://localhost:3000/products/1

# ── Orders ───────────────────────────────────────────────────
# Place an order — validates user, checks stock, deducts stock
curl -X POST http://localhost:3000/orders \
  -H "Content-Type: application/json" \
  -d '{"user_id": 1, "product_id": 1, "quantity": 2}'

# Try ordering more than available stock
curl -X POST http://localhost:3000/orders \
  -H "Content-Type: application/json" \
  -d '{"user_id": 1, "product_id": 1, "quantity": 9999}'

curl http://localhost:3000/orders              # all orders with JOIN
curl http://localhost:3000/orders/1            # single order
curl http://localhost:3000/orders/user/1       # all orders by user 1
```

---

## What NirikshaAI receives

**Trace for each request:**

```
HTTP GET /users/1
  └── users.findOne
        cache.hit = false
        └── Redis GET users:1        1ms
        └── pg SELECT WHERE id      12ms
              db.operation = SELECT
              db.rows_affected = 1
              db.duration_ms = 12
```

**Metrics:**

| Metric | What it tracks |
|--------|---------------|
| `api.requests.total` | Request count by route and status |
| `api.request.duration_ms` | Response time |
| `cache.hits.total` | Redis hits |
| `cache.misses.total` | Redis misses |
| `db.query.duration_ms` | PostgreSQL query time |
| `api.errors.total` | 4xx and 5xx counts |

**Eval scores per request:**

| Eval | Score |
|------|-------|
| `cache_hit_rate` | 1.0 = Redis hit, 0.0 = miss |
| `api_latency` | 1.0 = under 50ms, 0.0 = over 1s |
| `api_health` | 1.0 = success, 0.0 = server error |

---

## Project structure

```
src/
├── instrumentation.ts     # SDK init — loads before everything else
├── index.ts               # Express app and server startup
├── db.ts                  # PostgreSQL connection and query wrapper
├── cache.ts               # Redis client
├── metrics.ts             # Custom metrics
├── routes/
│   ├── users.ts           # User CRUD — Redis cache 60s TTL
│   ├── products.ts        # Product CRUD — Redis cache 5min TTL
│   └── orders.ts          # Order CRUD — no cache, JOIN queries, stock check
└── middleware/
    └── logger.ts          # Request logging and eval submission
```

---

## License

MIT
