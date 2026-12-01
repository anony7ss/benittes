import Redis from "ioredis";

export const REDIS_KEYS = {
  publicServices: "benittes:public:services:v1",
  publicIdentity: "benittes:public:identity:v1",
  publicGalleryPrefix: "benittes:public:gallery:v1:",
  publicTv: "benittes:public:tv:v1",
  botServices: "benittes:bot:services:v1",
  botSettings: "benittes:bot:settings:v1",
} as const;

const globalForRedis = globalThis as typeof globalThis & {
  __benittesRedis?: Redis | null;
  __benittesRedisUrl?: string;
};

export function getRedisClient(): Redis | null {
  const url = process.env.REDIS_URL?.trim();
  if (!url) return null;

  if (globalForRedis.__benittesRedis && globalForRedis.__benittesRedisUrl === url) {
    return globalForRedis.__benittesRedis;
  }

  const client = new Redis(url, {
    maxRetriesPerRequest: 1,
    connectTimeout: 4000,
    enableOfflineQueue: false,
    lazyConnect: true,
    ...(url.startsWith("rediss://") ? { tls: { rejectUnauthorized: false } } : {}),
  });

  client.on("error", () => {
    // Fallback automático para Supabase/memória se o Redis estiver indisponível.
  });

  globalForRedis.__benittesRedis = client;
  globalForRedis.__benittesRedisUrl = url;
  return client;
}

async function ensureConnected(client: Redis): Promise<boolean> {
  if (client.status === "ready") return true;
  if (client.status === "wait") {
    await client.connect();
    return true;
  }
  return client.status === "connecting";
}

export async function redisCacheGetJson<T>(key: string): Promise<T | null> {
  const client = getRedisClient();
  if (!client) return null;
  try {
    if (!(await ensureConnected(client))) return null;
    const raw = await client.get(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function redisCacheSetJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
  const client = getRedisClient();
  if (!client) return;
  try {
    if (!(await ensureConnected(client))) return;
    await client.set(key, JSON.stringify(value), "EX", Math.max(1, Math.floor(ttlSeconds)));
  } catch {
    // Ignora falha de escrita no cache.
  }
}

export async function redisCacheDelete(...keys: string[]): Promise<void> {
  const unique = [...new Set(keys.filter(Boolean))];
  if (!unique.length) return;
  const client = getRedisClient();
  if (!client) return;
  try {
    if (!(await ensureConnected(client))) return;
    await client.del(...unique);
  } catch {
    // Ignora falha de invalidação no cache.
  }
}

export async function redisRateLimit(
  key: string,
  maxHits: number,
  windowSeconds: number,
): Promise<boolean | null> {
  const client = getRedisClient();
  if (!client) return null;
  try {
    if (!(await ensureConnected(client))) return null;
    const count = await client.incr(key);
    if (count === 1) {
      await client.expire(key, Math.max(1, Math.ceil(windowSeconds)));
    }
    return count <= maxHits;
  } catch {
    return null;
  }
}

export async function redisCacheDeleteByPrefix(prefix: string): Promise<void> {
  if (!prefix) return;
  const client = getRedisClient();
  if (!client) return;
  try {
    if (!(await ensureConnected(client))) return;
    let cursor = "0";
    do {
      const [nextCursor, keys] = await client.scan(cursor, "MATCH", `${prefix}*`, "COUNT", 100);
      cursor = nextCursor;
      if (keys.length) {
        await client.del(...keys);
      }
    } while (cursor !== "0");
  } catch {
    // Ignora falha de invalidação no cache.
  }
}

export async function invalidateDomainCaches(resource: string): Promise<void> {
  if (resource === "services") {
    await redisCacheDelete(REDIS_KEYS.publicServices, REDIS_KEYS.botServices);
  } else if (resource === "prices") {
    await redisCacheDelete(REDIS_KEYS.botServices);
  } else if (resource === "settings") {
    await redisCacheDelete(REDIS_KEYS.publicIdentity, REDIS_KEYS.botSettings);
  } else if (resource === "site_content") {
    await redisCacheDelete(REDIS_KEYS.publicIdentity);
  } else if (resource === "gallery") {
    await redisCacheDeleteByPrefix(REDIS_KEYS.publicGalleryPrefix);
  } else if (resource === "orders" || resource === "work_orders") {
    await redisCacheDelete(REDIS_KEYS.publicTv);
  }
}
