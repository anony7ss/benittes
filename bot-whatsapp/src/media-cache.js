import { downloadMediaMessage } from '@whiskeysockets/baileys';
import { readAsyncIterableWithLimit } from './security-utils.js';

const MAX_CACHE_ENTRIES = 8;
const MAX_CACHE_BYTES = 24 * 1024 * 1024;
const CACHE_TTL_MS = 45_000;
const downloads = new Map();
let cachedBytes = 0;

function removeEntry(key, entry) {
  if (downloads.get(key) !== entry) return;
  downloads.delete(key);
  if (entry.buffer) cachedBytes = Math.max(0, cachedBytes - entry.buffer.length);
}

function pruneCache() {
  const now = Date.now();
  for (const [key, entry] of downloads) {
    if (!entry.promise && entry.expiresAt <= now) removeEntry(key, entry);
  }
  while (downloads.size > MAX_CACHE_ENTRIES || cachedBytes > MAX_CACHE_BYTES) {
    const oldest = [...downloads.entries()].find(([, entry]) => !entry.promise);
    if (!oldest) break;
    removeEntry(oldest[0], oldest[1]);
  }
}

async function download(message, socket, maxBytes) {
  const stream = await downloadMediaMessage(
    message,
    'stream',
    {},
    { reuploadRequest: socket?.updateMediaMessage },
  );
  return readAsyncIterableWithLimit(stream, maxBytes);
}

/** Share the same in-flight WhatsApp download between AI processing and chat archival. */
export async function downloadMediaBuffer(message, socket, maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('Limite de mídia inválido.');
  const key = `${String(message?.key?.remoteJid || '')}:${String(message?.key?.id || '')}`;
  if (!key) return download(message, socket, maxBytes);

  pruneCache();
  let entry = downloads.get(key);
  if (entry?.buffer && entry.expiresAt > Date.now()) {
    if (entry.buffer.length > maxBytes) throw new Error('Mídia excede o limite permitido.');
    return entry.buffer;
  }
  if (entry?.promise) {
    const buffer = await entry.promise;
    if (buffer.length > maxBytes) throw new Error('Mídia excede o limite permitido.');
    return buffer;
  }
  if (entry) removeEntry(key, entry);

  entry = { buffer: null, expiresAt: 0, promise: null };
  const currentEntry = entry;
  entry.promise = download(message, socket, maxBytes)
    .then((buffer) => {
      if (downloads.get(key) === currentEntry) {
        currentEntry.promise = null;
        if (buffer.length <= MAX_CACHE_BYTES) {
          currentEntry.buffer = buffer;
          currentEntry.expiresAt = Date.now() + CACHE_TTL_MS;
          cachedBytes += buffer.length;
          pruneCache();
        } else {
          removeEntry(key, currentEntry);
        }
      }
      return buffer;
    })
    .catch((error) => {
      removeEntry(key, currentEntry);
      throw error;
    });
  downloads.set(key, entry);

  const buffer = await entry.promise;
  if (buffer.length > maxBytes) throw new Error('Mídia excede o limite permitido.');
  return buffer;
}
