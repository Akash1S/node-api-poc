import 'dotenv/config';
import { init } from '@nirikshaai/sdk';
import { diag, DiagConsoleLogger, DiagLogLevel } from '@opentelemetry/api';
import { parseBoolean } from './validation';

const apiKey = process.env.NIRIKSHA_API_KEY ?? '';
const tlsSkipVerify = parseBoolean(process.env.NIRIKSHA_TLS_SKIP_VERIFY);
const insecure = parseBoolean(process.env.NIRIKSHA_INSECURE);
const enableMetrics = parseBoolean(process.env.NIRIKSHA_ENABLE_METRICS) ?? true;
const enableLogs = parseBoolean(process.env.NIRIKSHA_ENABLE_LOGS) ?? true;

if (!apiKey) {
  console.warn('[Niriksha] NIRIKSHA_API_KEY not set — running in mock mode (no data sent)');
} else {
  init({
    endpoint:     process.env.NIRIKSHA_ENDPOINT     ?? 'https://app.niriksha.ai',
    otlpEndpoint: process.env.NIRIKSHA_OTLP_ENDPOINT ?? 'grpc-ingest.niriksha.ai:443',
    apiKey,
    serviceName:  process.env.NIRIKSHA_SERVICE_NAME ?? 'node-api-poc',
    environment:  process.env.NODE_ENV              ?? 'production',
    enableMetrics,
    enableLogs,
    tlsSkipVerify,
    insecure,
    caCertFile: process.env.NIRIKSHA_CA_CERT_FILE || undefined,
  });

  // Work around an SDK diag logger recursion bug by restoring a safe OTel logger.
  diag.setLogger(new DiagConsoleLogger(), {
    logLevel: DiagLogLevel.ERROR,
    suppressOverrideMessage: true,
  });

  console.log('[Niriksha] SDK initialized');
  console.log(`  service:  ${process.env.NIRIKSHA_SERVICE_NAME ?? 'node-api-poc'}`);
  console.log(`  endpoint: ${process.env.NIRIKSHA_ENDPOINT ?? 'https://app.niriksha.ai'}`);
}
