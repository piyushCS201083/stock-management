import crypto from 'crypto';
import type { Request, Response, NextFunction } from 'express';
import type { StockCategoryId } from '../src/types/stock.ts';

export interface SseTicketEntry {
  ticketHash: string;
  loginId: string;
  role: 'branch' | 'master';
  branchId: string | null;
  allowedBranchIds: string[];
  allowedCategories: StockCategoryId[];
  label: string;
  expiresAt: number;
}

const SSE_TICKET_TTL_MS = 60 * 1000; // 60 seconds, single-use
const MAX_ACTIVE_SSE_TICKETS = 500;
const sseTickets = new Map<string, SseTicketEntry>();

function hashTicket(rawTicket: string): string {
  return crypto.createHash('sha256').update(rawTicket).digest('hex');
}

function purgeExpiredSseTickets(now = Date.now()) {
  for (const [key, entry] of sseTickets.entries()) {
    if (entry.expiresAt <= now) {
      sseTickets.delete(key);
    }
  }
}

export function issueSseTicket(access: {
  loginId: string;
  role: 'branch' | 'master';
  branchId: string | null;
  allowedBranchIds: string[];
  allowedCategories: StockCategoryId[];
  label: string;
}): { ticket: string; expiresInMs: number; expiresAt: string } {
  const now = Date.now();
  purgeExpiredSseTickets(now);
  if (sseTickets.size >= MAX_ACTIVE_SSE_TICKETS) {
    const oldestKey = sseTickets.keys().next().value;
    if (oldestKey) sseTickets.delete(oldestKey);
  }
  const ticket = crypto.randomBytes(24).toString('base64url');
  const ticketHash = hashTicket(ticket);
  const expiresAt = now + SSE_TICKET_TTL_MS;
  sseTickets.set(ticketHash, {
    ticketHash,
    loginId: access.loginId,
    role: access.role,
    branchId: access.branchId,
    allowedBranchIds: [...access.allowedBranchIds],
    allowedCategories: [...access.allowedCategories],
    label: access.label,
    expiresAt,
  });
  return {
    ticket,
    expiresInMs: SSE_TICKET_TTL_MS,
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

export function consumeSseTicket(rawTicket: string): SseTicketEntry | null {
  if (!rawTicket || typeof rawTicket !== 'string' || rawTicket.length < 16 || rawTicket.length > 128) {
    return null;
  }
  const now = Date.now();
  purgeExpiredSseTickets(now);
  const ticketHash = hashTicket(rawTicket);
  const entry = sseTickets.get(ticketHash);
  if (!entry) return null;
  // Single-use: delete immediately upon consumption
  sseTickets.delete(ticketHash);
  if (entry.expiresAt <= now) return null;
  return entry;
}

export interface RateLimitOptions {
  windowMs: number;
  maxRequests: number;
  keyPrefix: string;
  keyFn?: (req: Request) => string;
  message?: string;
}

interface RateBucket {
  count: number;
  resetAt: number;
}

export function createRateLimiter(options: RateLimitOptions) {
  const buckets = new Map<string, RateBucket>();
  const MAX_BUCKETS = 5000;

  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    if (buckets.size > MAX_BUCKETS) {
      for (const [k, v] of buckets.entries()) {
        if (v.resetAt <= now) buckets.delete(k);
      }
    }

    const clientIp = (
      req.ip ||
      req.socket.remoteAddress ||
      'unknown'
    ).slice(0, 64);

    const extraKey = options.keyFn ? options.keyFn(req) : '';
    const key = `${options.keyPrefix}:${clientIp}:${extraKey}`.slice(0, 160);

    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 1, resetAt: now + options.windowMs };
      buckets.set(key, bucket);
      return next();
    }

    bucket.count += 1;
    const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    res.setHeader('Retry-After', String(retryAfterSec));

    if (bucket.count > options.maxRequests) {
      return res.status(429).json({
        success: false,
        error: options.message || 'Too many requests. Please wait before trying again.',
        retryAfterSeconds: retryAfterSec,
      });
    }
    return next();
  };
}

/**
 * Resolves the client IP using Express's trust-proxy-verified req.ip
 * (matching Render's single reverse proxy hop when app.set('trust proxy', 1) is enabled).
 * Never parses arbitrary client-supplied X-Forwarded-For headers directly.
 */
export function resolveTrustedClientIp(req: Request): string {
  const candidate =
    (typeof req.ip === 'string' && req.ip.trim()) ||
    (typeof req.socket?.remoteAddress === 'string' && req.socket.remoteAddress.trim()) ||
    'unknown';
  return candidate.slice(0, 64);
}

export interface PersistentRateLimitCheckResult {
  allowed: boolean;
  count: number;
  retryAfterSeconds: number;
  resetAt?: string;
}

export interface PersistentRateLimitOptions {
  windowMs: number;
  maxRequests: number;
  keyPrefix: string;
  keyFn?: (req: Request) => string;
  message?: string;
  consume: (
    bucketKey: string,
    windowMs: number,
    maxRequests: number
  ) => Promise<PersistentRateLimitCheckResult>;
}

/**
 * Cross-instance persistent rate limiter backed by PostgreSQL / Supabase RPC
 * (or atomic local JSON file in local-only dev/test mode).
 * Fails securely with HTTP 503 if the persistent rate-limit check cannot complete.
 */
export function createPersistentRateLimiter(options: PersistentRateLimitOptions) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const clientIp = resolveTrustedClientIp(req);
    const ipHash = computeSha256Hex(clientIp);
    const extraRaw = options.keyFn ? options.keyFn(req) : '';
    const extraPart = extraRaw ? `:${computeSha256Hex(extraRaw).slice(0, 16)}` : '';
    const bucketKey = `${options.keyPrefix}:${ipHash}${extraPart}`.slice(0, 160);

    try {
      const result = await options.consume(bucketKey, options.windowMs, options.maxRequests);
      const retryAfterSec = Math.max(1, Math.ceil(Number(result.retryAfterSeconds) || 1));
      if (!result.allowed) {
        res.setHeader('Retry-After', String(retryAfterSec));
        return res.status(429).json({
          success: false,
          error: options.message || 'Too many requests. Please wait before trying again.',
          retryAfterSeconds: retryAfterSec,
        });
      }
      return next();
    } catch {
      return res.status(503).json({
        success: false,
        error: 'Request throttling service is temporarily unavailable. Please try again later.',
      });
    }
  };
}

export function computeSha256Hex(input: Buffer | string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

