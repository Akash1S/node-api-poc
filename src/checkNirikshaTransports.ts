import 'dotenv/config';
import { connect } from 'http2';
import { readFileSync } from 'fs';
import { parseBoolean } from './validation';

const httpBaseUrl = process.env.NIRIKSHA_ENDPOINT ?? 'https://app.niriksha.ai';
const grpcTarget = process.env.NIRIKSHA_OTLP_ENDPOINT ?? 'grpc-ingest.niriksha.ai:443';
const apiKey = process.env.NIRIKSHA_API_KEY;
const insecure = parseBoolean(process.env.NIRIKSHA_INSECURE) ?? false;
const tlsSkipVerify = parseBoolean(process.env.NIRIKSHA_TLS_SKIP_VERIFY) ?? false;
const caCert = process.env.NIRIKSHA_CA_CERT_FILE ? readFileSync(process.env.NIRIKSHA_CA_CERT_FILE) : undefined;
const timeoutMs = Number(process.env.NIRIKSHA_TRANSPORT_TIMEOUT_MS ?? 8000);

async function checkHttpTransport(): Promise<void> {
  const url = new URL('/api/v1/sdk/evals/batch', httpBaseUrl);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) headers['X-API-Key'] = apiKey;

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ evals: [] }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  console.log(`[HTTP] ${url.toString()} responded with ${res.status}`);
  if (!apiKey && (res.status === 401 || res.status === 403)) {
    console.log('[HTTP] Transport reachable; authentication was not verified because NIRIKSHA_API_KEY is not set.');
  }
}

async function checkGrpcTransport(): Promise<void> {
  const targetUrl = `${insecure ? 'http' : 'https'}://${grpcTarget}`;

  await new Promise<void>((resolve, reject) => {
    const session = connect(targetUrl, {
      ca: caCert,
      rejectUnauthorized: !tlsSkipVerify,
    });

    const timer = setTimeout(() => {
      session.destroy(new Error(`Timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const cleanup = () => clearTimeout(timer);

    session.once('connect', () => {
      cleanup();
      console.log(`[gRPC] ${targetUrl} accepted an HTTP/2 session`);
      session.close();
      resolve();
    });

    session.once('error', (err) => {
      cleanup();
      reject(err);
    });
  });
}

async function main(): Promise<void> {
  console.log('Checking Niriksha transports...');
  await checkHttpTransport();
  await checkGrpcTransport();
  console.log('Niriksha transport checks completed.');
}

main().catch((err: any) => {
  console.error('Transport check failed:', err.message);
  process.exit(1);
});
