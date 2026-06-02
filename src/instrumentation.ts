import 'dotenv/config';
import { init } from '@nirikshaai/sdk';
import { parseBoolean } from './validation';

const apiKey = process.env.NIRIKSHA_API_KEY ?? '';
const tlsSkipVerify = parseBoolean(process.env.NIRIKSHA_TLS_SKIP_VERIFY);
const insecure = parseBoolean(process.env.NIRIKSHA_INSECURE);

if (!apiKey) {
  console.warn('[Niriksha] NIRIKSHA_API_KEY not set — running in mock mode (no data sent)');
} else {
  init({
    endpoint:     process.env.NIRIKSHA_ENDPOINT     ?? 'https://app.niriksha.ai',
    otlpEndpoint: process.env.NIRIKSHA_OTLP_ENDPOINT ?? 'grpc-ingest.niriksha.ai:443',
    apiKey,
    serviceName:  process.env.NIRIKSHA_SERVICE_NAME ?? 'node-api-poc',
    environment:  process.env.NODE_ENV              ?? 'production',
    enableMetrics: true,
    enableLogs:    true,
    tlsSkipVerify,
    insecure,
    caCertFile: process.env.NIRIKSHA_CA_CERT_FILE || undefined,
  });

  console.log('[Niriksha] SDK initialized');
  console.log(`  service:  ${process.env.NIRIKSHA_SERVICE_NAME ?? 'node-api-poc'}`);
  console.log(`  endpoint: ${process.env.NIRIKSHA_ENDPOINT ?? 'https://app.niriksha.ai'}`);
}
