import Redis from 'ioredis';

export const redis = new Redis({
  host:      process.env.REDIS_HOST     ?? 'localhost',
  port:      Number(process.env.REDIS_PORT ?? 6379),
  password:  process.env.REDIS_PASSWORD || undefined,
  lazyConnect: true,
});

redis.on('error', (err) => console.warn('[Redis] Connection error:', err.message));

export const CACHE_TTL_SECONDS = 60;

export async function connectRedis(): Promise<void> {
  await redis.connect();
  console.log('[Cache] Redis connected');
}
