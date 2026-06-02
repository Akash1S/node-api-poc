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

export async function readCacheValue(key: string): Promise<{ value: string | null; available: boolean }> {
  try {
    return { value: await redis.get(key), available: true };
  } catch (err: any) {
    console.warn(JSON.stringify({
      type: 'cache_error',
      operation: 'get',
      key,
      message: err.message,
      timestamp: new Date().toISOString(),
    }));
    return { value: null, available: false };
  }
}

export async function writeCacheValue(key: string, ttlSeconds: number, value: string): Promise<boolean> {
  try {
    await redis.setex(key, ttlSeconds, value);
    return true;
  } catch (err: any) {
    console.warn(JSON.stringify({
      type: 'cache_error',
      operation: 'setex',
      key,
      message: err.message,
      timestamp: new Date().toISOString(),
    }));
    return false;
  }
}

export async function invalidateCacheKeys(...keys: string[]): Promise<boolean> {
  if (keys.length === 0) return true;

  try {
    await redis.del(...keys);
    return true;
  } catch (err: any) {
    console.warn(JSON.stringify({
      type: 'cache_error',
      operation: 'del',
      keys,
      message: err.message,
      timestamp: new Date().toISOString(),
    }));
    return false;
  }
}

export async function closeRedis(): Promise<void> {
  if (redis.status === 'end' || redis.status === 'wait') return;

  try {
    await redis.quit();
  } catch {
    redis.disconnect();
  }
}
