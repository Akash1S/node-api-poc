# NirikshaAI Connectivity Test Report
**Date:** 2 June 2026  
**Tested by:** Akash Sharma  
**Service:** node-api-poc  
**Environment:** Local Development (Windows 11, Node.js v24.14.1)

---

## Summary

| Component | Status | Result |
|---|---|---|
| HTTP — `https://app.niriksha.ai` | ✅ PASS | HTTP 200, TLS valid |
| gRPC — `grpc-ingest.niriksha.ai:443` | ✅ PASS | HTTP/2 (h2) negotiated, TLS 1.3 |
| DNS resolution — both hosts | ✅ PASS | Resolving correctly |
| POC API server | ✅ PASS | All endpoints responding |
| PostgreSQL connection | ✅ PASS | Connected, tables ready |
| Redis connection | ✅ PASS | Connected |

---

## 1. HTTP Endpoint — `https://app.niriksha.ai`

**Purpose:** Receives eval scores (`api_latency`, `api_health`) after each API request via `submitEvalsBatch()`.

### Connection Test
```
URL:            https://app.niriksha.ai
Protocol:       HTTP/1.1
HTTP Status:    200 OK
IP Address:     2606:4700:3030::ac43:9bb5
Port:           443
TLS:            Active (HTTPS)
```

### Timing Breakdown
```
DNS lookup:       41.8 ms
TCP connect:     136.3 ms
TLS handshake:   264.9 ms
Time to first byte: 1,113 ms
Total:           1,113 ms
```

### Result
✅ **PASS** — HTTP endpoint reachable, responding with 200 OK, TLS certificate valid.

---

## 2. gRPC Endpoint — `grpc-ingest.niriksha.ai:443`

**Purpose:** Receives OpenTelemetry traces, metrics, and logs via OTLP/gRPC protocol.

### Connection Test
```
URL:            grpc-ingest.niriksha.ai:443
Protocol:       HTTP/2 (h2) — gRPC transport confirmed
HTTP Status:    415 (expected — gRPC requires protobuf content-type, not plain HTTP)
IP Address:     2606:4700:3033::6815:4221
Port:           443
```

> **Note on HTTP 415:** This is the correct response when the gRPC endpoint receives a plain HTTP request (without the gRPC `content-type: application/grpc` header). It confirms the server is live and rejecting non-gRPC traffic as expected. The SDK sends proper gRPC frames — this will return 200.

### TLS Certificate Details
```
TLS Version:    TLS 1.3
Cipher Suite:   TLS_AES_256_GCM_SHA384
ALPN Protocol:  h2  ← confirms HTTP/2 / gRPC support
Certificate CN: niriksha.ai
Issuer:         Let's Encrypt (CN=E7)
Root CA:        ISRG Root X1 (Internet Security Research Group)
Verify Status:  0 (ok) — certificate chain fully trusted
```

### Certificate Chain
```
depth=2  C=US, O=Internet Security Research Group, CN=ISRG Root X1  ✅
depth=1  C=US, O=Let's Encrypt, CN=E7                                ✅
depth=0  CN=niriksha.ai                                              ✅
```

### Timing Breakdown
```
DNS lookup:       10.9 ms
TCP connect:     163.8 ms
TLS handshake:   348.1 ms
Total:           999.2 ms
```

### Result
✅ **PASS** — gRPC endpoint reachable, HTTP/2 negotiated, TLS 1.3 with valid Let's Encrypt certificate. Ready to receive OTLP traces, metrics, and logs.

---

## 3. DNS Resolution

| Hostname | IPv4 | IPv6 | Status |
|---|---|---|---|
| `app.niriksha.ai` | `104.21.66.33`, `172.67.155.181` | `2606:4700:3033::6815:4221`, `2606:4700:3030::ac43:9bb5` | ✅ Resolved |
| `grpc-ingest.niriksha.ai` | `104.21.66.33`, `172.67.155.181` | `2606:4700:3033::6815:4221`, `2606:4700:3030::ac43:9bb5` | ✅ Resolved |

Both hostnames resolve to Cloudflare infrastructure (CDN/proxy).

---

## 4. POC API Server — `http://localhost:3000`

**Stack:** Node.js + Express + PostgreSQL + Redis

### Endpoint Smoke Test

| Method | Endpoint | Status | Response Time | Result |
|---|---|---|---|---|
| GET | `/health` | 200 OK | 111 ms | ✅ PASS |
| GET | `/users` | 200 OK | 20 ms | ✅ PASS |
| GET | `/products` | 200 OK | 16 ms | ✅ PASS |
| GET | `/orders` | 200 OK | 15 ms | ✅ PASS |
| POST | `/users` | 201 Created | — | ✅ PASS |
| POST | `/products` | 201 Created | — | ✅ PASS |
| POST | `/orders` | 201 Created | — | ✅ PASS |
| POST | `/orders` (over-stock) | 400 Bad Request | — | ✅ PASS (correct error) |

### Infrastructure Check
```
PostgreSQL:   ✅ UP  (leavebot-postgres container, port 5432)
Redis:        ✅ UP  (leavebot-redis container, port 6379)
DB Tables:    ✅ users, products, orders — created on startup
```

### Cache Behaviour Verified
```
GET /users (1st call)  → Cache MISS — fetched from PostgreSQL  ✅
GET /users (2nd call)  → Cache HIT  — served from Redis (60s TTL) ✅
```

---

## 5. Data Flow — What Niriksha Will Receive

Once `NIRIKSHA_API_KEY` is configured:

### Via gRPC (`grpc-ingest.niriksha.ai:443`) — OTLP
- **Traces:** Full request span tree (HTTP → Redis → PostgreSQL) with timing and attributes
- **Metrics:** `api.requests.total`, `api.request.duration_ms`, `cache.hits.total`, `cache.misses.total`, `db.query.duration_ms`, `api.errors.total`
- **Logs:** Structured JSON per request (method, path, status, latency, trace_id, timestamp)

### Via HTTP (`https://app.niriksha.ai`) — REST
- **Eval scores** per request:
  - `api_latency`: `1.0` (< 50ms) → `0.7` (< 200ms) → `0.3` (< 1s) → `0.0` (≥ 1s)
  - `api_health`: `1.0` (2xx) → `0.5` (4xx) → `0.0` (5xx)
- Health endpoint `/health` is excluded from evals

---

## 6. Environment

| Component | Version / Value |
|---|---|
| Node.js | v24.14.1 |
| `@nirikshaai/sdk` | latest |
| `@opentelemetry/sdk-node` | 0.52.1 |
| `@opentelemetry/api` | ^1.9.0 |
| Operating System | Windows 11 |
| PostgreSQL | 15-alpine (Docker) |
| Redis | 7-alpine (Docker) |

---

## 7. Pending

| Item | Status |
|---|---|
| `NIRIKSHA_API_KEY` | ⚠️ Not set — running in mock mode. Set key to start sending data. |
| Real Niriksha eval submission | ⚠️ Pending API key |
| gRPC data transmission (end-to-end) | ⚠️ Pending API key |

---

## Conclusion

All connectivity checks passed. The POC server is fully operational with PostgreSQL and Redis. Both NirikshaAI endpoints (HTTP for evals, gRPC for OTLP telemetry) are reachable, DNS resolves correctly, and TLS certificates are valid.

**The only remaining step is setting the `NIRIKSHA_API_KEY` in `.env` to begin sending live telemetry data to NirikshaAI.**

```env
# .env
NIRIKSHA_API_KEY=nai_your_key_here
```

Then restart the server:
```bash
npm run dev
```

---
*Report generated: 2 June 2026 | node-api-poc v1.0.0*
