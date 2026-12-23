import crypto from 'crypto';
import {
  recordCacheHit,
  recordCacheInvalidation,
  recordCacheMiss,
} from './diagnostics.ts';

interface CacheEntry<T> {
  value: T;
  etag: string;
  expiresAt: number;
  tags: string[];
}

const MAX_CACHE_ENTRIES = 256;
const store = new Map<string, CacheEntry<any>>();

/**
 * Compute a stable weak/strong ETag from a JSON-serializable payload.
 */
export function computeEtag(payload: unknown): string {
  const hash = crypto
    .createHash('sha1')
    .update(typeof payload === 'string' ? payload : JSON.stringify(payload))
    .digest('base64url')
    .slice(0, 20);
  return `"${hash}"`;
}

/**
 * Build a strictly branch- and category-scoped cache key so one branch's cached
 * response can NEVER be served to another branch or unauthorized user.
 */
export function buildScopedCacheKey(
  namespace: string,
  allowedBranchIds: string[],
  allowedCategories: string[],
  extra = ''
): string {
  const branchesPart = [...allowedBranchIds].sort().join(',');
  const catsPart = [...allowedCategories].sort().join(',');
  return `${namespace}|b:${branchesPart}|c:${catsPart}|${extra}`;
}

export function getCached<T>(key: string): { value: T; etag: string } | null {
  const entry = store.get(key);
  if (!entry) {
    recordCacheMiss();
    return null;
  }
  if (Date.now() > entry.expiresAt) {
    store.delete(key);
    recordCacheMiss();
    return null;
  }
  recordCacheHit();
  return { value: entry.value as T, etag: entry.etag };
}

export function setCached<T>(
  key: string,
  value: T,
  ttlMs: number,
  tags: string[]
): string {
  // Evict expired or oldest entries when bounded size is reached
  if (store.size >= MAX_CACHE_ENTRIES) {
    const now = Date.now();
    for (const [k, v] of store.entries()) {
      if (now > v.expiresAt) store.delete(k);
    }
    if (store.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = store.keys().next().value;
      if (oldestKey) store.delete(oldestKey);
    }
  }
  const etag = computeEtag(value);
  store.set(key, {
    value,
    etag,
    expiresAt: Date.now() + Math.max(1000, ttlMs),
    tags,
  });
  return etag;
}

export function invalidateCacheTags(tags: string[]) {
  if (!tags.length) return;
  const tagSet = new Set(tags);
  let removed = 0;
  for (const [k, v] of store.entries()) {
    if (v.tags.some((t) => tagSet.has(t))) {
      store.delete(k);
      removed += 1;
    }
  }
  if (removed > 0) {
    recordCacheInvalidation();
  }
}

export function clearAllResponseCache() {
  if (store.size > 0) {
    store.clear();
    recordCacheInvalidation();
  }
}
