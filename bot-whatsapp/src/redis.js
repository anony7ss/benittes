import Redis from 'ioredis';

export const REDIS_KEYS = {
  botServices: 'benittes:bot:services:v1',
  botSettings: 'benittes:bot:settings:v1',
};

let client = null;
let lastUrl = '';

function getRedis() {
  const url = String(process.env.REDIS_URL || '').trim();
  if (!url) return null;
  if (client && lastUrl === url) return client;

  client = new Redis(url, {
    maxRetriesPerRequest: 1,
    connectTimeout: 4000,
    enableOfflineQueue: false,
    lazyConnect: true,
    ...(url.startsWith('rediss://') ? { tls: { rejectUnauthorized: false } } : {}),
  });

  client.on('error', () => {
    // Fallback silencioso para o Supabase se o Redis estiver indisponível.
  });

  lastUrl = url;
  return client;
}

async function ensureConnected(instance) {
  if (instance.status === 'ready') return true;
  if (instance.status === 'wait') {
    await instance.connect();
    return true;
  }
  return instance.status === 'connecting';
}

export async function redisGetJson(key) {
  const instance = getRedis();
  if (!instance) return null;
  try {
    if (!(await ensureConnected(instance))) return null;
    const raw = await instance.get(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export async function redisSetJson(key, value, ttlSeconds = 300) {
  const instance = getRedis();
  if (!instance) return;
  try {
    if (!(await ensureConnected(instance))) return;
    await instance.set(key, JSON.stringify(value), 'EX', Math.max(1, Math.floor(ttlSeconds)));
  } catch {
    // Ignora falha de escrita no Redis.
  }
}

export async function redisDel(...keys) {
  const unique = [...new Set(keys.filter(Boolean))];
  if (!unique.length) return;
  const instance = getRedis();
  if (!instance) return;
  try {
    if (!(await ensureConnected(instance))) return;
    await instance.del(...unique);
  } catch {
    // Ignora falha de remoção no Redis.
  }
}
