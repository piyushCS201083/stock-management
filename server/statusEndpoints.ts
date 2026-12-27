import type express from 'express';

export type ConnectionState = 'supabase_connected' | 'disconnected' | 'local_mode';
export type StorageTarget = 'postgresql' | 'supabase' | 'local_file';

export interface RawDbStatus {
  engine?: string;
  connectionState?: ConnectionState;
  status?: 'connected' | 'disconnected' | 'local_mode';
  storage?: StorageTarget;
  postgresConnected?: boolean;
  remoteConfigured?: boolean;
  remoteRequired?: boolean;
  remoteConnected?: boolean;
  ephemeralStorageWarning?: boolean;
  hasPostgresUrl?: boolean;
  supabaseConfigured?: boolean;
  supabaseReady?: boolean;
  supabaseNeedsSchema?: boolean;
  supabaseNeedsServiceKey?: boolean;
  supabaseUsingSecretKey?: boolean;
  supabaseJwksConfigured?: boolean;
  supabaseLastError?: string;
  remoteError?: string;
  lastVerifiedAt?: string;
  supabaseProjectRef?: string;
  storageLocation?: string;
  resetEpoch?: string;
  resetDateIST?: string;
  cloudinary?: unknown;
}

export interface PublicHealthPayload {
  status: 'ok' | 'unavailable';
  healthy: boolean;
  service: 'stock-management-api';
  timestamp: string;
}

export interface AdminDbStatusPayload {
  success: boolean;
  status: 'connected' | 'disconnected' | 'local_mode';
  connectionState: ConnectionState;
  storage?: StorageTarget;
  postgresConnected: boolean;
  remoteConfigured: boolean;
  remoteRequired: boolean;
  remoteConnected: boolean;
  supabaseConfigured: boolean;
  supabaseReady: boolean;
  supabaseNeedsSchema: boolean;
  supabaseNeedsServiceKey: boolean;
  ephemeralStorageWarning: boolean;
  lastVerifiedAt?: string;
  resetEpoch?: string;
  resetDateIST?: string;
  error?: string;
  timestamp: string;
}

export interface BranchSyncStatusPayload {
  success: true;
  status: 'connected' | 'disconnected' | 'local_mode';
  connectionState: ConnectionState;
  storage?: StorageTarget;
  remoteRequired: boolean;
  remoteConnected: boolean;
  resetEpoch?: string;
  resetDateIST?: string;
  timestamp: string;
}

/**
 * Convert raw database/network/exception messages into safe, generic categories.
 * Never returns connection strings, hostnames, credentials, tokens, SQL, file paths, or stack traces.
 */
export function sanitizeDbErrorMessage(raw?: unknown): string | undefined {
  if (!raw) return undefined;
  const text = typeof raw === 'string' ? raw : raw instanceof Error ? raw.message : String(raw);
  if (!text.trim()) return undefined;

  // Strip connection URLs before classifying so password tokens inside URLs
  // do not misclassify network/generic failures as authentication errors.
  const scrubbed = text.replace(/postgres(?:ql)?:\/\/\S+/gi, '[db-url]');

  if (/enotfound|econnrefused|econnreset|network|fetch failed|unreachable|getaddrinfo/i.test(scrubbed)) {
    return 'Database connection unreachable';
  }
  if (/timeout|timed out|etimedout|statement timeout/i.test(scrubbed)) {
    return 'Database connection timed out';
  }
  if (/relation .* does not exist|schema|42p01|table .* not found/i.test(scrubbed)) {
    return 'Database schema setup required';
  }
  if (/tls|ssl|certificate|self[- ]signed|cert/i.test(scrubbed)) {
    return 'Database TLS verification failed';
  }
  if (/auth|password|credential|permission denied|invalid api key|jwt|unauthorized|\b401\b|\b403\b/i.test(scrubbed)) {
    return 'Database authentication or permission error';
  }
  if (/missing|not configured|unset/i.test(scrubbed)) {
    return 'Database configuration incomplete';
  }
  return 'Database connection unavailable';
}

export function buildPublicHealthPayload(available: boolean): PublicHealthPayload {
  return {
    status: available ? 'ok' : 'unavailable',
    healthy: available,
    service: 'stock-management-api',
    timestamp: new Date().toISOString(),
  };
}

function normalizeConnectionState(db?: RawDbStatus | null): ConnectionState {
  if (
    db?.connectionState === 'supabase_connected' ||
    db?.connectionState === 'disconnected' ||
    db?.connectionState === 'local_mode'
  ) {
    return db.connectionState;
  }
  if (db?.remoteConnected || db?.postgresConnected || db?.supabaseReady) {
    return 'supabase_connected';
  }
  if (db?.remoteRequired) {
    return 'disconnected';
  }
  return 'local_mode';
}

export function sanitizeAdminDbStatusPayload(db?: RawDbStatus | null): AdminDbStatusPayload {
  const connectionState = normalizeConnectionState(db);
  const status: 'connected' | 'disconnected' | 'local_mode' =
    connectionState === 'supabase_connected'
      ? 'connected'
      : connectionState === 'local_mode'
      ? 'local_mode'
      : 'disconnected';
  const sanitizedError = sanitizeDbErrorMessage(db?.remoteError || db?.supabaseLastError);

  return {
    success: connectionState !== 'disconnected',
    status,
    connectionState,
    ...(db?.storage ? { storage: db.storage } : {}),
    postgresConnected: Boolean(db?.postgresConnected),
    remoteConfigured: Boolean(db?.remoteConfigured),
    remoteRequired: Boolean(db?.remoteRequired),
    remoteConnected: Boolean(db?.remoteConnected),
    supabaseConfigured: Boolean(db?.supabaseConfigured),
    supabaseReady: Boolean(db?.supabaseReady),
    supabaseNeedsSchema: Boolean(db?.supabaseNeedsSchema),
    supabaseNeedsServiceKey: Boolean(db?.supabaseNeedsServiceKey),
    ephemeralStorageWarning: Boolean(db?.ephemeralStorageWarning),
    ...(db?.lastVerifiedAt ? { lastVerifiedAt: db.lastVerifiedAt } : {}),
    ...(db?.resetEpoch ? { resetEpoch: db.resetEpoch } : {}),
    ...(db?.resetDateIST ? { resetDateIST: db.resetDateIST } : {}),
    ...(sanitizedError ? { error: sanitizedError } : {}),
    timestamp: new Date().toISOString(),
  };
}

export function sanitizeBranchSyncStatusPayload(db?: RawDbStatus | null): BranchSyncStatusPayload {
  const connectionState = normalizeConnectionState(db);
  const status: 'connected' | 'disconnected' | 'local_mode' =
    connectionState === 'supabase_connected'
      ? 'connected'
      : connectionState === 'local_mode'
      ? 'local_mode'
      : 'disconnected';

  return {
    success: true,
    status,
    connectionState,
    ...(db?.storage ? { storage: db.storage } : {}),
    remoteRequired: Boolean(db?.remoteRequired),
    remoteConnected: Boolean(db?.remoteConnected),
    ...(db?.resetEpoch ? { resetEpoch: db.resetEpoch } : {}),
    ...(db?.resetDateIST ? { resetDateIST: db.resetDateIST } : {}),
    timestamp: new Date().toISOString(),
  };
}

export interface RegisterStatusRoutesDeps {
  requireAdmin: express.RequestHandler;
  requireBranchAccess: express.RequestHandler;
  pingRemoteDb: (force?: boolean) => Promise<RawDbStatus>;
  getDbStatus: () => RawDbStatus;
  forcePingRateLimiter?: express.RequestHandler;
  logger?: { error: (msg: string, ...args: unknown[]) => void };
}

export function registerStatusRoutes(app: express.Express, deps: RegisterStatusRoutesDeps) {
  const logger = deps.logger || console;

  // Minimal public health endpoint for Render/uptime checks.
  // Never exposes database connectivity details, paths, hostnames, credentials, or errors.
  app.get('/api/health', (_req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(buildPublicHealthPayload(true));
    } catch (err) {
      logger.error('[Server] Public health check error:', err);
      res.status(503).json(buildPublicHealthPayload(false));
    }
  });

  // Minimal authenticated sync status endpoint used by logged-in branch/master sessions
  // to obtain connectionState & resetEpoch without exposing internal diagnostics or errors.
  app.get('/api/sync/status', deps.requireBranchAccess, async (_req, res) => {
    try {
      const db = await deps.pingRemoteDb(false);
      res.json(sanitizeBranchSyncStatusPayload(db));
    } catch (err) {
      logger.error('[Server] Branch sync status error:', sanitizeDbErrorMessage(err));
      res.status(503).json({
        success: false,
        status: 'disconnected',
        connectionState: 'disconnected',
        error: 'Database status check unavailable',
        timestamp: new Date().toISOString(),
      });
    }
  });

  // Admin-only database status endpoint with strict sensitive-field redaction.
  const maybeLimitForcePing: express.RequestHandler = (req, res, next) => {
    const force = req.query.force === '1' || req.query.force === 'true';
    if (force && deps.forcePingRateLimiter) {
      return deps.forcePingRateLimiter(req, res, next);
    }
    return next();
  };

  app.get('/api/db/status', deps.requireAdmin, maybeLimitForcePing, async (req, res) => {
    try {
      const force = req.query.force === '1' || req.query.force === 'true';
      const db = await deps.pingRemoteDb(force);
      const payload = sanitizeAdminDbStatusPayload(db);
      res.status(payload.connectionState === 'disconnected' ? 503 : 200).json(payload);
    } catch (err) {
      logger.error('[Server] Admin db status check failed:', sanitizeDbErrorMessage(err));
      res.status(503).json({
        success: false,
        status: 'disconnected',
        connectionState: 'disconnected',
        postgresConnected: false,
        remoteConfigured: false,
        remoteRequired: false,
        remoteConnected: false,
        supabaseConfigured: false,
        supabaseReady: false,
        supabaseNeedsSchema: false,
        supabaseNeedsServiceKey: false,
        ephemeralStorageWarning: false,
        error: sanitizeDbErrorMessage(err) || 'Database status check failed',
        timestamp: new Date().toISOString(),
      });
    }
  });
}
