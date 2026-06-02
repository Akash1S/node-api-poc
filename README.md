# node-api-poc

A Node.js REST API built with TypeScript, PostgreSQL, Redis, and NirikshaAI observability. Designed as a production-style proof of concept demonstrating how to instrument a backend service with distributed tracing, metrics, structured logs, and automated evaluation scoring.

---

## Tech Stack

| Layer | Technology |
|---|---|
| Runtime | Node.js 18+ |
| Language | TypeScript |
| Framework | Express |
| Database | PostgreSQL |
| Cache | Redis |
| Observability | NirikshaAI (OTLP over gRPC + HTTP evals) |

---

## Features

- **Users** — full CRUD with Redis read-through cache (60s TTL)
- **Products** — full CRUD with Redis read-through cache (5min TTL)
- **Orders** — create and list with JOIN queries, stock validation, and database transactions
- **Observability** — per-request traces, metrics, structured logs, and eval scores sent to NirikshaAI
- **Health check** — validates PostgreSQL and Redis connectivity
- **Rate limiting** — 100 requests per 15 minutes per IP
- **Graceful shutdown** — drains connections before exit

---

## Prerequisites

- Node.js 18+
- PostgreSQL 14+
- Redis 6+
- NirikshaAI API key (optional — app runs in mock mode without it)

---

## Getting Started

**1. Install dependencies**

```bash
npm install
```

**2. Configure environment**

```bash
cp .env.example .env
```

Edit `.env` with your values:

```env
# NirikshaAI
NIRIKSHA_API_KEY=nai_your_key_here

# PostgreSQL
POSTGRES_HOST=localhost
POSTGRES_PORT=5432
POSTGRES_DB=apidb
POSTGRES_USER=postgres
POSTGRES_PASSWORD=postgres

# Redis
REDIS_HOST=localhost
REDIS_PORT=6379

# Server
PORT=3000
NODE_ENV=development
```

**3. Run**

```bash
# Development (with hot reload)
npm run dev

# Production build
npm run build && npm start
```

---

## API Reference

### Health

```
GET /health
```

Returns PostgreSQL and Redis status.

---

### Users

```
GET    /users           List all users
GET    /users/:id       Get user by ID
POST   /users           Create user
PUT    /users/:id       Update user
DELETE /users/:id       Delete user
```

**Create user:**
```bash
curl -X POST http://localhost:3000/users \
  -H "Content-Type: application/json" \
  -d '{"name": "Akash Sharma", "email": "akash@example.com"}'
```

---

### Products

```
GET    /products        List all products
GET    /products/:id    Get product by ID
POST   /products        Create product
PUT    /products/:id    Update product
DELETE /products/:id    Delete product
```

**Create product:**
```bash
curl -X POST http://localhost:3000/products \
  -H "Content-Type: application/json" \
  -d '{"name": "Laptop", "description": "16GB RAM", "price": 999.99, "stock": 50}'
```

---

### Orders

```
GET  /orders              List all orders (with user and product details)
GET  /orders/:id          Get order by ID
GET  /orders/user/:userId List orders for a specific user
POST /orders              Place an order
```

**Place an order:**
```bash
curl -X POST http://localhost:3000/orders \
  -H "Content-Type: application/json" \
  -d '{"user_id": 1, "product_id": 1, "quantity": 2}'
```

Order placement validates user existence, checks available stock, deducts stock atomically, and calculates the total price.

---

## Observability

### Transport

| Channel | Endpoint | Data |
|---|---|---|
| gRPC (OTLP) | `grpc-ingest.niriksha.ai:443` | Traces, metrics, logs |
| HTTP | `https://app.niriksha.ai` | Eval scores |

### Traces

Every request produces a trace with spans for:
- Incoming HTTP request (method, route, status, latency)
- Redis GET/SET operations (hit/miss)
- PostgreSQL queries (operation, duration, rows)

### Metrics

| Metric | Description |
|---|---|
| `api.requests.total` | Request count by route, method, and status |
| `api.request.duration_ms` | Response time histogram |
| `cache.hits.total` | Redis cache hits |
| `cache.misses.total` | Redis cache misses |
| `db.query.duration_ms` | PostgreSQL query execution time |
| `api.errors.total` | Error count by route and error type |

### Eval Scores

Sent after every request (except `/health`):

| Eval | Scoring |
|---|---|
| `api_latency` | 1.0 = under 50ms, 0.7 = under 200ms, 0.3 = under 1s, 0.0 = over 1s |
| `api_health` | 1.0 = 2xx/3xx, 0.5 = 4xx, 0.0 = 5xx |

If `NIRIKSHA_API_KEY` is not set, the service starts normally but no data is sent upstream.

### Verify Connectivity

```bash
npm run check:niriksha
```

Checks HTTP reachability to the eval API and gRPC/HTTP2 connectivity to the OTLP ingest endpoint.

---

## Project Structure

```
src/
├── instrumentation.ts        NirikshaAI SDK initialisation
├── index.ts                  Express app and server startup
├── db.ts                     PostgreSQL connection and query wrapper
├── cache.ts                  Redis client
├── metrics.ts                OpenTelemetry metric instruments
├── validation.ts             Request input validation helpers
├── checkNirikshaTransports.ts  Transport connectivity check
├── middleware/
│   └── logger.ts             Request logging and eval submission
└── routes/
    ├── users.ts              User CRUD — Redis cache 60s TTL
    ├── products.ts           Product CRUD — Redis cache 5min TTL
    └── orders.ts             Order CRUD — no cache, JOIN queries, stock check
```

---

## License

MIT
