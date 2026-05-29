import 'dotenv/config';
import { init } from '@nirikshaai/sdk';

const apiKey = process.env.NIRIKSHA_API_KEY ?? '';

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
  });

  console.log('[Niriksha] SDK initialized');
  console.log(`  service:  ${process.env.NIRIKSHA_SERVICE_NAME ?? 'node-api-poc'}`);
  console.log(`  endpoint: ${process.env.NIRIKSHA_ENDPOINT ?? 'https://app.niriksha.ai'}`);
}
