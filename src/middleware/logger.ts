import { Request, Response, NextFunction } from 'express';
import { trace, context } from '@opentelemetry/api';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { submitEvalsBatch, isInitialized } from '@nirikshaai/sdk';
import { requestCounter, requestDuration, errorCounter } from '../metrics';

const otelLogger = logs.getLogger('node-api-poc', '1.0.0');

// Scores API latency: < 50ms = excellent, < 200ms = ok, < 1000ms = slow, >= 1000ms = critical
function latencyScore(ms: number): { score: number; label: string } {
  if (ms < 50)   return { score: 1.0, label: 'fast' };
  if (ms < 200)  return { score: 0.7, label: 'acceptable' };
  if (ms < 1000) return { score: 0.3, label: 'slow' };
  return           { score: 0.0, label: 'critical' };
}

export function requestLogger() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const startMs = Date.now();
    // Capture span NOW — inside res.on('finish') the async context is gone
    const span = trace.getActiveSpan();

    res.on('finish', async () => {
      const latencyMs = Date.now() - startMs;
      const status    = res.statusCode;
      const matchedRoute = req.route?.path as string | undefined;
      const route = matchedRoute ? `${req.baseUrl}${matchedRoute}` : req.originalUrl.split('?')[0];
      const path = req.originalUrl.split('?')[0];
      const method    = req.method;

      // ── Enrich the active OTel span ──────────────────────────
      if (span) {
        span.setAttribute('http.status_code',       status);
        span.setAttribute('http.response_time_ms',  latencyMs);
        span.setAttribute('http.route',             route);
        span.setAttribute('client.ip',              req.ip ?? 'unknown');
        span.setAttribute('http.user_agent',        (req.get('user-agent') ?? 'unknown').slice(0, 200));
        // Sanitize user-controlled header — alphanumeric + hyphens only, max 64 chars
        const rawReqId = String(req.headers['x-request-id'] ?? '');
        const safeReqId = rawReqId.replace(/[^a-zA-Z0-9\-]/g, '').slice(0, 64);
        span.setAttribute('http.request_id', safeReqId);
      }

      // ── Custom metrics ───────────────────────────────────────
      requestCounter.add(1,        { route, method, status: String(status) });
      requestDuration.record(latencyMs, { route, method });
      if (status >= 500) {
        errorCounter.add(1, { route, method, error_type: '5xx' });
      } else if (status >= 400) {
        errorCounter.add(1, { route, method, error_type: '4xx' });
      }

      // ── Structured log — stdout + OTel log pipeline → Niriksha
      const logBody = JSON.stringify({
        type:       'http_request',
        method,
        path,
        route,
        status,
        latency_ms: latencyMs,
        ip:         req.ip,
        user_agent: (req.get('user-agent') ?? '').slice(0, 200),
        trace_id:   span?.spanContext().traceId,
        timestamp:  new Date().toISOString(),
      });
      console.log(logBody);

      const severity = status >= 500 ? SeverityNumber.ERROR
                     : status >= 400 ? SeverityNumber.WARN
                     : SeverityNumber.INFO;
      otelLogger.emit({
        severityNumber: severity,
        severityText:   status >= 500 ? 'ERROR' : status >= 400 ? 'WARN' : 'INFO',
        body:           'http_request',
        attributes: {
          'http.method':      method,
          'http.route':       route,
          'http.path':        path,
          'http.status_code': status,
          'http.latency_ms':  latencyMs,
          'client.ip':        req.ip ?? '',
          'trace.id':         span?.spanContext().traceId ?? '',
        },
        context: context.active(),
      });

      // ── Evals ─────────────────────────────────────────────────
      const traceId = span?.spanContext().traceId;
      if (!isInitialized() || !traceId || req.path === '/health') return;

      const { score: lScore, label: lLabel } = latencyScore(latencyMs);
      const eScore = status < 400 ? 1.0 : status < 500 ? 0.5 : 0.0;
      const eLabel = status < 400 ? 'pass' : status < 500 ? 'client_error' : 'fail';

      try {
        const result = await submitEvalsBatch([
          {
            traceId,
            metricName:  'api_latency',
            score:        lScore,
            label:        lLabel,
            evalType:    'rule_based',
            explanation: `${method} ${route} — ${latencyMs}ms (HTTP ${status})`,
          },
          {
            traceId,
            metricName:  'api_health',
            score:        eScore,
            label:        eLabel,
            evalType:    'rule_based',
            explanation: `HTTP ${status} on ${method} ${route}`,
          },
        ]);
        if (result?.error) console.warn('[Eval] Request evals error:', result.error);
      } catch (err: any) {
        console.warn('[Eval] Request evals failed:', err.message);
      }
    });

    next();
  };
}
