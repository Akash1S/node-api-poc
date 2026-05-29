import { metrics } from '@opentelemetry/api';

const meter = metrics.getMeter('node-api-poc', '1.0.0');

const noopCounter   = { add:    () => {} };
const noopHistogram = { record: () => {} };

let _requestCounter:  { add:    (v: number, a?: any) => void } = noopCounter;
let _requestDuration: { record: (v: number, a?: any) => void } = noopHistogram;
let _cacheHits:       { add:    (v: number, a?: any) => void } = noopCounter;
let _cacheMisses:     { add:    (v: number, a?: any) => void } = noopCounter;
let _dbQueryDuration: { record: (v: number, a?: any) => void } = noopHistogram;
let _errorCounter:    { add:    (v: number, a?: any) => void } = noopCounter;
let _ready = false;

export function initMetrics(): void {
  if (_ready) return;
  try {
    _requestCounter  = meter.createCounter('api.requests.total',        { description: 'Total HTTP requests by route/method/status' });
    _requestDuration = meter.createHistogram('api.request.duration_ms', { description: 'HTTP response time in ms' });
    _cacheHits       = meter.createCounter('cache.hits.total',          { description: 'Redis cache hits' });
    _cacheMisses     = meter.createCounter('cache.misses.total',        { description: 'Redis cache misses' });
    _dbQueryDuration = meter.createHistogram('db.query.duration_ms',    { description: 'PostgreSQL query execution time in ms' });
    _errorCounter    = meter.createCounter('api.errors.total',          { description: 'API errors by route and type' });
    _ready = true;
  } catch (err: any) {
    console.warn('[Metrics] Instrument init failed (OTel version mismatch) — metrics disabled:', err.message);
  }
}

export const requestCounter   = { add:    (v: number, a?: any) => _requestCounter.add(v, a) };
export const requestDuration  = { record: (v: number, a?: any) => _requestDuration.record(v, a) };
export const cacheHitsCounter = { add:    (v: number, a?: any) => _cacheHits.add(v, a) };
export const cacheMissCounter = { add:    (v: number, a?: any) => _cacheMisses.add(v, a) };
export const dbQueryDuration  = { record: (v: number, a?: any) => _dbQueryDuration.record(v, a) };
export const errorCounter     = { add:    (v: number, a?: any) => _errorCounter.add(v, a) };
