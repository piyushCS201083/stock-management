import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { verifyAuth } from '@supabase/server/core';
import {
  initDb,
  ensureDbReady,
  getActiveStorageTarget,
  isStrictRemoteRequired,
  isRemoteDbConfigured,
  getDbStatus,
  pingRemoteDb,
  getAllRecords,
  getRecord,
  saveRecord,
  saveRecordWithStatus,
  deleteRecord,
  getColumns,
  saveColumns,
  saveColumnsWithStatus,
  getTeamMembers,
  saveTeamMembers,
  saveTeamMembersWithStatus,
  logAudit,
  getAllSerials,
  getSerial,
  saveSerial,
  saveSerialWithStatus,
  bulkSaveSerials,
  bulkSaveSerialsWithStatus,
  deleteSerial,
  getAllChargerLedgers,
  getChargerLedger,
  saveChargerLedgerWithStatus,
  deleteChargerLedger,
  getChargerColumns,
  saveChargerColumns,
  saveChargerColumnsWithStatus,
  getAllChargerSerials,
  getChargerSerial,
  saveChargerSerial,
  saveChargerSerialWithStatus,
  bulkSaveChargerSerials,
  bulkSaveChargerSerialsWithStatus,
  deleteChargerSerial,
  getAllVehicleLedgers,
  getVehicleLedger,
  saveVehicleLedgerWithStatus,
  deleteVehicleLedger,
  getVehicleColumns,
  saveVehicleColumns,
  saveVehicleColumnsWithStatus,
  getAllVehicleSerials,
  getVehicleSerial,
  saveVehicleSerial,
  saveVehicleSerialWithStatus,
  bulkSaveVehicleSerials,
  bulkSaveVehicleSerialsWithStatus,
  deleteVehicleSerial,
  findActiveSerialsByTokensServer,
  getComponentColumns,
  saveComponentColumnsWithStatus,
  getAllComponentLedgers,
  getComponentLedger,
  saveComponentLedgerWithStatus,
  deleteComponentLedger,
  getAllComponentSerials,
  getComponentSerial,
  saveComponentSerialWithStatus,
  bulkSaveComponentSerialsWithStatus,
  deleteComponentSerial,
  getAllManufacturingLogs,
  executeVehicleManufacturing,
  syncManufacturedVehiclesToFactoryStockServer,
  getChargerRecords,
  saveChargerRecord,
  getVehicleRecords,
  saveVehicleRecord,
  getBranchTransfers,
  createBranchTransfer,
  receiveBranchTransfers,
  receiveBranchTransfersWithAtomicCommitServer,
  discardBranchTransfers,
  deleteBranchTransfer,
  adminUpdateSerialMovement,
  adminDeleteSerialMovement,
  adminDeleteLedgerTransaction,
  adminDeleteBranchTransferWithUndo,
  adminUpdateBranchTransfer,
  backupPermanentCodebase,
  exportFullDatabaseSnapshot,
  exportFullDatabaseExcelBuffer,
  exportFullSerialHistoryExcelBuffer,
  exportFullDatabasePdfBuffer,
  exportDateScopedPdfBuffer,
  triggerCloudSpaceBackupNow,
  restoreFullDatabaseSnapshot,
  getResetEpoch,
  getResetDateIST,
  previewFactoryResetCounts,
  factoryResetAllData,
  factoryResetBranchData,
  factoryResetCategoryData,
  getBackendAnalyticsSnapshot,
  verifyBranchLoginPassword,
  getBranchCredentialsSummary,
  getBranchCredentialMeta,
  getSessionSigningSecrets,
  updateBranchLoginPassword,
  bulkUpdateBranchLoginPasswords,
  createBranchLoginUser,
  updateBranchUserPermissions,
  deleteBranchLoginUser,
  reconcileZeroStockAndExcessSerialsServer,
  commitAtomicStockTransactionServer,
  purgeSerialLessStockServer,
  generateReconciliationDryRunReport,
  generateReconciliationReport,
  applyReconciliationWithReport,
  approveAndApplyReconciliationCorrection,
  deleteOrphanOrExcessSerialIndividual,
  resolveDuplicateMovementDiscrepancy,
  resolveMissingSerialDiscrepancy,
  resolveLocationMismatchDiscrepancy,
  resolveAllDiscrepanciesAndUndo,
  getReconciliationCorrectionAudits,
  ReconciliationReadError,
  ReconciliationStaleReportError,
  ReconciliationConflictError,
  ReconciliationValidationError,
  ReconciliationAuditError,
  ReconciliationRollbackError,
  getBackupScheduleStatus,
  getIncrementalSyncDelta,
  getRecordsPage,
  getSerialsPage,
  getChargerBoxes,
  getChargerBoxSummaries,
  getNextChargerBoxCode,
  validateChargerBoxSerials,
  createAndInwardChargerBox,
  bulkInwardChargerExcel,
  outwardChargerBox,
  scanNegativeStockDiagnosticsServer,
  correctNegativeStockHistoryServer,
  StockInvariantError,
  closeDbPool,
} from './server/db.ts';
import {
  ALL_FACTORY_CATEGORIES,
  ALL_STOCK_CATEGORIES,
  BRANCHES,
  DEFAULT_BRANCH_ID,
  FACTORY_BRANCH_ID,
  FACTORY_COMPONENT_CATEGORIES,
  isFactoryOnlyCategory,
  parseBatteryRecordKey,
  type BatterySerialItem,
  type StockCategoryId,
} from './src/types/stock.ts';
import {
  getCloudinaryStatus,
  listCloudSpaceBackups,
  readCloudSpaceSnapshot,
} from './server/cloudinary.ts';
import {
  getBandwidthDiagnostics,
  recordFullSyncRequest,
  recordGeminiOcrError,
  recordGeminiOcrRequest,
  recordGeminiOcrRetry,
  recordHttpResponse,
  recordIncrementalDeltaRequest,
  recordSseBroadcast,
  resetBandwidthDiagnostics,
  setSseActiveConnections,
} from './server/diagnostics.ts';
import {
  buildScopedCacheKey,
  getCached,
  invalidateCacheTags,
  setCached,
} from './server/responseCache.ts';
import {
  consumeSseTicket,
  createRateLimiter,
  issueSseTicket,
} from './server/security.ts';
import {
  createAdminAuthService,
  extractBearerToken,
  type AdminTokenClaims,
} from './server/adminAuth.ts';
import {
  registerStatusRoutes,
  sanitizeAdminDbStatusPayload,
  sanitizeDbErrorMessage,
} from './server/statusEndpoints.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
const isProduction = process.env.NODE_ENV === 'production';

app.set('trust proxy', 1);

if (isProduction) {
  const corsOriginEnv = process.env.CORS_ORIGIN;
  if (!corsOriginEnv || corsOriginEnv.trim() === '*' || corsOriginEnv.trim() === '') {
    throw new Error('CRITICAL SECURITY: CORS_ORIGIN environment variable must be explicitly configured and cannot be wildcard (*) or empty in production.');
  }
  const adminSecretEnv = process.env.ADMIN_SESSION_SECRET;
  const branchSecretEnv = process.env.BRANCH_SESSION_SECRET;
  if (!adminSecretEnv || !branchSecretEnv || adminSecretEnv.length < 32 || branchSecretEnv.length < 32) {
    throw new Error('CRITICAL SECURITY: ADMIN_SESSION_SECRET and BRANCH_SESSION_SECRET must be configured with strong secrets (>=32 chars) in production.');
  }
}

// Admin Authentication & Session Security (shared production module tested directly)
const adminAuth = createAdminAuthService();
const { verifyAdminToken, requireAdmin } = adminAuth;

// Branch & Master Access Session Tokens (uses env override or persistent DB-backed secret)
const BRANCH_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const revokedBranchJtis = new Set<string>();

interface BranchTokenClaims {
  jti: string;
  loginId: string;
  role: 'branch' | 'master';
  branchId: string | null;
  allowedBranchIds: string[];
  allowedCategories?: StockCategoryId[];
  label: string;
  credVersion: number;
  iat: number;
  exp: number;
}

export interface BranchAccessContext {
  loginId: string;
  role: 'branch' | 'master';
  branchId: string | null;
  allowedBranchIds: string[];
  allowedCategories: StockCategoryId[];
  label: string;
}

async function createBranchToken(
  payload: Omit<BranchTokenClaims, 'jti' | 'iat' | 'exp'>
): Promise<{ token: string; exp: number }> {
  const { branchSecret } = await getSessionSigningSecrets();
  const iat = Date.now();
  const exp = iat + BRANCH_TOKEN_TTL_MS;
  const fullClaims: BranchTokenClaims = {
    jti: crypto.randomBytes(16).toString('hex'),
    ...payload,
    iat,
    exp,
  };
  const payloadB64 = Buffer.from(JSON.stringify(fullClaims), 'utf-8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', branchSecret)
    .update(payloadB64)
    .digest('base64url');
  return { token: `${payloadB64}.${sig}`, exp };
}

async function verifyBranchTokenAsync(token?: string): Promise<BranchTokenClaims | null> {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  try {
    await ensureDbReady();
  } catch {}
  const { branchSecret } = await getSessionSigningSecrets();
  const expectedSig = crypto
    .createHmac('sha256', branchSecret)
    .update(payloadB64)
    .digest('base64url');

  const bufA = Buffer.from(sigB64, 'utf-8');
  const bufB = Buffer.from(expectedSig, 'utf-8');
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    return null;
  }

  try {
    const claims = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf-8')
    ) as BranchTokenClaims;
    if (!claims || !claims.loginId || !Array.isArray(claims.allowedBranchIds) || !claims.exp || claims.exp < Date.now()) {
      return null;
    }
    if (claims.jti && revokedBranchJtis.has(claims.jti)) {
      return null;
    }
    const meta = await getBranchCredentialMeta(claims.loginId);
    if (!meta.active || !meta.account) {
      return null;
    }
    if (Number(claims.credVersion || 0) < meta.version) {
      return null;
    }
    return {
      ...claims,
      role: meta.account.role,
      branchId: meta.account.branchId,
      allowedBranchIds: meta.account.allowedBranchIds,
      allowedCategories: meta.account.allowedCategories,
      label: meta.account.label,
    };
  } catch {
    return null;
  }
}

async function resolveBranchAccessFromToken(token?: string): Promise<BranchAccessContext | null> {
  if (!token) return null;
  const branchClaims = await verifyBranchTokenAsync(token);
  if (branchClaims) {
    return {
      loginId: branchClaims.loginId,
      role: branchClaims.role,
      branchId: branchClaims.branchId,
      allowedBranchIds: branchClaims.allowedBranchIds,
      allowedCategories: branchClaims.allowedCategories || [...ALL_STOCK_CATEGORIES],
      label: branchClaims.label,
    };
  }
  const adminClaims = await verifyAdminToken(token);
  if (adminClaims) {
    return {
      loginId: 'administrator',
      role: 'master',
      branchId: null,
      allowedBranchIds: BRANCHES.map((b) => b.id),
      allowedCategories: [...ALL_FACTORY_CATEGORIES],
      label: adminClaims.sub || 'Admin Master',
    };
  }
  return null;
}

async function requireBranchAccess(
  req: express.Request & { branchAccess?: BranchAccessContext },
  res: express.Response,
  next: express.NextFunction
) {
  const token = extractBearerToken(req);
  const access = await resolveBranchAccessFromToken(token);
  if (!access) {
    return res.status(401).json({
      success: false,
      branchAuthRequired: true,
      error: 'Branch or master login required',
    });
  }
  req.branchAccess = access;
  next();
}

function isBranchAllowed(access: BranchAccessContext | undefined, branchId?: string | null): boolean {
  if (!access) return false;
  if (access.role === 'master') return true;
  const target = branchId && branchId.trim() ? branchId.trim() : DEFAULT_BRANCH_ID;
  return access.allowedBranchIds.includes(target);
}

function normalizeCategoryId(category?: StockCategoryId | string | null): StockCategoryId {
  return ALL_FACTORY_CATEGORIES.includes(category as StockCategoryId)
    ? (category as StockCategoryId)
    : 'battery';
}

function isCategoryAllowed(access: BranchAccessContext | undefined, category?: StockCategoryId | string | null): boolean {
  if (!access) return false;
  if (access.role === 'master') return true;
  const target = normalizeCategoryId(category);
  return (access.allowedCategories || ALL_STOCK_CATEGORIES).includes(target);
}

function requireBranchCategory(category: StockCategoryId) {
  return (
    req: express.Request & { branchAccess?: BranchAccessContext },
    res: express.Response,
    next: express.NextFunction
  ) => {
    if (!isCategoryAllowed(req.branchAccess, category)) {
      return res.status(403).json({
        success: false,
        error: `Access denied: your account does not have permission for ${category} stock.`,
      });
    }
    next();
  };
}

// Real-Time Server-Sent Events (SSE) Hub
interface RealtimeClient {
  id: string;
  res: express.Response;
  allowedBranchIds: string[];
  allowedCategories: StockCategoryId[];
}
const realtimeClients: RealtimeClient[] = [];

function getEventCategory(event: string): StockCategoryId | null {
  if (
    event === 'RECORD_UPDATED' ||
    event === 'RECORD_DELETED' ||
    event === 'COLUMNS_UPDATED' ||
    event === 'SERIAL_UPDATED' ||
    event === 'SERIALS_BULK_UPDATED' ||
    event === 'SERIAL_DELETED'
  ) {
    return 'battery';
  }
  if (
    event === 'CHARGER_UPDATED' ||
    event === 'CHARGER_RECORD_UPDATED' ||
    event === 'CHARGER_RECORD_DELETED' ||
    event === 'CHARGER_COLUMNS_UPDATED' ||
    event === 'CHARGER_SERIAL_UPDATED' ||
    event === 'CHARGER_SERIALS_BULK_UPDATED' ||
    event === 'CHARGER_SERIAL_DELETED' ||
    event === 'CHARGER_BOXES_UPDATED'
  ) {
    return 'charger';
  }
  if (
    event === 'VEHICLE_UPDATED' ||
    event === 'VEHICLE_RECORD_UPDATED' ||
    event === 'VEHICLE_RECORD_DELETED' ||
    event === 'VEHICLE_COLUMNS_UPDATED' ||
    event === 'VEHICLE_SERIAL_UPDATED' ||
    event === 'VEHICLE_SERIALS_BULK_UPDATED' ||
    event === 'VEHICLE_SERIAL_DELETED' ||
    event === 'VEHICLE_MANUFACTURED'
  ) {
    return 'vehicle';
  }
  if (event.startsWith('CHASSIS_')) {
    return 'chassis';
  }
  if (event.startsWith('MOTOR_')) {
    return 'motor';
  }
  if (event.startsWith('CONTROLLER_')) {
    return 'controller';
  }
  return null;
}

function broadcastRealtime(event: string, payload: any, targetBranchIds?: string[]) {
  const timestamp = new Date().toISOString();
  const eventCategory = getEventCategory(event);
  // Proactively invalidate branch-scoped response cache tags on any live mutation
  if (event === 'COLUMNS_UPDATED') invalidateCacheTags(['columns', 'battery']);
  else if (event === 'TEAM_UPDATED') invalidateCacheTags(['team']);
  else if (event === 'CHARGER_COLUMNS_UPDATED') invalidateCacheTags(['charger_columns']);
  else if (event === 'CHARGER_BOXES_UPDATED') invalidateCacheTags(['charger_boxes']);
  else if (event === 'VEHICLE_COLUMNS_UPDATED') invalidateCacheTags(['vehicle_columns']);
  else if (event === 'TRANSFERS_UPDATED') invalidateCacheTags(['transfers', 'charger_boxes']);
  else if (event === 'FACTORY_RESET' || event === 'PERMANENT_SYNC_COMPLETE') {
    invalidateCacheTags(['columns', 'team', 'charger_columns', 'charger_boxes', 'vehicle_columns', 'transfers']);
  }
  recordSseBroadcast();
  for (let i = realtimeClients.length - 1; i >= 0; i--) {
    const client = realtimeClients[i];
    if (eventCategory && !client.allowedCategories.includes(eventCategory)) {
      continue;
    }
    if (
      targetBranchIds &&
      targetBranchIds.length > 0 &&
      !targetBranchIds.some((b) => client.allowedBranchIds.includes(b))
    ) {
      continue;
    }

    let scopedPayload = payload;
    if (event === 'TRANSFERS_UPDATED' && Array.isArray(payload)) {
      scopedPayload = payload.filter(
        (t: any) =>
          (client.allowedBranchIds.includes(t?.fromBranchId) ||
            client.allowedBranchIds.includes(t?.toBranchId)) &&
          client.allowedCategories.includes(normalizeCategoryId(t?.category))
      );
    } else if (
      (event === 'SERIALS_BULK_UPDATED' ||
        event === 'CHARGER_SERIALS_BULK_UPDATED' ||
        event === 'VEHICLE_SERIALS_BULK_UPDATED' ||
        event === 'CHASSIS_SERIALS_BULK_UPDATED' ||
        event === 'MOTOR_SERIALS_BULK_UPDATED' ||
        event === 'CONTROLLER_SERIALS_BULK_UPDATED') &&
      Array.isArray(payload)
    ) {
      scopedPayload = payload.filter((s: any) =>
        client.allowedBranchIds.includes(s?.branchId || DEFAULT_BRANCH_ID)
      );
      if (scopedPayload.length === 0) continue;
    }

    const message = `data: ${JSON.stringify({ event, payload: scopedPayload, timestamp })}\n\n`;
    try {
      client.res.write(message);
    } catch {
      realtimeClients.splice(i, 1);
    }
  }
}

// CORS configuration: always allow same-origin + configured CORS_ORIGIN without wildcard+credentials reflection
const configuredCorsOrigins =
  process.env.CORS_ORIGIN && process.env.CORS_ORIGIN.trim() !== '*'
    ? process.env.CORS_ORIGIN.split(',')
        .map((o) => o.trim().replace(/\/+$/, ''))
        .filter(Boolean)
    : [];

app.use(
  cors((req, callback) => {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.replace(/\/+$/, '') : '';
    const hostHeader = (req.headers['x-forwarded-host'] || req.headers.host || '').toString().split(',')[0].trim();
    let isSameOrigin = false;
    if (origin && hostHeader) {
      try {
        isSameOrigin = new URL(origin).host === hostHeader;
      } catch {}
    }
    const isExplicitlyAllowed = Boolean(origin && configuredCorsOrigins.includes(origin));

    if (!origin || isSameOrigin || isExplicitlyAllowed) {
      callback(null, {
        origin: true,
        methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization'],
        credentials: true,
      });
      return;
    }

    if (configuredCorsOrigins.length === 0) {
      // Cross-origin without credentials (auth uses Authorization: Bearer tokens, not cookies)
      callback(null, {
        origin: '*',
        methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization'],
        credentials: false,
      });
      return;
    }

    callback(null, {
      origin: false,
      methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
      credentials: false,
    });
  })
);

// Security headers (iframe-friendly for embedded previews and cross-origin API calls)
app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    frameguard: false,
  })
);

// Tighter global body size limit; large limits apply only to explicit restore/OCR routes
app.use((req, res, next) => {
  const largePayloadRoute =
    req.path === '/api/scan-barcode-ocr' ||
    req.path === '/api/cloud/cloudinary/restore' ||
    req.path === '/api/records/bulk' ||
    req.path.endsWith('/serials/bulk');
  express.json({ limit: largePayloadRoute ? '15mb' : '2mb' })(req, res, next);
});
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// Rate limiters for sensitive auth & AI OCR endpoints
const loginRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 25,
  keyPrefix: 'login',
  keyFn: (req) => String(req.body?.loginId || 'admin').trim().toLowerCase(),
  message: 'Too many login attempts. Please wait 15 minutes before trying again.',
});
const ocrRateLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,
  maxRequests: 30,
  keyPrefix: 'ocr',
  message: 'OCR scan rate limit reached. Please wait a moment before scanning again.',
});
const dbStatusForceRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 10,
  keyPrefix: 'db_status_force',
  message: 'Too many forced database status checks. Please wait before retrying.',
});

// Streaming gzip/deflate compression middleware for JSON/API responses.
// Automatically skips SSE streams (/api/realtime), binary/already-compressed formats, and 204/304.
app.use(
  compression({
    threshold: 1024,
    filter: (req, res) => {
      if (req.path === '/api/realtime' || req.path === '/realtime') return false;
      const contentType = String(res.getHeader('content-type') || '');
      if (contentType.includes('text/event-stream')) return false;
      if (
        contentType.includes('image/') ||
        contentType.includes('video/') ||
        contentType.includes('application/zip') ||
        contentType.includes('application/vnd.openxmlformats-officedocument')
      ) {
        return false;
      }
      return compression.filter(req, res);
    },
  })
);

// Lightweight non-blocking bandwidth diagnostics tracker on /api (never buffers or blocks event loop)
app.use('/api', (req, res, next) => {
  if (req.path === '/realtime') return next();
  let rawBytes = 0;
  let wireBytes = 0;
  let recorded = false;

  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);
  (res as any).write = (chunk: any, encoding?: any, cb?: any) => {
    if (chunk) {
      rawBytes += Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(String(chunk), encoding || 'utf-8');
    }
    return origWrite(chunk, encoding, cb);
  };
  (res as any).end = (chunk?: any, encoding?: any, cb?: any) => {
    if (chunk && typeof chunk !== 'function') {
      rawBytes += Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(String(chunk), encoding || 'utf-8');
    }
    return origEnd(chunk, encoding, cb);
  };

  res.once('finish', () => {
    if (recorded) return;
    recorded = true;
    const contentLen = Number(res.getHeader('content-length') || 0);
    const gzipped = /gzip|deflate|br/i.test(String(res.getHeader('content-encoding') || ''));
    wireBytes = contentLen > 0 ? contentLen : rawBytes;
    const effectiveRaw = Math.max(rawBytes, contentLen);
    recordHttpResponse({
      method: req.method,
      path: req.path,
      rawBytes: effectiveRaw,
      wireBytes,
      gzipped,
      statusCode: res.statusCode,
    });
  });

  next();
});

// Disable public proxy caching on all /api/* routes (ETag validation uses private, no-cache)
app.use('/api', async (req, res, next) => {
  if (req.path !== '/realtime') {
    res.setHeader('Cache-Control', 'private, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    if (req.path !== '/db/test') {
      try {
        await ensureDbReady();
      } catch {
        // fallback handled by db layer
      }
    }
  }
  next();
});

// Initialize DBMS connection (PostgreSQL or Supabase or persistent file)
initDb().catch((err) => {
  console.error('[Server] DBMS initialization error:', err);
});

// Short-lived, single-use SSE ticket endpoint (avoids long-lived branch tokens in URL query strings)
app.post('/api/realtime/ticket', requireBranchAccess, (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  const access = req.branchAccess!;
  const issued = issueSseTicket({
    loginId: access.loginId,
    role: access.role,
    branchId: access.branchId,
    allowedBranchIds: access.allowedBranchIds,
    allowedCategories: access.allowedCategories || [...ALL_STOCK_CATEGORIES],
    label: access.label,
  });
  res.json({ success: true, ...issued });
});

// Real-Time SSE Stream Endpoint (prefers single-use ticket or Authorization Bearer header)
app.get('/api/realtime', async (req, res) => {
  const ticketParam = typeof req.query.ticket === 'string' ? req.query.ticket.trim() : '';
  let access: BranchAccessContext | null = null;
  if (ticketParam) {
    const consumed = consumeSseTicket(ticketParam);
    if (consumed) {
      access = {
        loginId: consumed.loginId,
        role: consumed.role,
        branchId: consumed.branchId,
        allowedBranchIds: consumed.allowedBranchIds,
        allowedCategories: consumed.allowedCategories,
        label: consumed.label,
      };
    }
  } else {
    const bearer = extractBearerToken(req);
    if (bearer) {
      access = await resolveBranchAccessFromToken(bearer);
    } else if (process.env.NODE_ENV !== 'production' && typeof req.query.branchToken === 'string') {
      // Dev-only legacy fallback; production requires short-lived ticket or Bearer header
      access = await resolveBranchAccessFromToken(req.query.branchToken.trim());
    }
  }
  if (!access) {
    return res.status(401).json({ success: false, error: 'Authentication required for live stream' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const clientId = `client_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;
  const client: RealtimeClient = {
    id: clientId,
    res,
    allowedBranchIds: access.allowedBranchIds,
    allowedCategories: access.allowedCategories,
  };
  realtimeClients.push(client);
  setSseActiveConnections(realtimeClients.length);

  res.write(
    `data: ${JSON.stringify({
      event: 'CONNECTED',
      clientId,
      activeClients: realtimeClients.length,
      timestamp: new Date().toISOString(),
    })}\n\n`
  );

  const pingInterval = setInterval(() => {
    try {
      res.write(`:ping\n\n`);
    } catch {
      clearInterval(pingInterval);
    }
  }, 25000);

  req.on('close', () => {
    clearInterval(pingInterval);
    const idx = realtimeClients.findIndex((c) => c.id === clientId);
    if (idx !== -1) {
      realtimeClients.splice(idx, 1);
    }
    setSseActiveConnections(realtimeClients.length);
  });
});

function getDbResponseMeta() {
  const db = getDbStatus();
  return {
    storage: db.storage,
    connectionState: db.connectionState,
    remoteRequired: db.remoteRequired,
    remoteConnected: db.remoteConnected,
    ...(db.remoteError ? { remoteError: db.remoteError } : {}),
  };
}

// API Routes
registerStatusRoutes(app, {
  requireAdmin,
  requireBranchAccess,
  pingRemoteDb,
  getDbStatus,
  forcePingRateLimiter: dbStatusForceRateLimiter,
});

app.post('/api/db/test', requireAdmin, async (_req, res) => {
  try {
    await initDb();
    const rawDb = await pingRemoteDb(true);
    const db = sanitizeAdminDbStatusPayload(rawDb);
    const connected = db.connectionState === 'supabase_connected';
    const isLocalMode = db.connectionState === 'local_mode';
    if (!connected && !isLocalMode) {
      return res.status(503).json({
        success: false,
        db,
        error: db.error || 'Database is disconnected.',
        timestamp: new Date().toISOString(),
      });
    }
    res.json({
      success: true,
      db,
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    res.status(503).json({
      success: false,
      error: sanitizeDbErrorMessage(err) || 'Database connectivity check failed.',
      db: sanitizeAdminDbStatusPayload(getDbStatus()),
    });
  }
});

// Verify Supabase user JWT via SUPABASE_JWKS_URL using @supabase/server
app.get('/api/auth/verify', async (req, res) => {
  try {
    const headers = new Headers();
    if (req.headers.authorization) {
      headers.set('authorization', req.headers.authorization);
    }
    if (typeof req.headers.apikey === 'string') {
      headers.set('apikey', req.headers.apikey);
    }
    const webRequest = new Request(`http://localhost:${PORT}${req.originalUrl}`, {
      method: req.method,
      headers,
    });
    const { data, error } = await verifyAuth(webRequest, { auth: 'user' });
    if (error) {
      return res.status(error.status).json(error.toJSON());
    }
    res.json({ success: true, user: data.userClaims, authMode: data.authMode });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// =========================================================================
// Admin Authentication & Backend Data Analysis Routes
// =========================================================================

adminAuth.registerRoutes(app, loginRateLimiter);

app.get('/api/admin/analytics', requireAdmin, async (req, res) => {
  try {
    const snapshot = await getBackendAnalyticsSnapshot();
    res.json({
      success: true,
      data: snapshot,
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, error: err.message });
  }
});

function getSerialEventPrefix(category: StockCategoryId): string {
  if (category === 'charger') return 'CHARGER_';
  if (category === 'vehicle') return 'VEHICLE_';
  if (category === 'chassis') return 'CHASSIS_';
  if (category === 'motor') return 'MOTOR_';
  if (category === 'controller') return 'CONTROLLER_';
  return '';
}

app.post('/api/admin/movements/update', requireAdmin, async (req, res) => {
  try {
    const {
      category,
      serialNo,
      eventId,
      originalTimestamp,
      originalType,
      originalDate,
      updates,
    } = req.body || {};
    const result = await adminUpdateSerialMovement({
      category,
      serialNo,
      eventId,
      originalTimestamp,
      originalType,
      originalDate,
      updates,
    });
    const dbMeta = getDbResponseMeta();
    if (isStrictRemoteRequired() && !result.persistedToRemote) {
      return res.status(503).json({
        success: false,
        ...dbMeta,
        persistedToRemote: false,
        error: result.remoteError || 'Remote database write failed',
      });
    }
    const prefix = getSerialEventPrefix(result.category);
    if (result.category === 'charger') {
      invalidateCacheTags(['charger_boxes']);
      broadcastRealtime('CHARGER_BOXES_UPDATED', { reason: 'admin_movement_update' });
    }
    if (result.transfersUpdated) {
      invalidateCacheTags(['transfers']);
      const fullTransfers = await getBranchTransfers().catch(() => null);
      if (Array.isArray(fullTransfers)) {
        const affectedTransferBranches = Array.from(
          new Set(
            (result.updatedTransfers || [])
              .flatMap((t) => [t.fromBranchId, t.toBranchId])
              .filter(Boolean)
          )
        );
        broadcastRealtime(
          'TRANSFERS_UPDATED',
          fullTransfers,
          affectedTransferBranches.length > 0 ? affectedTransferBranches : undefined
        );
      }
    }
    const deletedSet = new Set(
      (result.reconciledDeletedSerials || []).map((sn) => String(sn || '').trim().toUpperCase()).filter(Boolean)
    );
    const normRenamedFrom = result.renamedFromSerialNo
      ? result.renamedFromSerialNo.trim().toUpperCase()
      : '';
    if (normRenamedFrom) {
      broadcastRealtime(`${prefix}SERIAL_DELETED`, { serialNo: normRenamedFrom });
    }
    deletedSet.forEach((sn) => {
      if (sn !== normRenamedFrom) {
        broadcastRealtime(`${prefix}SERIAL_DELETED`, { serialNo: sn });
      }
    });
    const normItemSerial = result.item.serialNo.trim().toUpperCase();
    if (!deletedSet.has(normItemSerial)) {
      broadcastRealtime(`${prefix}SERIAL_UPDATED`, { ...result.item, serialNo: normItemSerial });
    }
    (result.updatedRecords || []).forEach((rec) => {
      if (!rec?.date) return;
      broadcastRealtime(`${prefix}RECORD_UPDATED`, rec, [rec.branchId || DEFAULT_BRANCH_ID]);
    });
    res.json({
      success: true,
      data: result.item,
      renamedFromSerialNo: result.renamedFromSerialNo,
      reconciledDeletedSerials: result.reconciledDeletedSerials,
      updatedRecordsCount: result.updatedRecords?.length || 0,
      transfersUpdated: Boolean(result.transfersUpdated),
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 400).json({ success: false, error: err.message });
  }
});

app.post('/api/admin/movements/delete', requireAdmin, async (req, res) => {
  try {
    const {
      category,
      serialNo,
      eventId,
      originalTimestamp,
      originalType,
      originalDate,
    } = req.body || {};
    const result = await adminDeleteSerialMovement({
      category,
      serialNo,
      eventId,
      originalTimestamp,
      originalType,
      originalDate,
    });
    const dbMeta = getDbResponseMeta();
    if (isStrictRemoteRequired() && !result.persistedToRemote) {
      return res.status(503).json({
        success: false,
        ...dbMeta,
        persistedToRemote: false,
        error: result.remoteError || 'Remote database delete failed',
      });
    }
    const prefix = getSerialEventPrefix(result.category);
    if (result.category === 'charger') {
      invalidateCacheTags(['charger_boxes']);
    }
    const normSerial = result.serialNo.trim().toUpperCase();
    const extraDeleted = new Set(
      (result.reconciledDeletedSerials || []).map((sn) => String(sn || '').trim().toUpperCase()).filter(Boolean)
    );
    if (result.deletedSerial) {
      broadcastRealtime(`${prefix}SERIAL_DELETED`, { serialNo: normSerial });
      extraDeleted.delete(normSerial);
    }
    extraDeleted.forEach((sn) => {
      broadcastRealtime(`${prefix}SERIAL_DELETED`, { serialNo: sn });
    });
    if (
      result.category === 'charger' &&
      (result.updatedChargerBoxes || result.deletedSerial || (result.reconciledDeletedSerials?.length || 0) > 0)
    ) {
      broadcastRealtime('CHARGER_BOXES_UPDATED', {
        reason: 'admin_movement_delete',
        ...(result.updatedChargerBoxes ? { boxes: result.updatedChargerBoxes } : {}),
      });
    }
    if (result.item && !result.deletedSerial && !extraDeleted.has(result.item.serialNo.trim().toUpperCase())) {
      broadcastRealtime(`${prefix}SERIAL_UPDATED`, {
        ...result.item,
        serialNo: result.item.serialNo.trim().toUpperCase(),
      });
    }
    if (Array.isArray(result.updatedRecords)) {
      result.updatedRecords.forEach((rec) => {
        if (!rec?.date) return;
        broadcastRealtime(
          `${prefix}RECORD_UPDATED`,
          rec,
          [rec.branchId || DEFAULT_BRANCH_ID]
        );
      });
    }
    res.json({
      success: true,
      deletedSerial: result.deletedSerial,
      reconciledDeletedSerials: result.reconciledDeletedSerials,
      data: result.item || null,
      updatedRecordsCount: result.updatedRecords?.length || 0,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 400).json({ success: false, error: err.message });
  }
});

app.post('/api/admin/transactions/delete', requireAdmin, async (req, res) => {
  try {
    const { category, branchId, date, txId } = req.body || {};
    const result = await adminDeleteLedgerTransaction({
      category,
      branchId,
      date,
      txId,
    });
    const dbMeta = getDbResponseMeta();
    if (isStrictRemoteRequired() && !result.persistedToRemote) {
      return res.status(503).json({
        success: false,
        ...dbMeta,
        persistedToRemote: false,
        error: result.remoteError || 'Remote database delete failed',
      });
    }
    const prefix = getSerialEventPrefix(result.category);
    if (result.category === 'charger') {
      invalidateCacheTags(['charger_boxes']);
    }
    const seenDeleted = new Set<string>();
    (result.serialDeletions || []).forEach((sn) => {
      const normSn = String(sn || '').trim().toUpperCase();
      if (!normSn || seenDeleted.has(normSn)) return;
      seenDeleted.add(normSn);
      broadcastRealtime(`${prefix}SERIAL_DELETED`, { serialNo: normSn });
    });
    if (result.category === 'charger' && (result.updatedChargerBoxes || seenDeleted.size > 0)) {
      broadcastRealtime('CHARGER_BOXES_UPDATED', {
        reason: 'admin_tx_delete',
        ...(result.updatedChargerBoxes ? { boxes: result.updatedChargerBoxes } : {}),
      });
    }
    (result.serialUpdates || []).forEach((item) => {
      const normSn = String(item?.serialNo || '').trim().toUpperCase();
      if (!normSn) return;
      broadcastRealtime(`${prefix}SERIAL_UPDATED`, { ...item, serialNo: normSn });
    });
    (result.updatedRecords || []).forEach((rec) => {
      if (!rec?.date) return;
      broadcastRealtime(
        `${prefix}RECORD_UPDATED`,
        rec,
        [rec.branchId || result.branchId || DEFAULT_BRANCH_ID]
      );
    });
    res.json({
      success: true,
      updatedRecordsCount: result.updatedRecords?.length || 0,
      serialsAffected:
        (result.serialDeletions?.length || 0) + (result.serialUpdates?.length || 0),
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 400).json({ success: false, error: err.message });
  }
});

app.post('/api/admin/transfers/update', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const result = await adminUpdateBranchTransfer({
      transferId: body.transferId,
      date: body.date,
      fromBranchId: body.fromBranchId,
      toBranchId: body.toBranchId,
      status: body.status,
      category: body.category,
      partner: body.partner,
      notes: body.notes,
      items: body.items,
    });
    const dbMeta = getDbResponseMeta();
    if (isStrictRemoteRequired() && !result.persistedToRemote) {
      return res.status(503).json({
        success: false,
        ...dbMeta,
        persistedToRemote: false,
        error: result.remoteError || 'Remote database write failed',
      });
    }
    broadcastRealtime('TRANSFERS_UPDATED', result.transfers, [
      result.updated.fromBranchId,
      result.updated.toBranchId,
    ]);
    res.json({
      success: true,
      data: result.updated,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 400).json({ success: false, error: err.message });
  }
});

app.delete('/api/admin/transfers/:id', requireAdmin, async (req: express.Request & { admin?: AdminTokenClaims }, res) => {
  try {
    const transferId = typeof req.params.id === 'string' ? req.params.id.trim() : '';
    if (!transferId) {
      return res.status(400).json({ success: false, error: 'Transfer ID is required' });
    }
    const delRes = await adminDeleteBranchTransferWithUndo(transferId, req.admin?.sub || 'admin');
    const dbMeta = getDbResponseMeta();
    if (isStrictRemoteRequired() && !delRes.persistedToRemote) {
      return res.status(503).json({
        success: false,
        ...dbMeta,
        persistedToRemote: false,
        error: delRes.remoteError || 'Remote database delete failed',
      });
    }
    const prefix = getSerialEventPrefix(delRes.category);
    const seenDeletedSerials = new Set<string>();
    for (const sn of (delRes.serialDeletions || [])) {
      const normSn = typeof sn === 'string' ? sn.trim().toUpperCase() : '';
      if (!normSn || seenDeletedSerials.has(normSn)) continue;
      seenDeletedSerials.add(normSn);
      broadcastRealtime(`${prefix}SERIAL_DELETED`, { serialNo: normSn });
    }
    (delRes.serialUpdates || []).forEach((item) => {
      broadcastRealtime(`${prefix}SERIAL_UPDATED`, item);
    });
    (delRes.updatedRecords || []).forEach((rec) => {
      if (!rec?.date) return;
      broadcastRealtime(
        `${prefix}RECORD_UPDATED`,
        rec,
        [rec.branchId || DEFAULT_BRANCH_ID]
      );
    });
    if (delRes.updatedChargerBoxes) {
      invalidateCacheTags(['charger_boxes']);
      broadcastRealtime('CHARGER_BOXES_UPDATED', { boxes: delRes.updatedChargerBoxes }, [
        delRes.deleted.fromBranchId,
        delRes.deleted.toBranchId,
      ]);
    }
    broadcastRealtime('TRANSFERS_UPDATED', delRes.transfers, [
      delRes.deleted.fromBranchId,
      delRes.deleted.toBranchId,
    ]);
    res.json({
      success: true,
      updatedRecordsCount: delRes.updatedRecords?.length || 0,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : delRes.persistedToRemote,
    });
  } catch (err: any) {
    const status =
      typeof err?.statusCode === 'number' && [400, 403, 404, 409, 503].includes(err.statusCode)
        ? err.statusCode
        : /not found/i.test(err?.message || '')
        ? 404
        : 500;
    res.status(status).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

function sendReconciliationError(res: express.Response, err: any, fallbackMessage: string) {
  if (err instanceof ReconciliationReadError) {
    return res.status(503).json({
      success: false,
      status: 'failed',
      code: err.code,
      failedSources: err.failedSources,
      ...getDbResponseMeta(),
      error: err.message,
    });
  }
  if (err instanceof ReconciliationRollbackError) {
    return res.status(500).json({
      success: false,
      code: err.code,
      criticalIntegrityError: true,
      rollbackFailed: true,
      correctionId: err.correctionId,
      reportId: err.reportId,
      discrepancyId: err.discrepancyId,
      failedSteps: err.failedSteps,
      originalError: err.originalError,
      recoverySnapshot: err.recoverySnapshot,
      ...getDbResponseMeta(),
      error: err.message,
    });
  }
  if (
    err instanceof ReconciliationStaleReportError ||
    err instanceof ReconciliationConflictError ||
    err instanceof ReconciliationValidationError ||
    err instanceof ReconciliationAuditError
  ) {
    return res.status(err.statusCode).json({
      success: false,
      code: err.code,
      stale: err instanceof ReconciliationStaleReportError,
      duplicate: err instanceof ReconciliationConflictError,
      notCorrectable: err instanceof ReconciliationValidationError,
      ...getDbResponseMeta(),
      error: err.message,
    });
  }
  const status =
    typeof err?.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 600
      ? err.statusCode
      : 500;
  return res.status(status).json({
    success: false,
    ...getDbResponseMeta(),
    error: err?.message || fallbackMessage,
  });
}

app.get('/api/admin/reconcile-serial-stock/dry-run', requireAdmin, async (req, res) => {
  try {
    const branchId = typeof req.query.branchId === 'string' ? req.query.branchId.trim() : undefined;
    const report = await generateReconciliationDryRunReport({ branchId });
    res.json({ success: true, ...report, ...getDbResponseMeta() });
  } catch (err: any) {
    sendReconciliationError(res, err, 'Dry-run reconciliation report failed');
  }
});

// Legacy reconciliation endpoint hardened to route through P0-4.1 stale-report & strict audit checks
app.post(
  '/api/admin/reconcile-serial-stock',
  requireAdmin,
  async (req: express.Request & { admin?: AdminTokenClaims }, res) => {
    try {
      const confirmedByAdmin = req.body?.confirmedByAdmin === true;
      const branchId = typeof req.body?.branchId === 'string' ? req.body.branchId.trim() || undefined : undefined;
      if (!confirmedByAdmin) {
        const report = await generateReconciliationReport({ branchId });
        return res.json({
          success: true,
          requiresAdminConfirmation: true,
          message:
            'Dry-run report generated. No stock or serial records were changed. Pass confirmedByAdmin: true along with reportId and expectedSnapshotVersion after review to apply reconciliation.',
          report,
          ...getDbResponseMeta(),
        });
      }

      const rawCats = Array.isArray(req.body?.categories)
        ? req.body.categories.filter((c: unknown) => typeof c === 'string' && ALL_FACTORY_CATEGORIES.includes(c as StockCategoryId))
        : undefined;
      const outcome = await applyReconciliationWithReport({
        confirmedByAdmin: true,
        categories: rawCats && rawCats.length > 0 ? (rawCats as StockCategoryId[]) : undefined,
        branchId,
        purgeSerialLess: req.body?.purgeSerialLess === true,
        allowDestructivePurge: req.body?.allowDestructivePurge === true,
        confirmationText:
          typeof req.body?.confirmationText === 'string'
            ? req.body.confirmationText.trim()
            : undefined,
        reportId: typeof req.body?.reportId === 'string' ? req.body.reportId.trim() : undefined,
        expectedSnapshotVersion:
          typeof req.body?.expectedSnapshotVersion === 'string'
            ? req.body.expectedSnapshotVersion.trim()
            : undefined,
        requireSnapshotMatch: true,
        adminUserId: req.admin?.sub || 'admin',
        approvedAt: typeof req.body?.approvedAt === 'string' ? req.body.approvedAt.trim() : undefined,
        reason: typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined,
      });
      const dbMeta = getDbResponseMeta();
      broadcastRealtime('PERMANENT_SYNC_COMPLETE', {
        reconciled: outcome.reconciled,
        purged: outcome.purged,
        correctionAuditId: outcome.correctionAuditId,
      });
      res.json({
        success: true,
        correctionAuditId: outcome.correctionAuditId,
        reconciled: outcome.reconciled,
        purged: outcome.purged,
        report: outcome.report,
        ...dbMeta,
        persistedToRemote: dbMeta.storage !== 'local_file',
      });
    } catch (err: any) {
      sendReconciliationError(res, err, 'Serial stock reconciliation failed');
    }
  }
);

// V1.4 P0-4 / P0-4.1: Comprehensive Serial-Stock Reconciliation Report & Safe Confirmed Apply
const ALLOWED_RECON_TYPES = new Set([
  'all',
  'duplicate_serial',
  'missing_serial',
  'orphan_serial',
  'negative_stock',
  'invalid_location',
  'duplicate_movement',
  'inconsistent_transfer_state',
  'location_mismatch',
  'status_mismatch',
  'stock_quantity_mismatch',
]);

app.get('/api/admin/reconciliation/report', requireAdmin, async (req, res) => {
  try {
    const rawCat = typeof req.query.category === 'string' ? req.query.category.trim().toLowerCase() : '';
    let categories: StockCategoryId[] | undefined;
    if (rawCat && rawCat !== 'all') {
      if (!ALL_FACTORY_CATEGORIES.includes(rawCat as StockCategoryId)) {
        return res.status(400).json({
          success: false,
          error: `Invalid category filter "${rawCat}"`,
        });
      }
      categories = [rawCat as StockCategoryId];
    }

    const rawType = typeof req.query.discrepancyType === 'string' ? req.query.discrepancyType.trim() : 'all';
    if (!ALLOWED_RECON_TYPES.has(rawType)) {
      return res.status(400).json({
        success: false,
        error: `Invalid discrepancyType filter "${rawType}"`,
      });
    }

    const report = await generateReconciliationReport({
      categories,
      branchId: typeof req.query.branchId === 'string' ? req.query.branchId.trim() : undefined,
      modelId: typeof req.query.modelId === 'string' ? req.query.modelId.trim() : undefined,
      discrepancyType: rawType as any,
      status: typeof req.query.status === 'string' ? req.query.status.trim() : undefined,
      dateFrom: typeof req.query.dateFrom === 'string' ? req.query.dateFrom.trim() : undefined,
      dateTo: typeof req.query.dateTo === 'string' ? req.query.dateTo.trim() : undefined,
    });
    res.json({ success: true, report, ...getDbResponseMeta() });
  } catch (err: any) {
    sendReconciliationError(res, err, 'Reconciliation report generation failed');
  }
});

app.post(
  '/api/admin/reconciliation/apply',
  requireAdmin,
  async (req: express.Request & { admin?: AdminTokenClaims }, res) => {
    try {
      const rawCats = Array.isArray(req.body?.categories)
        ? req.body.categories.filter((c: unknown) => typeof c === 'string' && ALL_FACTORY_CATEGORIES.includes(c as StockCategoryId))
        : undefined;
      const branchId = typeof req.body?.branchId === 'string' ? req.body.branchId.trim() || undefined : undefined;
      const confirmedByAdmin = req.body?.confirmedByAdmin === true;
      const purgeSerialLess = req.body?.purgeSerialLess === true;

      const outcome = await applyReconciliationWithReport({
        confirmedByAdmin,
        categories: rawCats && rawCats.length > 0 ? (rawCats as StockCategoryId[]) : undefined,
        branchId,
        purgeSerialLess,
        allowDestructivePurge: req.body?.allowDestructivePurge === true,
        confirmationText:
          typeof req.body?.confirmationText === 'string'
            ? req.body.confirmationText.trim()
            : undefined,
        reportId: typeof req.body?.reportId === 'string' ? req.body.reportId.trim() : undefined,
        expectedSnapshotVersion:
          typeof req.body?.expectedSnapshotVersion === 'string'
            ? req.body.expectedSnapshotVersion.trim()
            : undefined,
        requireSnapshotMatch: confirmedByAdmin,
        adminUserId: req.admin?.sub || 'admin',
        approvedAt: typeof req.body?.approvedAt === 'string' ? req.body.approvedAt.trim() : undefined,
        reason: typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined,
      });

      if (outcome.requiresAdminConfirmation) {
        return res.json({
          success: true,
          requiresAdminConfirmation: true,
          message:
            'Dry-run report generated. No stock or serial records were changed. Pass confirmedByAdmin: true along with reportId and expectedSnapshotVersion after review to apply reconciliation.',
          report: outcome.report,
          ...getDbResponseMeta(),
        });
      }

      const dbMeta = getDbResponseMeta();
      broadcastRealtime('PERMANENT_SYNC_COMPLETE', {
        reconciled: outcome.reconciled,
        purged: outcome.purged,
        correctionAuditId: outcome.correctionAuditId,
      });
      res.json({
        success: true,
        correctionAuditId: outcome.correctionAuditId,
        reconciled: outcome.reconciled,
        purged: outcome.purged,
        report: outcome.report,
        ...dbMeta,
        persistedToRemote: dbMeta.storage !== 'local_file',
      });
    } catch (err: any) {
      sendReconciliationError(res, err, 'Reconciliation apply failed');
    }
  }
);

app.post(
  '/api/admin/reconciliation/correct',
  requireAdmin,
  async (req: express.Request & { admin?: AdminTokenClaims }, res) => {
    try {
      const outcome = await approveAndApplyReconciliationCorrection({
        reportId: typeof req.body?.reportId === 'string' ? req.body.reportId.trim() : '',
        discrepancyId: typeof req.body?.discrepancyId === 'string' ? req.body.discrepancyId.trim() : '',
        action: typeof req.body?.action === 'string' ? req.body.action.trim() : '',
        expectedRecordVersion:
          typeof req.body?.expectedRecordVersion === 'string'
            ? req.body.expectedRecordVersion.trim()
            : '',
        expectedSnapshotVersion:
          typeof req.body?.expectedSnapshotVersion === 'string'
            ? req.body.expectedSnapshotVersion.trim()
            : undefined,
        confirmedByAdmin: req.body?.confirmedByAdmin === true,
        individualDeleteAuthorized: req.body?.individualDeleteAuthorized === true,
        adminUserId: req.admin?.sub || 'admin',
        approvedAt: typeof req.body?.approvedAt === 'string' ? req.body.approvedAt.trim() : undefined,
        reason: typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined,
      });

      const prefix = getSerialEventPrefix(outcome.category);
      if (outcome.removedSerialNo) {
        broadcastRealtime(`${prefix}SERIAL_DELETED`, { serialNo: outcome.removedSerialNo });
      } else if (outcome.updatedItem) {
        broadcastRealtime(`${prefix}SERIAL_UPDATED`, outcome.updatedItem);
      } else {
        broadcastRealtime('PERMANENT_SYNC_COMPLETE', {
          correctionAuditId: outcome.correctionAudit.correctionId,
        });
      }

      const dbMeta = getDbResponseMeta();
      res.json({
        success: true,
        correctionAudit: outcome.correctionAudit,
        reportId: outcome.reportId,
        discrepancyId: outcome.discrepancyId,
        category: outcome.category,
        serialNo: outcome.serialNo,
        updatedItem: outcome.updatedItem,
        removedSerialNo: outcome.removedSerialNo,
        ...dbMeta,
        persistedToRemote: outcome.persistedToRemote,
      });
    } catch (err: any) {
      sendReconciliationError(res, err, 'Reconciliation correction failed');
    }
  }
);

app.post(
  '/api/admin/reconciliation/resolve-duplicate-movement',
  requireAdmin,
  async (req: express.Request & { admin?: AdminTokenClaims }, res) => {
    try {
      const rawTarget = req.body?.removeTarget;
      const outcome = await resolveDuplicateMovementDiscrepancy({
        reportId: typeof req.body?.reportId === 'string' ? req.body.reportId.trim() : '',
        discrepancyId:
          typeof req.body?.discrepancyId === 'string' ? req.body.discrepancyId.trim() : '',
        expectedSnapshotVersion:
          typeof req.body?.expectedSnapshotVersion === 'string'
            ? req.body.expectedSnapshotVersion.trim()
            : undefined,
        removeTarget: {
          ledgerKey:
            typeof rawTarget?.ledgerKey === 'string' ? rawTarget.ledgerKey.trim() : '',
          txId: typeof rawTarget?.txId === 'string' ? rawTarget.txId.trim() : '',
          occurrenceIndex: Number(rawTarget?.occurrenceIndex),
          serialNo:
            typeof rawTarget?.serialNo === 'string' ? rawTarget.serialNo.trim() : null,
          isSerialHistory: Boolean(rawTarget?.isSerialHistory),
          serialTargetKey:
            typeof rawTarget?.serialTargetKey === 'string'
              ? rawTarget.serialTargetKey.trim()
              : undefined,
        },
        confirmedByAdmin: req.body?.confirmedByAdmin === true,
        adminUserId: req.admin?.sub || 'admin',
        reason: typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined,
      });

      broadcastRealtime('PERMANENT_SYNC_COMPLETE', {
        correctionAuditId: outcome.correctionAudit.correctionId,
      });

      const dbMeta = getDbResponseMeta();
      res.json({
        success: true,
        correctionAudit: outcome.correctionAudit,
        reportId: outcome.reportId,
        discrepancyId: outcome.discrepancyId,
        category: outcome.category,
        removedTxId: outcome.removedTxId,
        mode: outcome.mode,
        ...dbMeta,
        persistedToRemote: outcome.persistedToRemote,
      });
    } catch (err: any) {
      sendReconciliationError(res, err, 'Duplicate movement removal failed');
    }
  }
);

app.post(
  '/api/admin/reconciliation/resolve-missing-serial',
  requireAdmin,
  async (req: express.Request & { admin?: AdminTokenClaims }, res) => {
    try {
      const outcome = await resolveMissingSerialDiscrepancy({
        reportId: typeof req.body?.reportId === 'string' ? req.body.reportId.trim() : '',
        discrepancyId:
          typeof req.body?.discrepancyId === 'string' ? req.body.discrepancyId.trim() : '',
        expectedSnapshotVersion:
          typeof req.body?.expectedSnapshotVersion === 'string'
            ? req.body.expectedSnapshotVersion.trim()
            : undefined,
        resolutionMode:
          req.body?.resolutionMode === 'register_serial' ? 'register_serial' : 'remove_reference',
        manualSerialNo:
          typeof req.body?.manualSerialNo === 'string' ? req.body.manualSerialNo.trim() : undefined,
        confirmedByAdmin: req.body?.confirmedByAdmin === true,
        adminUserId: req.admin?.sub || 'admin',
        reason: typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined,
      });

      broadcastRealtime('PERMANENT_SYNC_COMPLETE', {
        correctionAuditId: outcome.correctionAudit.correctionId,
      });

      const dbMeta = getDbResponseMeta();
      res.json({
        success: true,
        correctionAudit: outcome.correctionAudit,
        reportId: outcome.reportId,
        discrepancyId: outcome.discrepancyId,
        category: outcome.category,
        resolutionMode: outcome.resolutionMode,
        serialNo: outcome.serialNo,
        ...dbMeta,
        persistedToRemote: outcome.persistedToRemote,
      });
    } catch (err: any) {
      sendReconciliationError(res, err, 'Missing serial resolution failed');
    }
  }
);

app.post(
  '/api/admin/reconciliation/resolve-location-mismatch',
  requireAdmin,
  async (req: express.Request & { admin?: AdminTokenClaims }, res) => {
    try {
      const outcome = await resolveLocationMismatchDiscrepancy({
        reportId: typeof req.body?.reportId === 'string' ? req.body.reportId.trim() : '',
        discrepancyId:
          typeof req.body?.discrepancyId === 'string' ? req.body.discrepancyId.trim() : '',
        expectedSnapshotVersion:
          typeof req.body?.expectedSnapshotVersion === 'string'
            ? req.body.expectedSnapshotVersion.trim()
            : undefined,
        resolutionMode:
          req.body?.resolutionMode === 'remove_transfer_reference'
            ? 'remove_transfer_reference'
            : 'move_serial_to_expected',
        confirmedByAdmin: req.body?.confirmedByAdmin === true,
        adminUserId: req.admin?.sub || 'admin',
        reason: typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined,
      });

      broadcastRealtime('PERMANENT_SYNC_COMPLETE', {
        correctionAuditId: outcome.correctionAudit.correctionId,
      });

      const dbMeta = getDbResponseMeta();
      res.json({
        success: true,
        correctionAudit: outcome.correctionAudit,
        reportId: outcome.reportId,
        discrepancyId: outcome.discrepancyId,
        category: outcome.category,
        resolutionMode: outcome.resolutionMode,
        serialNo: outcome.serialNo,
        ...dbMeta,
        persistedToRemote: outcome.persistedToRemote,
      });
    } catch (err: any) {
      sendReconciliationError(res, err, 'Location mismatch resolution failed');
    }
  }
);

app.post(
  '/api/admin/reconciliation/resolve-all',
  requireAdmin,
  async (req: express.Request & { admin?: AdminTokenClaims }, res) => {
    try {
      const {
        confirmedByAdmin,
        categories,
        branchId,
        reportId,
        expectedSnapshotVersion,
        approvedAt,
        reason,
      } = req.body || {};
      const catList: StockCategoryId[] | undefined = Array.isArray(categories)
        ? categories.filter((c): c is StockCategoryId => ALL_FACTORY_CATEGORIES.includes(c))
        : undefined;

      const outcome = await resolveAllDiscrepanciesAndUndo({
        confirmedByAdmin: confirmedByAdmin === true,
        categories: catList && catList.length > 0 ? catList : undefined,
        branchId: typeof branchId === 'string' && branchId.trim() ? branchId.trim() : undefined,
        reportId: typeof reportId === 'string' ? reportId.trim() : undefined,
        expectedSnapshotVersion:
          typeof expectedSnapshotVersion === 'string' ? expectedSnapshotVersion.trim() : undefined,
        adminUserId: req.admin?.sub || 'admin',
        approvedAt: typeof approvedAt === 'string' ? approvedAt : undefined,
        reason: typeof reason === 'string' ? reason.trim() : undefined,
      });

      if (!outcome.dryRun) {
        broadcastRealtime('PERMANENT_SYNC_COMPLETE', {
          action: 'resolve_all_discrepancies_and_undo',
          correctionAuditId: outcome.correctionAuditId,
          totalActionsApplied: outcome.summary.totalActionsApplied,
        });
      }

      const dbMeta = getDbResponseMeta();
      res.json({
        success: true,
        dryRun: outcome.dryRun,
        requiresAdminConfirmation: outcome.requiresAdminConfirmation,
        correctionAuditId: outcome.correctionAuditId,
        summary: outcome.summary,
        previewDetails: outcome.previewDetails,
        report: outcome.report,
        ...dbMeta,
        persistedToRemote: outcome.persistedToRemote,
      });
    } catch (err: any) {
      sendReconciliationError(res, err, 'Full discrepancy cleanup and undo failed');
    }
  }
);

app.post(
  '/api/admin/reconciliation/delete-orphan-serial',
  requireAdmin,
  async (req: express.Request & { admin?: AdminTokenClaims }, res) => {
    try {
      const outcome = await deleteOrphanOrExcessSerialIndividual({
        reportId: typeof req.body?.reportId === 'string' ? req.body.reportId.trim() : '',
        discrepancyId:
          typeof req.body?.discrepancyId === 'string' ? req.body.discrepancyId.trim() : '',
        targetKey: typeof req.body?.targetKey === 'string' ? req.body.targetKey.trim() : '',
        serialNo: typeof req.body?.serialNo === 'string' ? req.body.serialNo.trim() : '',
        expectedRecordVersion:
          typeof req.body?.expectedRecordVersion === 'string'
            ? req.body.expectedRecordVersion.trim()
            : '',
        expectedSnapshotVersion:
          typeof req.body?.expectedSnapshotVersion === 'string'
            ? req.body.expectedSnapshotVersion.trim()
            : undefined,
        expectedBranchId:
          typeof req.body?.expectedBranchId === 'string' ? req.body.expectedBranchId.trim() : undefined,
        confirmedByAdmin: req.body?.confirmedByAdmin === true,
        individualDeleteAuthorized: req.body?.individualDeleteAuthorized === true,
        adminUserId: req.admin?.sub || 'admin',
        reason: typeof req.body?.reason === 'string' ? req.body.reason.trim() : '',
      });

      const prefix =
        outcome.category === 'battery' ? '' : `${outcome.category.toUpperCase()}_`;
      broadcastRealtime(`${prefix}SERIAL_DELETED`, { serialNo: outcome.removedSerialNo });
      broadcastRealtime('PERMANENT_SYNC_COMPLETE', {
        correctionAuditId: outcome.correctionAudit.correctionId,
        deletedSerialNo: outcome.removedSerialNo,
      });

      const dbMeta = getDbResponseMeta();
      res.json({
        success: true,
        correctionAudit: outcome.correctionAudit,
        reportId: outcome.reportId,
        discrepancyId: outcome.discrepancyId,
        category: outcome.category,
        removedSerialNo: outcome.removedSerialNo,
        targetKey: outcome.targetKey,
        branchId: outcome.branchId,
        ...dbMeta,
        persistedToRemote: outcome.persistedToRemote,
      });
    } catch (err: any) {
      sendReconciliationError(res, err, 'Permanent orphan/excess serial deletion failed');
    }
  }
);

app.get('/api/admin/reconciliation/audits', requireAdmin, async (req, res) => {
  try {
    const rawLimit = Number(req.query.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, Math.floor(rawLimit)) : 100;
    const audits = await getReconciliationCorrectionAudits(limit);
    res.json({ success: true, audits, ...getDbResponseMeta() });
  } catch (err: any) {
    sendReconciliationError(res, err, 'Failed to load reconciliation correction audits');
  }
});

// =========================================================================
// Branch & Master Access Authentication + Password Manager Routes
// =========================================================================

app.post('/api/auth/branch-login', loginRateLimiter, async (req, res) => {
  try {
    const { loginId, password } = req.body || {};
    if (typeof loginId !== 'string' || !loginId.trim() || typeof password !== 'string' || !password) {
      return res.status(400).json({
        success: false,
        error: 'Login ID and password are required.',
      });
    }

    const result = await verifyBranchLoginPassword(loginId, password);
    if (!result.valid || !result.account) {
      await logAudit('BRANCH_LOGIN_FAILED', {
        loginId: loginId.trim().toLowerCase(),
        timestamp: new Date().toISOString(),
      });
      return res.status(401).json({
        success: false,
        error: 'Invalid Login ID or password.',
      });
    }

    const { token, exp } = await createBranchToken({
      loginId: result.account.loginId,
      role: result.account.role,
      branchId: result.account.branchId,
      allowedBranchIds: result.account.allowedBranchIds,
      allowedCategories: result.account.allowedCategories,
      label: result.account.label,
      credVersion: result.version || 1,
    });

    await logAudit('BRANCH_LOGIN_SUCCESS', {
      loginId: result.account.loginId,
      role: result.account.role,
      branchId: result.account.branchId,
      allowedCategories: result.account.allowedCategories,
      timestamp: new Date().toISOString(),
    });

    res.json({
      success: true,
      token,
      session: {
        loginId: result.account.loginId,
        role: result.account.role,
        branchId: result.account.branchId,
        allowedBranchIds: result.account.allowedBranchIds,
        allowedCategories: result.account.allowedCategories,
        label: result.account.label,
        expiresAt: new Date(exp).toISOString(),
      },
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, error: err.message });
  }
});

app.get('/api/auth/branch-session', async (req, res) => {
  try {
    const token = extractBearerToken(req);
    const claims = await verifyBranchTokenAsync(token);
    if (!claims) {
      return res.json({ success: true, authenticated: false, session: null });
    }
    res.json({
      success: true,
      authenticated: true,
      session: {
        loginId: claims.loginId,
        role: claims.role,
        branchId: claims.branchId,
        allowedBranchIds: claims.allowedBranchIds,
        allowedCategories: claims.allowedCategories || [...ALL_STOCK_CATEGORIES],
        label: claims.label,
        expiresAt: new Date(claims.exp).toISOString(),
      },
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/auth/branch-logout', async (req, res) => {
  const token = extractBearerToken(req);
  const claims = await verifyBranchTokenAsync(token);
  if (claims?.jti) {
    revokedBranchJtis.add(claims.jti);
    if (revokedBranchJtis.size > 2000) {
      const oldest = revokedBranchJtis.values().next().value;
      if (oldest) revokedBranchJtis.delete(oldest);
    }
  }
  res.json({ success: true });
});

app.get('/api/admin/branch-credentials', requireAdmin, async (req, res) => {
  try {
    const data = await getBranchCredentialsSummary();
    res.json({ success: true, ...data });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, error: err.message });
  }
});

app.post('/api/admin/branch-credentials/update', requireAdmin, async (req, res) => {
  try {
    const { loginId, newPassword } = req.body || {};
    const result = await updateBranchLoginPassword(loginId, newPassword);
    broadcastRealtime('BRANCH_CREDENTIALS_UPDATED', {
      loginId: result.summary.loginId,
      version: result.summary.version,
      reason: 'password',
    });
    res.json({
      success: true,
      credential: result.summary,
      githubSync: result.githubSync,
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 400).json({ success: false, error: err.message });
  }
});

app.post('/api/admin/branch-credentials/bulk-update', requireAdmin, async (req, res) => {
  try {
    const { updates } = req.body || {};
    const result = await bulkUpdateBranchLoginPasswords(updates);
    result.updatedIds.forEach((id) => {
      const summary = result.credentials.find((c) => c.loginId === id);
      broadcastRealtime('BRANCH_CREDENTIALS_UPDATED', {
        loginId: id,
        version: summary?.version || 1,
        reason: 'password',
      });
    });
    res.json({
      success: true,
      ...result,
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 400).json({ success: false, error: err.message });
  }
});

app.post('/api/admin/branch-credentials/create', requireAdmin, async (req, res) => {
  try {
    const { loginId, branchId, allowedBranchIds, label, password, allowedCategories } = req.body || {};
    const result = await createBranchLoginUser({
      loginId,
      branchId,
      allowedBranchIds,
      label,
      password,
      allowedCategories,
    });
    broadcastRealtime('BRANCH_CREDENTIALS_UPDATED', {
      loginId: result.summary.loginId,
      version: result.summary.version,
      reason: 'created',
    });
    res.json({
      success: true,
      credential: result.summary,
      githubSync: result.githubSync,
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 400).json({ success: false, error: err.message });
  }
});

app.post('/api/admin/branch-credentials/permissions', requireAdmin, async (req, res) => {
  try {
    const { loginId, allowedBranchIds, allowedCategories, label } = req.body || {};
    const result = await updateBranchUserPermissions({
      loginId,
      allowedBranchIds,
      allowedCategories,
      label,
    });
    broadcastRealtime('BRANCH_CREDENTIALS_UPDATED', {
      loginId: result.summary.loginId,
      version: result.summary.version,
      reason: 'permissions',
    });
    res.json({
      success: true,
      credential: result.summary,
      githubSync: result.githubSync,
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 400).json({ success: false, error: err.message });
  }
});

app.delete('/api/admin/branch-credentials/:loginId', requireAdmin, async (req, res) => {
  try {
    const result = await deleteBranchLoginUser(req.params.loginId);
    broadcastRealtime('BRANCH_CREDENTIALS_UPDATED', {
      loginId: req.params.loginId.trim().toLowerCase(),
      version: 999999,
      reason: 'deleted',
    });
    res.json({
      success: true,
      ...result,
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 400).json({ success: false, error: err.message });
  }
});

// Helper: optional pagination + filtering for map responses while keeping unpaginated backward compatibility
function applyMapFiltersAndPagination<T extends Record<string, any>>(
  map: Record<string, T>,
  query: express.Request['query'],
  options?: {
    dateKey?: boolean;
    searchFields?: (item: T, key: string) => string;
  }
): {
  data: Record<string, T>;
  totalCount: number;
  pagination?: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    hasMore: boolean;
  };
} {
  const sinceRaw = typeof query.since === 'string' ? query.since.trim() : '';
  const sinceMs = sinceRaw ? Date.parse(sinceRaw) : NaN;
  const branchFilter = typeof query.branchId === 'string' ? query.branchId.trim() : '';
  const statusFilter = typeof query.status === 'string' ? query.status.trim().toLowerCase() : '';
  const searchFilter = typeof query.search === 'string' ? query.search.trim().toLowerCase() : '';

  const filteredEntries = Object.entries(map).filter(([k, item]) => {
    if (!item) return false;
    if (branchFilter) {
      const bId = item.branchId || (options?.dateKey ? parseBatteryRecordKey(k).branchId : '');
      if (bId !== branchFilter) return false;
    }
    if (statusFilter && String(item.status || '').toLowerCase() !== statusFilter) {
      return false;
    }
    if (Number.isFinite(sinceMs)) {
      const itemTs = Date.parse(item.lastModified || item.updatedAt || '');
      if (Number.isFinite(itemTs) && itemTs < sinceMs - 2000) return false;
    }
    if (searchFilter && options?.searchFields) {
      if (!options.searchFields(item, k).toLowerCase().includes(searchFilter)) return false;
    }
    return true;
  });

  const totalCount = filteredEntries.length;
  const pageRaw = Number(query.page);
  const limitRaw = Number(query.limit);
  const wantsPagination =
    Number.isFinite(limitRaw) && limitRaw > 0 && Number.isFinite(pageRaw) && pageRaw >= 1;

  if (!wantsPagination) {
    const out: Record<string, T> = {};
    filteredEntries.forEach(([k, v]) => {
      out[k] = v;
    });
    return { data: out, totalCount };
  }

  const limit = Math.min(200, Math.max(10, Math.floor(limitRaw)));
  const totalPages = Math.max(1, Math.ceil(totalCount / limit));
  const page = Math.min(totalPages, Math.floor(pageRaw));
  const start = (page - 1) * limit;
  const out: Record<string, T> = {};
  filteredEntries.slice(start, start + limit).forEach(([k, v]) => {
    out[k] = v;
  });
  return {
    data: out,
    totalCount,
    pagination: {
      page,
      limit,
      total: totalCount,
      totalPages,
      hasMore: page < totalPages,
    },
  };
}

// Unified Incremental Delta Sync Endpoint (Single indexed round-trip for 60s fallback & reconnects)
app.get('/api/sync/delta', requireBranchAccess, async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const since = typeof req.query.since === 'string' ? req.query.since.trim() : '';
    if (!since || !Number.isFinite(Date.parse(since))) {
      return res.status(400).json({
        success: false,
        error: 'Valid ISO timestamp query parameter "since" is required.',
      });
    }
    let cursor: any = null;
    if (typeof req.query.cursor === 'string' && req.query.cursor.trim()) {
      try {
        const parsed = JSON.parse(req.query.cursor);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return res.status(400).json({ success: false, error: 'Invalid cursor JSON parameter.' });
        }
        cursor = {
          recTs: typeof parsed.recTs === 'string' ? parsed.recTs : undefined,
          recKey: typeof parsed.recKey === 'string' ? parsed.recKey : undefined,
          serTs: typeof parsed.serTs === 'string' ? parsed.serTs : undefined,
          serKey: typeof parsed.serKey === 'string' ? parsed.serKey : undefined,
          tombTs: typeof parsed.tombTs === 'string' ? parsed.tombTs : undefined,
          tombId: typeof parsed.tombId === 'number' && Number.isFinite(parsed.tombId) ? parsed.tombId : undefined,
          tombKey: typeof parsed.tombKey === 'string' ? parsed.tombKey : undefined,
          metaTs: typeof parsed.metaTs === 'string' ? parsed.metaTs : undefined,
          metaKey: typeof parsed.metaKey === 'string' ? parsed.metaKey : undefined,
          metaDone: typeof parsed.metaDone === 'boolean' ? parsed.metaDone : undefined,
        };
      } catch {
        return res.status(400).json({ success: false, error: 'Invalid cursor JSON parameter.' });
      }
    }
    const access = req.branchAccess!;
    const delta = await getIncrementalSyncDelta({
      since,
      cursor,
      recordBatchLimit: req.query.recordLimit ? Number(req.query.recordLimit) : undefined,
      serialBatchLimit: req.query.serialLimit ? Number(req.query.serialLimit) : undefined,
      tombstoneBatchLimit: req.query.tombLimit ? Number(req.query.tombLimit) : undefined,
      metaBatchLimit: req.query.metaLimit ? Number(req.query.metaLimit) : undefined,
      allowedBranchIds: access.allowedBranchIds,
      allowedCategories: access.allowedCategories || [...ALL_STOCK_CATEGORIES],
      isMaster: access.role === 'master',
    });
    recordIncrementalDeltaRequest(delta.hasChanges);

    if (!delta.hasChanges && !delta.hasMore) {
      return res.json({
        success: true,
        hasChanges: false,
        hasMore: false,
        nextCursor: null,
        serverTime: delta.serverTime,
        checkpointAt: delta.checkpointAt,
        resetEpoch: delta.resetEpoch,
        resetDateIST: delta.resetDateIST,
        ...getDbResponseMeta(),
      });
    }

    res.json({
      success: true,
      ...delta,
      ...getDbResponseMeta(),
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({
      success: false,
      ...getDbResponseMeta(),
      error: err.message,
    });
  }
});

// Admin Bandwidth Diagnostics & Monthly Backup Schedule Endpoints (Admin Only)
app.get('/api/admin/diagnostics', requireAdmin, async (_req, res) => {
  try {
    const [backupSchedule] = await Promise.all([getBackupScheduleStatus()]);
    res.json({
      success: true,
      diagnostics: getBandwidthDiagnostics(),
      backupSchedule,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/admin/diagnostics/reset', requireAdmin, (_req, res) => {
  resetBandwidthDiagnostics();
  res.json({ success: true, diagnostics: getBandwidthDiagnostics() });
});

app.get('/api/admin/backup-schedule', requireAdmin, async (_req, res) => {
  try {
    const schedule = await getBackupScheduleStatus();
    res.json({ success: true, ...schedule });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/admin/diagnostics/negative-stock', requireAdmin, async (_req, res) => {
  try {
    const report = await scanNegativeStockDiagnosticsServer();
    res.json({ success: true, ...report, ...getDbResponseMeta() });
  } catch (err: any) {
    res.status(500).json({ success: false, ...getDbResponseMeta(), error: err?.message || 'Diagnostic scan failed' });
  }
});

app.post('/api/admin/diagnostics/negative-stock/correct', requireAdmin, async (req: express.Request & { admin?: { sub?: string } }, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const validModes = new Set([
      'reverse_transaction',
      'recalculate_cascade',
      'adjust_historical_baseline',
    ]);
    const mode = typeof body.mode === 'string' ? body.mode.trim() : '';
    if (!validModes.has(mode)) {
      return res.status(400).json({
        success: false,
        ...getDbResponseMeta(),
        error:
          'mode must be one of: reverse_transaction, recalculate_cascade, adjust_historical_baseline.',
      });
    }
    const category = typeof body.category === 'string' ? body.category.trim() : 'battery';
    if (!ALL_STOCK_CATEGORIES.includes(category as StockCategoryId)) {
      return res.status(400).json({
        success: false,
        ...getDbResponseMeta(),
        error: `Invalid category "${category}".`,
      });
    }
    const branchId = typeof body.branchId === 'string' ? body.branchId.trim() : '';
    const date = typeof body.date === 'string' ? body.date.trim() : '';
    const columnId = typeof body.columnId === 'string' ? body.columnId.trim() : undefined;
    const txId = typeof body.txId === 'string' ? body.txId.trim() : undefined;
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    const dryRun = body.dryRun !== undefined ? Boolean(body.dryRun) : true;
    const confirmedByAdmin = Boolean(body.confirmedByAdmin);
    const clearManualOpeningOverrides = Boolean(body.clearManualOpeningOverrides);
    const newOpening =
      body.newOpening !== undefined && body.newOpening !== null && body.newOpening !== ''
        ? Number(body.newOpening)
        : undefined;

    const writeOpts = extractWriteRequestOptions(req);
    const result = await correctNegativeStockHistoryServer({
      mode: mode as 'reverse_transaction' | 'recalculate_cascade' | 'adjust_historical_baseline',
      category: category as StockCategoryId,
      branchId,
      date,
      columnId,
      txId,
      newOpening,
      clearManualOpeningOverrides,
      reason,
      dryRun,
      confirmedByAdmin,
      actor: req.admin?.sub || 'admin',
      clientRequestId: writeOpts.clientRequestId,
    });

    if (!result.dryRun && !result.applied) {
      return res.status(503).json({
        success: false,
        ...result,
        ...getDbResponseMeta(),
        error:
          result.remoteError ||
          'Correction could not be persisted to the remote database. No audit record was marked applied.',
      });
    }

    return res.json({
      success: true,
      ...result,
      ...getDbResponseMeta(),
    });
  } catch (err: any) {
    if (err instanceof StockInvariantError) {
      return sendRouteError(res, err, 400);
    }
    return sendRouteError(res, err, 500);
  }
});

function extractWriteRequestOptions(req: express.Request): {
  clientRequestId?: string;
  expectedLastModified?: string;
} {
  const headerReqId =
    typeof req.headers['x-idempotency-key'] === 'string'
      ? req.headers['x-idempotency-key'].trim()
      : '';
  const bodyReqId =
    typeof req.body?.clientRequestId === 'string' ? req.body.clientRequestId.trim() : '';
  const headerExpectedLm =
    typeof req.headers['x-expected-last-modified'] === 'string'
      ? req.headers['x-expected-last-modified'].trim()
      : '';
  const bodyExpectedLm =
    typeof req.body?.expectedLastModified === 'string'
      ? req.body.expectedLastModified.trim()
      : '';
  return {
    ...(headerReqId || bodyReqId ? { clientRequestId: headerReqId || bodyReqId } : {}),
    ...(headerExpectedLm || bodyExpectedLm
      ? { expectedLastModified: headerExpectedLm || bodyExpectedLm }
      : {}),
  };
}

function sendRouteError(res: express.Response, err: any, defaultStatus = 500) {
  const status =
    err?.statusCode === 409
      ? 409
      : err?.statusCode === 503
      ? 503
      : err?.statusCode === 400
      ? 400
      : err?.statusCode === 403
      ? 403
      : err?.statusCode === 404
      ? 404
      : defaultStatus;
  return res.status(status).json({
    success: false,
    ...getDbResponseMeta(),
    error: err?.message || 'Operation failed',
    ...(err?.code ? { code: err.code } : {}),
    ...(err?.details ? { details: err.details } : {}),
  });
}

// Stock Records CRUD (Branch-Scoped & Category-Scoped, supports ?since=&page=&limit=&branchId=&search=)
app.get('/api/records', requireBranchAccess, requireBranchCategory('battery'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const access = req.branchAccess!;
    const pageNum = req.query.page ? Number(req.query.page) : 0;
    if (Number.isFinite(pageNum) && pageNum > 0) {
      // True database-level pagination: never loads the entire stock_records table
      const paged = await getRecordsPage({
        allowedBranchIds: access.allowedBranchIds,
        isMaster: access.role === 'master',
        branchId: typeof req.query.branchId === 'string' ? req.query.branchId.trim() : undefined,
        since: typeof req.query.since === 'string' ? req.query.since.trim() : undefined,
        search: typeof req.query.search === 'string' ? req.query.search.trim() : undefined,
        page: pageNum,
        limit: req.query.limit ? Number(req.query.limit) : 25,
      });
      return res.json({
        success: true,
        data: paged.data,
        totalCount: paged.totalCount,
        totalAuthorizedCount: paged.totalAuthorizedCount,
        pagination: paged.pagination,
        ...getDbResponseMeta(),
        resetEpoch: getResetEpoch(),
        resetDateIST: getResetDateIST(),
      });
    }

    if (!req.query.since) {
      recordFullSyncRequest();
    }
    const records = await getAllRecords();
    const scoped: Record<string, any> = {};
    Object.entries(records).forEach(([key, rec]) => {
      const bId = rec?.branchId || parseBatteryRecordKey(key).branchId || DEFAULT_BRANCH_ID;
      if (isBranchAllowed(req.branchAccess, bId)) {
        scoped[key] = rec;
      }
    });
    const result = applyMapFiltersAndPagination(scoped, req.query, {
      dateKey: true,
      searchFields: (r, k) => `${k} ${r.date || ''} ${r.notes || ''} ${r.totalInCause || ''} ${r.totalOutCause || ''}`,
    });
    res.json({
      success: true,
      data: result.data,
      totalCount: result.totalCount,
      ...(result.pagination ? { pagination: result.pagination } : {}),
      ...getDbResponseMeta(),
      resetEpoch: getResetEpoch(),
      resetDateIST: getResetDateIST(),
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.get('/api/records/:date', requireBranchAccess, requireBranchCategory('battery'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const requestedBranch = parseBatteryRecordKey(req.params.date).branchId;
    if (!isBranchAllowed(req.branchAccess, requestedBranch)) {
      return res.status(403).json({ success: false, error: 'Access denied for this branch' });
    }
    const record = await getRecord(req.params.date);
    if (!record) {
      return res.status(404).json({ success: false, error: 'Record not found' });
    }
    res.json({ success: true, data: record, ...getDbResponseMeta() });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.post('/api/records', requireBranchAccess, requireBranchCategory('battery'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const record = req.body;
    if (!record || !record.date) {
      return res.status(400).json({ success: false, error: 'Date is required' });
    }
    const targetBranch = record.branchId || DEFAULT_BRANCH_ID;
    if (!isBranchAllowed(req.branchAccess, targetBranch)) {
      return res.status(403).json({ success: false, error: 'Access denied for this branch' });
    }
    const writeOpts = extractWriteRequestOptions(req);
    const result = await saveRecordWithStatus(record, req.branchAccess?.loginId, writeOpts);
    const dbMeta = getDbResponseMeta();
    const remoteRequired = isStrictRemoteRequired();
    if (remoteRequired && !result.persistedToRemote) {
      return res.status(503).json({
        success: false,
        data: result.record,
        ...dbMeta,
        persistedToRemote: false,
        error: result.remoteError || 'Transaction aborted — remote database write failed (not queued).',
      });
    }
    const updatedList =
      Array.isArray((result as any).updatedRecords) && (result as any).updatedRecords.length > 0
        ? (result as any).updatedRecords
        : [result.record];
    updatedList.forEach((rec: any) => {
      broadcastRealtime('RECORD_UPDATED', rec, [rec?.branchId || targetBranch]);
    });
    (result.reconciledDeletedSerials || []).forEach((sn) => {
      broadcastRealtime('SERIAL_DELETED', { serialNo: sn }, [targetBranch]);
    });
    res.json({
      success: true,
      data: result.record,
      updatedRecords: updatedList,
      reconciledDeletedSerials: result.reconciledDeletedSerials,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
      remoteError: result.remoteError,
    });
  } catch (err: any) {
    return sendRouteError(res, err, 500);
  }
});

// Atomic single-request stock transaction endpoint (ledger + cascaded days + serials in one lock & commit)
app.post(
  '/api/atomic/stock-transaction',
  requireBranchAccess,
  async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
    try {
      const body = req.body || {};
      const category = body.category as StockCategoryId;
      if (!ALL_FACTORY_CATEGORIES.includes(category)) {
        return res.status(400).json({ success: false, error: 'Valid stock category is required.' });
      }
      if (!isCategoryAllowed(req.branchAccess, category)) {
        return res.status(403).json({
          success: false,
          error: `Access denied: your account cannot modify ${category} stock.`,
        });
      }
      const record = body.record;
      if (!record || !record.date) {
        return res.status(400).json({ success: false, error: 'Record with valid date is required.' });
      }
      const targetBranch =
        category === 'chassis' || category === 'motor' || category === 'controller'
          ? FACTORY_BRANCH_ID
          : record.branchId || DEFAULT_BRANCH_ID;
      if (!isBranchAllowed(req.branchAccess, targetBranch)) {
        return res.status(403).json({ success: false, error: 'Access denied for this branch.' });
      }

      const writeOpts = extractWriteRequestOptions(req);
      const pendingTransfer =
        body.pendingTransfer && typeof body.pendingTransfer === 'object' ? body.pendingTransfer : undefined;
      if (pendingTransfer) {
        const ptFrom = String(pendingTransfer.fromBranchId || targetBranch).trim();
        if (!isBranchAllowed(req.branchAccess, ptFrom)) {
          return res.status(403).json({
            success: false,
            error: 'Access denied: cannot create transfer from another branch',
          });
        }
      }
      const result = await commitAtomicStockTransactionServer(
        {
          category,
          record,
          dispatchedSerials: Array.isArray(body.dispatchedSerials) ? body.dispatchedSerials : [],
          activeSerials: Array.isArray(body.activeSerials) ? body.activeSerials : [],
          expectedLastModified:
            typeof body.expectedLastModified === 'string'
              ? body.expectedLastModified
              : writeOpts.expectedLastModified,
          expectedCascadedLastModified:
            body.expectedCascadedLastModified && typeof body.expectedCascadedLastModified === 'object'
              ? body.expectedCascadedLastModified
              : undefined,
          clientRequestId:
            typeof body.clientRequestId === 'string'
              ? body.clientRequestId
              : writeOpts.clientRequestId,
          requireSerialsForMovement: body.requireSerialsForMovement !== false,
          ...(pendingTransfer ? { pendingTransfer } : {}),
        },
        req.branchAccess?.loginId
      );

      const dbMeta = getDbResponseMeta();
      const remoteRequired = isStrictRemoteRequired();
      if (remoteRequired && !result.persistedToRemote) {
        return res.status(503).json({
          success: false,
          ...dbMeta,
          persistedToRemote: false,
          error:
            result.remoteError ||
            'Transaction aborted — remote database write failed (not queued).',
        });
      }

      const recEventPrefix =
        category === 'battery' ? 'RECORD' : `${category.toUpperCase()}_RECORD`;
      const serEventPrefix =
        category === 'battery' ? 'SERIAL' : `${category.toUpperCase()}_SERIAL`;
      result.updatedRecords.forEach((rec: any) => {
        broadcastRealtime(`${recEventPrefix}_UPDATED`, rec, [rec?.branchId || targetBranch]);
      });
      if (result.savedSerials.length > 0) {
        broadcastRealtime(`${serEventPrefix}_BULK_UPDATED`, result.savedSerials, [targetBranch]);
      }
      const filteredTransfers = Array.isArray(result.transfers)
        ? result.transfers.filter(
            (t) =>
              (isBranchAllowed(req.branchAccess, t.fromBranchId) ||
                isBranchAllowed(req.branchAccess, t.toBranchId)) &&
              isCategoryAllowed(req.branchAccess, t.category || 'battery')
          )
        : undefined;
      if (result.createdTransfer && Array.isArray(result.transfers)) {
        broadcastRealtime(
          'TRANSFERS_UPDATED',
          result.transfers,
          [result.createdTransfer.fromBranchId, result.createdTransfer.toBranchId]
        );
      }

      return res.json({
        success: true,
        data: result.record,
        updatedRecords: result.updatedRecords,
        savedSerials: result.savedSerials,
        ...(result.createdTransfer ? { createdTransfer: result.createdTransfer } : {}),
        ...(filteredTransfers ? { transfers: filteredTransfers } : {}),
        ...dbMeta,
        persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
        remoteError: result.remoteError,
      });
    } catch (err: any) {
      return sendRouteError(res, err, 500);
    }
  }
);

app.delete('/api/records/:date', requireBranchAccess, requireBranchCategory('battery'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const targetBranch = parseBatteryRecordKey(req.params.date).branchId;
    if (!isBranchAllowed(req.branchAccess, targetBranch)) {
      return res.status(403).json({ success: false, error: 'Access denied for this branch' });
    }
    const delRes = await deleteRecord(req.params.date);
    const dbMeta = getDbResponseMeta();
    if (isStrictRemoteRequired() && (!delRes.success || !delRes.persistedToRemote)) {
      return res.status(503).json({
        success: false,
        ...dbMeta,
        persistedToRemote: false,
        error: delRes.remoteError || 'Remote database delete failed',
      });
    }
    if (delRes.success) {
      broadcastRealtime('RECORD_DELETED', { date: req.params.date }, [targetBranch]);
      (delRes.reconciledDeletedSerials || []).forEach((sn) => {
        broadcastRealtime('SERIAL_DELETED', { serialNo: sn }, [targetBranch]);
      });
    }
    res.json({
      success: delRes.success,
      reconciledDeletedSerials: delRes.reconciledDeletedSerials,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : delRes.persistedToRemote,
      remoteError: delRes.remoteError,
    });
  } catch (err: any) {
    return sendRouteError(res, err, 500);
  }
});

// Battery Columns (cached with branch-safe ETag / 304)
app.get('/api/columns', requireBranchAccess, async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const access = req.branchAccess!;
    const cacheKey = buildScopedCacheKey('columns', access.allowedBranchIds, access.allowedCategories);
    let cached = getCached<any[]>(cacheKey);
    if (!cached) {
      const columns = await getColumns();
      const etag = setCached(cacheKey, columns, 30000, ['columns', 'battery']);
      cached = { value: columns, etag };
    }
    res.setHeader('ETag', cached.etag);
    if (req.headers['if-none-match'] === cached.etag) {
      return res.status(304).end();
    }
    res.json({ success: true, data: cached.value, ...getDbResponseMeta() });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.post('/api/columns', requireBranchAccess, requireBranchCategory('battery'), async (req, res) => {
  try {
    const columns = req.body;
    if (!Array.isArray(columns)) {
      return res.status(400).json({ success: false, error: 'Columns must be an array' });
    }
    const result = await saveColumnsWithStatus(columns);
    const dbMeta = getDbResponseMeta();
    const remoteRequired = isStrictRemoteRequired();
    if (remoteRequired && !result.persistedToRemote) {
      return res.status(503).json({
        success: false,
        data: result.columns,
        ...dbMeta,
        persistedToRemote: false,
        error: result.remoteError || 'Transaction aborted — remote database write failed (not queued).',
      });
    }
    invalidateCacheTags(['columns', 'battery']);
    broadcastRealtime('COLUMNS_UPDATED', result.columns);
    res.json({
      success: true,
      data: result.columns,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
      remoteError: result.remoteError,
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

// Team Members (cached with branch-safe ETag / 304)
app.get('/api/team', requireBranchAccess, async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const access = req.branchAccess!;
    const cacheKey = buildScopedCacheKey('team', access.allowedBranchIds, access.allowedCategories);
    let cached = getCached<any[]>(cacheKey);
    if (!cached) {
      const team = await getTeamMembers();
      const etag = setCached(cacheKey, team, 30000, ['team']);
      cached = { value: team, etag };
    }
    res.setHeader('ETag', cached.etag);
    if (req.headers['if-none-match'] === cached.etag) {
      return res.status(304).end();
    }
    res.json({ success: true, data: cached.value, ...getDbResponseMeta() });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.post('/api/team', requireAdmin, async (req, res) => {
  try {
    const team = req.body;
    if (!Array.isArray(team)) {
      return res.status(400).json({ success: false, error: 'Team members must be an array' });
    }
    for (const m of team) {
      if (!m || typeof m.id !== 'string' || typeof m.name !== 'string' || typeof m.role !== 'string') {
        return res.status(400).json({ success: false, error: 'Invalid team member payload: id, name, and role are required.' });
      }
    }
    const result = await saveTeamMembersWithStatus(team);
    const dbMeta = getDbResponseMeta();
    const remoteRequired = isStrictRemoteRequired();
    if (remoteRequired && !result.persistedToRemote) {
      return res.status(503).json({
        success: false,
        data: result.team,
        ...dbMeta,
        persistedToRemote: false,
        error: result.remoteError || 'Transaction aborted — remote database write failed (not queued).',
      });
    }
    invalidateCacheTags(['team']);
    broadcastRealtime('TEAM_UPDATED', result.team);
    res.json({
      success: true,
      data: result.team,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
      remoteError: result.remoteError,
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

// Cross-branch read-only serial trace (shows present branch location for any serial in an allowed category)
app.get('/api/serials/trace', requireBranchAccess, async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const category = normalizeCategoryId(
      typeof req.query.category === 'string' ? req.query.category : 'battery'
    );
    if (!isCategoryAllowed(req.branchAccess, category)) {
      return res.status(403).json({
        success: false,
        error: `Access denied: your account does not have permission for ${category} stock.`,
      });
    }
    const q = String(req.query.q || '').trim().replace(/\s+/g, ' ').toLowerCase();
    const qTokens = q ? q.split(' ').filter(Boolean) : [];
    if (!q || qTokens.length === 0) {
      return res.json({
        success: true,
        data: [],
        pendingTransfersBySerial: {},
        ...getDbResponseMeta(),
      });
    }

    const serialsMap: Record<string, BatterySerialItem> =
      category === 'battery'
        ? await getAllSerials()
        : category === 'charger'
        ? await getAllChargerSerials()
        : category === 'vehicle'
        ? await getAllVehicleSerials()
        : await getAllComponentSerials(category as 'chassis' | 'motor' | 'controller');

    const transfers = await getBranchTransfers();
    const pendingBySerial: Record<
      string,
      {
        id: string;
        fromBranchId: string;
        fromBranchName: string;
        toBranchId: string;
        toBranchName: string;
        date: string;
      }
    > = {};

    const matchBranchId = (raw?: string | null): string => {
      if (isFactoryOnlyCategory(category)) return FACTORY_BRANCH_ID;
      const val = String(raw || '').trim();
      if (!val) return '';
      const lower = val.toLowerCase();
      const found = BRANCHES.find(
        (b) =>
          b.id.toLowerCase() === lower ||
          b.code.toLowerCase() === lower ||
          b.shortName.toLowerCase() === lower ||
          b.name.toLowerCase() === lower
      );
      return found ? found.id : val;
    };

    transfers
      .filter((t) => (t.category || 'battery') === category && t.status !== 'received')
      .forEach((trf) => {
        (trf.items || []).forEach((it) => {
          if (it.received) return;
          const info = {
            id: trf.id,
            fromBranchId: trf.fromBranchId,
            fromBranchName: trf.fromBranchName,
            toBranchId: trf.toBranchId,
            toBranchName: trf.toBranchName,
            date: trf.date,
          };
          (it.serialNos || []).forEach((sn) => {
            const clean = String(sn || '').trim().toUpperCase();
            if (clean && !pendingBySerial[clean]) pendingBySerial[clean] = info;
          });
          (it.serialDetails || []).forEach((d) => {
            const cleanSn = String(d?.serialNo || '').trim().toUpperCase();
            if (cleanSn && !pendingBySerial[cleanSn]) pendingBySerial[cleanSn] = info;
            const cleanChs = String(d?.chassisNo || '').trim().toUpperCase();
            if (cleanChs && !pendingBySerial[cleanChs]) pendingBySerial[cleanChs] = info;
          });
        });
      });

    const matches: BatterySerialItem[] = [];
    const relevantPending: typeof pendingBySerial = {};

    Object.values(serialsMap || {}).forEach((item) => {
      if (!item || typeof item.serialNo !== 'string' || !item.serialNo.trim()) return;
      const cleanKey = item.serialNo.trim().toUpperCase();
      if (/-(OUT|REP|SVC|RCV)-/i.test(cleanKey)) return;
      const hist = Array.isArray(item.history) ? [...item.history] : [];
      hist.sort((a, b) => {
        const ta = Date.parse(a?.timestamp || '') || 0;
        const tb = Date.parse(b?.timestamp || '') || 0;
        return ta - tb;
      });
      const latestEvt = hist[hist.length - 1];
      const resolvedBranchId =
        matchBranchId(item.branchId) ||
        matchBranchId(latestEvt?.branchId) ||
        matchBranchId(latestEvt?.vehicleOrLocation) ||
        DEFAULT_BRANCH_ID;
      const branchMeta = BRANCHES.find((b) => b.id === resolvedBranchId);

      const chsKey = item.chassisNo ? item.chassisNo.trim().toUpperCase() : '';
      const pendingInfo = pendingBySerial[cleanKey] || (chsKey ? pendingBySerial[chsKey] : undefined);
      const pendingToMeta = pendingInfo
        ? BRANCHES.find((b) => b.id === pendingInfo.toBranchId)
        : undefined;

      const historyParts: string[] = [];
      for (const evt of hist) {
        if (!evt) continue;
        if (evt.partner) historyParts.push(evt.partner);
        if (evt.vehicleOrLocation) historyParts.push(evt.vehicleOrLocation);
        if (evt.cause) historyParts.push(evt.cause);
        if (evt.date) historyParts.push(evt.date);
      }

      const haystack = [
        item.serialNo,
        item.modelName,
        item.batchNo,
        item.chassisNo,
        item.motorNo,
        item.controllerNo,
        item.containerLotNo,
        item.chassisLotNo,
        item.motorLotNo,
        item.controllerLotNo,
        item.inwardPartner,
        item.outwardPartner,
        item.inwardCause,
        item.outwardCause,
        item.inwardDate,
        item.outwardDate,
        item.inwardBy,
        item.outwardBy,
        resolvedBranchId,
        branchMeta?.shortName,
        branchMeta?.name,
        branchMeta?.code,
        pendingInfo?.toBranchName,
        pendingToMeta?.shortName,
        ...historyParts,
      ]
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .toLowerCase();

      if (haystack.includes(q) || qTokens.every((tok) => haystack.includes(tok))) {
        matches.push({ ...item, branchId: resolvedBranchId });
        if (pendingInfo) {
          relevantPending[cleanKey] = pendingInfo;
        }
      }
    });

    res.json({
      success: true,
      data: matches.slice(0, 100),
      pendingTransfersBySerial: relevantPending,
      ...getDbResponseMeta(),
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

// Cross-branch active serial check (returns ONLY serials currently active in any branch)
app.post('/api/serials/check-active', requireBranchAccess, async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const category = normalizeCategoryId(
      typeof req.body?.category === 'string' ? req.body.category : 'battery'
    );
    if (!isCategoryAllowed(req.branchAccess, category)) {
      return res.status(403).json({
        success: false,
        error: `Access denied: your account does not have permission for ${category} stock.`,
      });
    }
    const tokens = Array.isArray(req.body?.tokens)
      ? req.body.tokens.map((t: any) => String(t || '').trim().toUpperCase()).filter(Boolean)
      : [];
    const activeByToken = await findActiveSerialsByTokensServer(category, tokens);
    res.json({
      success: true,
      activeByToken,
      ...getDbResponseMeta(),
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

// Battery Serial & Batch Tracker Routes (Branch-Scoped, Category-Scoped, supports pagination & aggregates)
app.get('/api/serials', requireBranchAccess, requireBranchCategory('battery'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const access = req.branchAccess!;
    const pageNum = req.query.page ? Number(req.query.page) : 0;
    if (Number.isFinite(pageNum) && pageNum > 0) {
      // True database-level pagination + GROUP BY status aggregate
      const paged = await getSerialsPage({
        allowedBranchIds: access.allowedBranchIds,
        isMaster: access.role === 'master',
        branchId: typeof req.query.branchId === 'string' ? req.query.branchId.trim() : undefined,
        status: typeof req.query.status === 'string' ? req.query.status.trim() : undefined,
        since: typeof req.query.since === 'string' ? req.query.since.trim() : undefined,
        search: typeof req.query.search === 'string' ? req.query.search.trim() : undefined,
        page: pageNum,
        limit: req.query.limit ? Number(req.query.limit) : 25,
      });
      return res.json({
        success: true,
        data: paged.data,
        totalCount: paged.totalCount,
        aggregates: paged.aggregates,
        pagination: paged.pagination,
        ...getDbResponseMeta(),
        resetEpoch: getResetEpoch(),
        resetDateIST: getResetDateIST(),
      });
    }

    const serials = await getAllSerials();
    const scoped: Record<string, any> = {};
    const statusCounts: Record<string, number> = {};
    Object.entries(serials).forEach(([k, item]) => {
      const bId = item?.branchId || DEFAULT_BRANCH_ID;
      if (isBranchAllowed(req.branchAccess, bId)) {
        scoped[k] = item;
        const st = String(item?.status || 'unknown').toLowerCase();
        statusCounts[st] = (statusCounts[st] || 0) + 1;
      }
    });
    const result = applyMapFiltersAndPagination(scoped, req.query, {
      searchFields: (s, k) => `${k} ${s.serialNo || ''} ${s.modelName || ''} ${s.batchNo || ''} ${s.partyName || ''}`,
    });
    res.json({
      success: true,
      data: result.data,
      totalCount: result.totalCount,
      aggregates: {
        totalAuthorizedSerials: Object.keys(scoped).length,
        byStatus: statusCounts,
      },
      ...(result.pagination ? { pagination: result.pagination } : {}),
      ...getDbResponseMeta(),
      resetEpoch: getResetEpoch(),
      resetDateIST: getResetDateIST(),
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.get('/api/serials/:serialNo', requireBranchAccess, requireBranchCategory('battery'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const item = await getSerial(req.params.serialNo);
    if (!item) {
      return res.status(404).json({ success: false, error: 'Serial not found' });
    }
    if (!isBranchAllowed(req.branchAccess, item.branchId || DEFAULT_BRANCH_ID)) {
      return res.status(403).json({ success: false, error: 'Access denied for this branch serial' });
    }
    res.json({ success: true, data: item, ...getDbResponseMeta() });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.post('/api/serials', requireBranchAccess, requireBranchCategory('battery'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const item = req.body;
    if (!item || !item.serialNo) {
      return res.status(400).json({ success: false, error: 'serialNo is required' });
    }
    const targetBranch = item.branchId || DEFAULT_BRANCH_ID;
    if (!isBranchAllowed(req.branchAccess, targetBranch)) {
      return res.status(403).json({ success: false, error: 'Access denied for this branch' });
    }
    const rejectIfCurrentlyActive =
      req.query.rejectActive === '1' || req.headers['x-reject-active-serials'] === '1';
    const result = await saveSerialWithStatus(item, req.branchAccess?.loginId, {
      enforceStockCapacity: true,
      rejectIfCurrentlyActive,
    });
    const dbMeta = getDbResponseMeta();
    const remoteRequired = isStrictRemoteRequired();
    if (remoteRequired && !result.persistedToRemote) {
      return res.status(503).json({
        success: false,
        data: result.item,
        ...dbMeta,
        persistedToRemote: false,
        error: result.remoteError || 'Transaction aborted — remote database write failed (not queued).',
      });
    }
    broadcastRealtime('SERIAL_UPDATED', result.item, [targetBranch]);
    res.json({
      success: true,
      data: result.item,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
      remoteError: result.remoteError,
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : err?.statusCode === 400 ? 400 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.post('/api/serials/bulk', requireBranchAccess, requireBranchCategory('battery'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const items = req.body;
    if (!Array.isArray(items)) {
      return res.status(400).json({ success: false, error: 'Items must be an array' });
    }
    const targetBranches = new Set<string>();
    for (const item of items) {
      const bId = item?.branchId || DEFAULT_BRANCH_ID;
      if (!isBranchAllowed(req.branchAccess, bId)) {
        return res.status(403).json({ success: false, error: `Access denied for branch ${bId}` });
      }
      targetBranches.add(bId);
    }
    const rejectIfCurrentlyActive =
      req.query.rejectActive === '1' || req.headers['x-reject-active-serials'] === '1';
    const result = await bulkSaveSerialsWithStatus(items, req.branchAccess?.loginId, {
      enforceStockCapacity: true,
      rejectIfCurrentlyActive,
    });
    const dbMeta = getDbResponseMeta();
    const remoteRequired = isStrictRemoteRequired();
    if (remoteRequired && !result.persistedToRemote) {
      return res.status(503).json({
        success: false,
        data: result.items,
        ...dbMeta,
        persistedToRemote: false,
        error: result.remoteError || 'Transaction aborted — remote database write failed (not queued).',
      });
    }
    broadcastRealtime('SERIALS_BULK_UPDATED', result.items, Array.from(targetBranches));
    res.json({
      success: true,
      data: result.items,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
      remoteError: result.remoteError,
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : err?.statusCode === 400 ? 400 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.delete('/api/serials/:serialNo', requireBranchAccess, requireBranchCategory('battery'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const normSerial = String(req.params.serialNo || '').trim().toUpperCase();
    const existing = await getSerial(normSerial);
    const bId = existing?.branchId || DEFAULT_BRANCH_ID;
    if (existing && !isBranchAllowed(req.branchAccess, bId)) {
      return res.status(403).json({ success: false, error: 'Access denied for this branch serial' });
    }
    const delRes = await deleteSerial(normSerial, bId);
    const dbMeta = getDbResponseMeta();
    if (isStrictRemoteRequired() && (!delRes.success || !delRes.persistedToRemote)) {
      return res.status(503).json({
        success: false,
        ...dbMeta,
        persistedToRemote: false,
        error: delRes.remoteError || 'Remote database delete failed',
      });
    }
    if (delRes.success) {
      broadcastRealtime('SERIAL_DELETED', { serialNo: normSerial }, existing ? [bId] : undefined);
    }
    res.json({
      success: delRes.success,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : delRes.persistedToRemote,
      remoteError: delRes.remoteError,
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

// =========================================================================
// Charger Stock Register Ledger, Columns & Serial Tracker Routes
// =========================================================================

app.get('/api/charger-records', requireBranchAccess, requireBranchCategory('charger'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const records = await getAllChargerLedgers();
    const scoped: Record<string, any> = {};
    Object.entries(records).forEach(([key, rec]) => {
      const bId = rec?.branchId || parseBatteryRecordKey(key).branchId || DEFAULT_BRANCH_ID;
      if (isBranchAllowed(req.branchAccess, bId)) {
        scoped[key] = rec;
      }
    });
    const result = applyMapFiltersAndPagination(scoped, req.query, {
      dateKey: true,
      searchFields: (r, k) => `${k} ${r.date || ''} ${r.notes || ''}`,
    });
    res.json({
      success: true,
      data: result.data,
      totalCount: result.totalCount,
      ...(result.pagination ? { pagination: result.pagination } : {}),
      ...getDbResponseMeta(),
      resetEpoch: getResetEpoch(),
      resetDateIST: getResetDateIST(),
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.get('/api/charger-records/:date', requireBranchAccess, requireBranchCategory('charger'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const requestedBranch = parseBatteryRecordKey(req.params.date).branchId;
    if (!isBranchAllowed(req.branchAccess, requestedBranch)) {
      return res.status(403).json({ success: false, error: 'Access denied for this branch' });
    }
    const record = await getChargerLedger(req.params.date);
    if (!record) {
      return res.status(404).json({ success: false, error: 'Charger record not found' });
    }
    res.json({ success: true, data: record, ...getDbResponseMeta() });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.post('/api/charger-records', requireBranchAccess, requireBranchCategory('charger'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const record = req.body;
    if (!record || !record.date) {
      return res.status(400).json({ success: false, error: 'Date is required' });
    }
    const targetBranch = record.branchId || DEFAULT_BRANCH_ID;
    if (!isBranchAllowed(req.branchAccess, targetBranch)) {
      return res.status(403).json({ success: false, error: 'Access denied for this branch' });
    }
    const writeOpts = extractWriteRequestOptions(req);
    const result = await saveChargerLedgerWithStatus(record, req.branchAccess?.loginId, writeOpts);
    const dbMeta = getDbResponseMeta();
    const remoteRequired = isStrictRemoteRequired();
    if (remoteRequired && !result.persistedToRemote) {
      return res.status(503).json({
        success: false,
        data: result.record,
        ...dbMeta,
        persistedToRemote: false,
        error: result.remoteError || 'Transaction aborted — remote database write failed (not queued).',
      });
    }
    const updatedList =
      Array.isArray((result as any).updatedRecords) && (result as any).updatedRecords.length > 0
        ? (result as any).updatedRecords
        : [result.record];
    updatedList.forEach((rec: any) => {
      broadcastRealtime('CHARGER_RECORD_UPDATED', rec, [rec?.branchId || targetBranch]);
    });
    (result.reconciledDeletedSerials || []).forEach((sn) => {
      broadcastRealtime('CHARGER_SERIAL_DELETED', { serialNo: sn }, [targetBranch]);
    });
    res.json({
      success: true,
      data: result.record,
      updatedRecords: updatedList,
      reconciledDeletedSerials: result.reconciledDeletedSerials,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
      remoteError: result.remoteError,
    });
  } catch (err: any) {
    return sendRouteError(res, err, 500);
  }
});

app.delete('/api/charger-records/:date', requireBranchAccess, requireBranchCategory('charger'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const targetBranch = parseBatteryRecordKey(req.params.date).branchId;
    if (!isBranchAllowed(req.branchAccess, targetBranch)) {
      return res.status(403).json({ success: false, error: 'Access denied for this branch' });
    }
    const delRes = await deleteChargerLedger(req.params.date);
    const dbMeta = getDbResponseMeta();
    if (isStrictRemoteRequired() && (!delRes.success || !delRes.persistedToRemote)) {
      return res.status(503).json({
        success: false,
        ...dbMeta,
        persistedToRemote: false,
        error: delRes.remoteError || 'Remote database delete failed',
      });
    }
    if (delRes.success) {
      broadcastRealtime('CHARGER_RECORD_DELETED', { date: req.params.date }, [targetBranch]);
      (delRes.reconciledDeletedSerials || []).forEach((sn) => {
        broadcastRealtime('CHARGER_SERIAL_DELETED', { serialNo: sn }, [targetBranch]);
      });
    }
    res.json({
      success: delRes.success,
      reconciledDeletedSerials: delRes.reconciledDeletedSerials,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : delRes.persistedToRemote,
      remoteError: delRes.remoteError,
    });
  } catch (err: any) {
    return sendRouteError(res, err, 500);
  }
});

app.get('/api/charger-columns', requireBranchAccess, async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const access = req.branchAccess!;
    const cacheKey = buildScopedCacheKey('charger_columns', access.allowedBranchIds, access.allowedCategories);
    let cached = getCached<any[]>(cacheKey);
    if (!cached) {
      const columns = await getChargerColumns();
      const etag = setCached(cacheKey, columns, 30000, ['charger_columns']);
      cached = { value: columns, etag };
    }
    res.setHeader('ETag', cached.etag);
    if (req.headers['if-none-match'] === cached.etag) {
      return res.status(304).end();
    }
    res.json({ success: true, data: cached.value, ...getDbResponseMeta() });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.post('/api/charger-columns', requireBranchAccess, requireBranchCategory('charger'), async (req, res) => {
  try {
    const columns = req.body;
    if (!Array.isArray(columns)) {
      return res.status(400).json({ success: false, error: 'Columns must be an array' });
    }
    const result = await saveChargerColumnsWithStatus(columns);
    const dbMeta = getDbResponseMeta();
    const remoteRequired = isStrictRemoteRequired();
    if (remoteRequired && !result.persistedToRemote) {
      return res.status(503).json({
        success: false,
        data: result.columns,
        ...dbMeta,
        persistedToRemote: false,
        error: result.remoteError || 'Transaction aborted — remote database write failed (not queued).',
      });
    }
    invalidateCacheTags(['charger_columns']);
    broadcastRealtime('CHARGER_COLUMNS_UPDATED', result.columns);
    res.json({
      success: true,
      data: result.columns,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
      remoteError: result.remoteError,
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.get('/api/charger-serials', requireBranchAccess, requireBranchCategory('charger'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const serials = await getAllChargerSerials();
    const scoped: Record<string, any> = {};
    const statusCounts: Record<string, number> = {};
    Object.entries(serials).forEach(([k, item]) => {
      const bId = item?.branchId || DEFAULT_BRANCH_ID;
      if (isBranchAllowed(req.branchAccess, bId)) {
        scoped[k] = item;
        const st = String(item?.status || 'unknown').toLowerCase();
        statusCounts[st] = (statusCounts[st] || 0) + 1;
      }
    });
    const result = applyMapFiltersAndPagination(scoped, req.query, {
      searchFields: (s, k) => `${k} ${s.serialNo || ''} ${s.modelName || ''} ${s.batchNo || ''} ${s.partyName || ''}`,
    });
    res.json({
      success: true,
      data: result.data,
      totalCount: result.totalCount,
      aggregates: { totalAuthorizedSerials: Object.keys(scoped).length, byStatus: statusCounts },
      ...(result.pagination ? { pagination: result.pagination } : {}),
      ...getDbResponseMeta(),
      resetEpoch: getResetEpoch(),
      resetDateIST: getResetDateIST(),
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.get('/api/charger-serials/:serialNo', requireBranchAccess, requireBranchCategory('charger'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const item = await getChargerSerial(req.params.serialNo);
    if (!item) {
      return res.status(404).json({ success: false, error: 'Charger serial not found' });
    }
    if (!isBranchAllowed(req.branchAccess, item.branchId || DEFAULT_BRANCH_ID)) {
      return res.status(403).json({ success: false, error: 'Access denied for this branch serial' });
    }
    res.json({ success: true, data: item, ...getDbResponseMeta() });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.post('/api/charger-serials', requireBranchAccess, requireBranchCategory('charger'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const item = req.body;
    if (!item || !item.serialNo) {
      return res.status(400).json({ success: false, error: 'serialNo is required' });
    }
    const targetBranch = item.branchId || DEFAULT_BRANCH_ID;
    if (!isBranchAllowed(req.branchAccess, targetBranch)) {
      return res.status(403).json({ success: false, error: 'Access denied for this branch' });
    }
    const rejectIfCurrentlyActive =
      req.query.rejectActive === '1' || req.headers['x-reject-active-serials'] === '1';
    const result = await saveChargerSerialWithStatus(item, req.branchAccess?.loginId, {
      enforceStockCapacity: true,
      rejectIfCurrentlyActive,
    });
    const dbMeta = getDbResponseMeta();
    const remoteRequired = isStrictRemoteRequired();
    if (remoteRequired && !result.persistedToRemote) {
      return res.status(503).json({
        success: false,
        data: result.item,
        ...dbMeta,
        persistedToRemote: false,
        error: result.remoteError || 'Transaction aborted — remote database write failed (not queued).',
      });
    }
    broadcastRealtime('CHARGER_SERIAL_UPDATED', result.item, [targetBranch]);
    res.json({
      success: true,
      data: result.item,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
      remoteError: result.remoteError,
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : err?.statusCode === 400 ? 400 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.post('/api/charger-serials/bulk', requireBranchAccess, requireBranchCategory('charger'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const items = req.body;
    if (!Array.isArray(items)) {
      return res.status(400).json({ success: false, error: 'Items must be an array' });
    }
    const targetBranches = new Set<string>();
    for (const item of items) {
      const bId = item?.branchId || DEFAULT_BRANCH_ID;
      if (!isBranchAllowed(req.branchAccess, bId)) {
        return res.status(403).json({ success: false, error: `Access denied for branch ${bId}` });
      }
      targetBranches.add(bId);
    }
    const rejectIfCurrentlyActive =
      req.query.rejectActive === '1' || req.headers['x-reject-active-serials'] === '1';
    const result = await bulkSaveChargerSerialsWithStatus(items, req.branchAccess?.loginId, {
      enforceStockCapacity: true,
      rejectIfCurrentlyActive,
    });
    const dbMeta = getDbResponseMeta();
    const remoteRequired = isStrictRemoteRequired();
    if (remoteRequired && !result.persistedToRemote) {
      return res.status(503).json({
        success: false,
        data: result.items,
        ...dbMeta,
        persistedToRemote: false,
        error: result.remoteError || 'Transaction aborted — remote database write failed (not queued).',
      });
    }
    broadcastRealtime('CHARGER_SERIALS_BULK_UPDATED', result.items, Array.from(targetBranches));
    res.json({
      success: true,
      data: result.items,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
      remoteError: result.remoteError,
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : err?.statusCode === 400 ? 400 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.delete('/api/charger-serials/:serialNo', requireBranchAccess, requireBranchCategory('charger'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const normSerial = String(req.params.serialNo || '').trim().toUpperCase();
    const existing = await getChargerSerial(normSerial);
    const bId = existing?.branchId || DEFAULT_BRANCH_ID;
    if (existing && !isBranchAllowed(req.branchAccess, bId)) {
      return res.status(403).json({ success: false, error: 'Access denied for this branch serial' });
    }
    const delRes = await deleteChargerSerial(normSerial);
    const dbMeta = getDbResponseMeta();
    if (isStrictRemoteRequired() && (!delRes.success || !delRes.persistedToRemote)) {
      return res.status(503).json({
        success: false,
        ...dbMeta,
        persistedToRemote: false,
        error: delRes.remoteError || 'Remote database delete failed',
      });
    }
    if (delRes.success) {
      invalidateCacheTags(['charger_boxes']);
      broadcastRealtime('CHARGER_SERIAL_DELETED', { serialNo: normSerial }, existing ? [bId] : undefined);
      if (delRes.updatedChargerBoxes) {
        broadcastRealtime(
          'CHARGER_BOXES_UPDATED',
          { boxes: delRes.updatedChargerBoxes, reason: 'charger_serial_deleted', serialNo: normSerial },
          existing ? [bId] : undefined
        );
      }
    }
    res.json({
      success: delRes.success,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : delRes.persistedToRemote,
      remoteError: delRes.remoteError,
      ...(delRes.updatedChargerBoxes ? { boxUpdated: true } : {}),
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

// =========================================================================
// Charger Box-Wise Inventory Management Routes (30 Chargers Per Box)
// =========================================================================

app.get('/api/charger-boxes', requireBranchAccess, requireBranchCategory('charger'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const access = req.branchAccess!;
    const summaryData = await getChargerBoxSummaries();
    const qBranch = typeof req.query.branchId === 'string' ? req.query.branchId.trim() : '';
    const qStatus = typeof req.query.status === 'string' ? req.query.status.trim().toLowerCase() : '';
    const qSearch = typeof req.query.search === 'string' ? req.query.search.trim().toUpperCase() : '';
    const qInwardDate = typeof req.query.inwardDate === 'string' ? req.query.inwardDate.trim() : '';
    const qTransferDate = typeof req.query.transferDate === 'string' ? req.query.transferDate.trim() : '';

    const scopedBoxes = summaryData.boxes.filter((b) => {
      const canSee =
        isBranchAllowed(access, b.branchId) ||
        Boolean(b.destinationBranchId && isBranchAllowed(access, b.destinationBranchId));
      if (!canSee) return false;
      if (qBranch && qBranch !== 'all' && b.branchId !== qBranch) return false;
      if (qStatus && qStatus !== 'all' && b.status !== qStatus) return false;
      if (qInwardDate && b.inwardDate !== qInwardDate) return false;
      if (qTransferDate && b.lastTransferDate !== qTransferDate) return false;
      if (qSearch) {
        const hitBox =
          b.boxCode.toUpperCase().includes(qSearch) ||
          b.boxName.toUpperCase().includes(qSearch) ||
          b.modelName.toUpperCase().includes(qSearch) ||
          (b.supplier || '').toUpperCase().includes(qSearch) ||
          (b.referenceNo || '').toUpperCase().includes(qSearch) ||
          b.serialNos.some((sn) => sn.toUpperCase().includes(qSearch));
        if (!hitBox) return false;
      }
      return true;
    });

    const scopedTransactions = summaryData.transactions.filter(
      (t) =>
        (t.sourceBranchId ? isBranchAllowed(access, t.sourceBranchId) : false) ||
        (t.destinationBranchId ? isBranchAllowed(access, t.destinationBranchId) : false) ||
        access.role === 'master'
    );

    const scopedLoose = summaryData.looseChargerSerials.filter((s) =>
      isBranchAllowed(access, s.branchId || DEFAULT_BRANCH_ID)
    );

    res.json({
      success: true,
      data: scopedBoxes,
      transactions: scopedTransactions.slice(0, 300),
      looseChargerSerials: scopedLoose,
      nextBoxCode: '',
      autoGenerationDisabled: true,
      ...getDbResponseMeta(),
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.get('/api/charger-boxes/next-code', requireBranchAccess, requireBranchCategory('charger'), async (_req, res) => {
  res.status(410).json({
    success: false,
    autoGenerationDisabled: true,
    nextBoxCode: '',
    error: 'Automatic charger box number generation is disabled. Enter the actual physical box number.',
  });
});

app.post('/api/charger-boxes/validate-serials', requireBranchAccess, requireBranchCategory('charger'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const { serials, branchId, autoCreateBoxes } = req.body || {};
    const targetBranch = String(branchId || DEFAULT_BRANCH_ID).trim();
    if (!isBranchAllowed(req.branchAccess, targetBranch)) {
      return res.status(403).json({ success: false, error: 'Access denied for this branch' });
    }
    const validation = await validateChargerBoxSerials({
      serials: Array.isArray(serials) ? serials : [],
      branchId: targetBranch,
      autoCreateBoxes: autoCreateBoxes !== false,
    });
    res.json({ success: true, data: validation, ...getDbResponseMeta() });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 400).json({ success: false, error: err.message });
  }
});

app.post('/api/charger-boxes', requireBranchAccess, requireBranchCategory('charger'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const body = req.body || {};
    const targetBranch = String(body.branchId || DEFAULT_BRANCH_ID).trim();
    if (!isBranchAllowed(req.branchAccess, targetBranch)) {
      return res.status(403).json({ success: false, error: 'Access denied for this branch' });
    }
    const result = await createAndInwardChargerBox(
      {
        boxCode: body.boxCode,
        boxName: body.boxName,
        modelId: body.modelId,
        modelName: body.modelName,
        branchId: targetBranch,
        serialNos: body.serialNos,
        supplier: body.supplier,
        referenceNo: body.referenceNo,
        inwardDate: body.inwardDate,
        remarks: body.remarks,
      },
      req.branchAccess?.loginId
    );
    const dbMeta = getDbResponseMeta();
    if (isStrictRemoteRequired() && !result.persistedToRemote) {
      return res.status(503).json({
        success: false,
        ...dbMeta,
        persistedToRemote: false,
        error: result.remoteError || 'Remote database write failed',
      });
    }
    invalidateCacheTags(['charger_boxes']);
    broadcastRealtime('CHARGER_BOXES_UPDATED', { boxId: result.box.id, box: result.box }, [targetBranch]);
    broadcastRealtime('CHARGER_RECORD_UPDATED', result.updatedLedger, [targetBranch]);
    broadcastRealtime('CHARGER_SERIALS_BULK_UPDATED', result.serials, [targetBranch]);
    res.json({
      success: true,
      data: result.summary,
      box: result.box,
      transaction: result.transaction,
      updatedLedger: result.updatedLedger,
      serials: result.serials,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
    });
  } catch (err: any) {
    const code = err?.statusCode === 503 ? 503 : err?.statusCode === 409 ? 409 : 400;
    res.status(code).json({
      success: false,
      issues: err?.issues,
      ...getDbResponseMeta(),
      error: err.message,
    });
  }
});

app.post('/api/charger-boxes/excel-inward', requireBranchAccess, requireBranchCategory('charger'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const body = req.body || {};
    const targetBranch = String(body.branchId || DEFAULT_BRANCH_ID).trim();
    if (!isBranchAllowed(req.branchAccess, targetBranch)) {
      return res.status(403).json({ success: false, error: 'Access denied for this branch' });
    }
    const result = await bulkInwardChargerExcel(
      {
        serialNos: body.serialNos,
        boxCodes: Array.isArray(body.boxCodes) ? body.boxCodes : undefined,
        boxGroups: body.boxGroups,
        modelId: body.modelId,
        modelName: body.modelName,
        branchId: targetBranch,
        supplier: body.supplier,
        referenceNo: body.referenceNo,
        inwardDate: body.inwardDate,
        remarks: body.remarks,
        autoCreateBoxes: body.autoCreateBoxes !== false,
      },
      req.branchAccess?.loginId
    );
    const dbMeta = getDbResponseMeta();
    if (isStrictRemoteRequired() && !result.persistedToRemote) {
      return res.status(503).json({
        success: false,
        ...dbMeta,
        persistedToRemote: false,
        error: result.remoteError || 'Remote database write failed',
      });
    }
    invalidateCacheTags(['charger_boxes']);
    broadcastRealtime('CHARGER_BOXES_UPDATED', { createdBoxes: result.createdBoxes }, [targetBranch]);
    broadcastRealtime('CHARGER_RECORD_UPDATED', result.updatedLedger, [targetBranch]);
    const submittedSerialNos =
      Array.isArray(body.serialNos) && body.serialNos.length > 0
        ? body.serialNos
        : Array.isArray(body.boxGroups)
        ? body.boxGroups.flatMap((g: any) => (Array.isArray(g?.serialNos) ? g.serialNos : []))
        : [];
    const inwardedSerialObjs = submittedSerialNos
      .map((sn: string) => result.serialsMap[String(sn).trim().toUpperCase()])
      .filter(Boolean);
    broadcastRealtime('CHARGER_SERIALS_BULK_UPDATED', inwardedSerialObjs, [targetBranch]);
    res.json({
      success: true,
      createdBoxes: result.createdBoxes,
      looseSerials: result.looseSerials,
      totalInwarded: result.totalInwarded,
      updatedLedger: result.updatedLedger,
      serials: inwardedSerialObjs,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
    });
  } catch (err: any) {
    const code = err?.statusCode === 503 ? 503 : err?.statusCode === 409 ? 409 : 400;
    res.status(code).json({
      success: false,
      issues: err?.issues,
      boxCodeErrors: err?.boxCodeErrors,
      ...getDbResponseMeta(),
      error: err.message,
    });
  }
});

app.post('/api/charger-boxes/:boxId/outward', requireBranchAccess, requireBranchCategory('charger'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const boxId = String(req.params.boxId || '').trim();
    const body = req.body || {};
    const existingBoxes = await getChargerBoxes();
    const foundBox = existingBoxes[boxId] || Object.values(existingBoxes).find((b) => b.boxCode === boxId);
    const sourceBranchId = String(body.sourceBranchId || foundBox?.branchId || DEFAULT_BRANCH_ID).trim();
    if (!isBranchAllowed(req.branchAccess, sourceBranchId)) {
      return res.status(403).json({ success: false, error: 'Access denied for outwarding from this branch' });
    }
    const result = await outwardChargerBox(
      {
        boxId,
        sourceBranchId,
        mode: body.mode === 'transfer' ? 'transfer' : 'dispatch',
        destinationBranchId: body.destinationBranchId,
        purpose: body.purpose,
        partner: body.partner,
        referenceNo: body.referenceNo,
        date: body.date,
        remarks: body.remarks,
      },
      req.branchAccess?.loginId
    );
    const dbMeta = getDbResponseMeta();
    if (isStrictRemoteRequired() && !result.persistedToRemote) {
      return res.status(503).json({
        success: false,
        ...dbMeta,
        persistedToRemote: false,
        error: result.remoteError || 'Remote database write failed',
      });
    }
    const affectedBranches = result.createdTransfer
      ? [sourceBranchId, result.createdTransfer.toBranchId]
      : [sourceBranchId];
    invalidateCacheTags(['charger_boxes', 'transfers']);
    broadcastRealtime('CHARGER_BOXES_UPDATED', { boxId: result.box.id, box: result.box }, affectedBranches);
    broadcastRealtime('CHARGER_RECORD_UPDATED', result.updatedLedger, [sourceBranchId]);
    const movedSerials = result.box.serialNos
      .map((sn) => result.serialsMap[String(sn).trim().toUpperCase()])
      .filter(Boolean);
    broadcastRealtime('CHARGER_SERIALS_BULK_UPDATED', movedSerials, affectedBranches);
    if (result.createdTransfer) {
      broadcastRealtime('TRANSFERS_UPDATED', result.transfers, affectedBranches);
    }
    const filteredTransfers = result.transfers.filter(
      (t) =>
        (isBranchAllowed(req.branchAccess, t.fromBranchId) ||
          isBranchAllowed(req.branchAccess, t.toBranchId)) &&
        isCategoryAllowed(req.branchAccess, t.category || 'battery')
    );
    res.json({
      success: true,
      data: result.summary,
      box: result.box,
      transaction: result.transaction,
      createdTransfer: result.createdTransfer,
      transfers: filteredTransfers,
      updatedLedger: result.updatedLedger,
      serials: movedSerials,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
    });
  } catch (err: any) {
    const code = err?.statusCode === 503 ? 503 : err?.statusCode === 409 ? 409 : err?.statusCode === 404 ? 404 : 400;
    res.status(code).json({
      success: false,
      ...getDbResponseMeta(),
      error: err.message,
    });
  }
});

// =========================================================================
// Vehicle Stock Register Parity Routes (Exact Mirror of Battery/Charger Stock)
// =========================================================================

app.get('/api/vehicle-records', requireBranchAccess, requireBranchCategory('vehicle'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const records = await getAllVehicleLedgers();
    const scoped: Record<string, any> = {};
    Object.entries(records).forEach(([key, rec]) => {
      const bId = rec?.branchId || parseBatteryRecordKey(key).branchId || DEFAULT_BRANCH_ID;
      if (isBranchAllowed(req.branchAccess, bId)) {
        scoped[key] = rec;
      }
    });
    res.json({
      success: true,
      data: scoped,
      ...getDbResponseMeta(),
      resetEpoch: getResetEpoch(),
      resetDateIST: getResetDateIST(),
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.get('/api/vehicle-records/:date', requireBranchAccess, requireBranchCategory('vehicle'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const requestedBranch = parseBatteryRecordKey(req.params.date).branchId;
    if (!isBranchAllowed(req.branchAccess, requestedBranch)) {
      return res.status(403).json({ success: false, error: 'Access denied for this branch' });
    }
    const record = await getVehicleLedger(req.params.date);
    if (!record) {
      return res.status(404).json({ success: false, error: 'Vehicle record not found' });
    }
    res.json({ success: true, data: record, ...getDbResponseMeta() });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.post('/api/vehicle-records', requireBranchAccess, requireBranchCategory('vehicle'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const record = req.body;
    if (!record || !record.date) {
      return res.status(400).json({ success: false, error: 'Date is required' });
    }
    const targetBranch = record.branchId || DEFAULT_BRANCH_ID;
    if (!isBranchAllowed(req.branchAccess, targetBranch)) {
      return res.status(403).json({ success: false, error: 'Access denied for this branch' });
    }
    const writeOpts = extractWriteRequestOptions(req);
    const result = await saveVehicleLedgerWithStatus(record, req.branchAccess?.loginId, writeOpts);
    const dbMeta = getDbResponseMeta();
    const remoteRequired = isStrictRemoteRequired();
    if (remoteRequired && !result.persistedToRemote) {
      return res.status(503).json({
        success: false,
        data: result.record,
        ...dbMeta,
        persistedToRemote: false,
        error: result.remoteError || 'Transaction aborted — remote database write failed (not queued).',
      });
    }
    const updatedList =
      Array.isArray((result as any).updatedRecords) && (result as any).updatedRecords.length > 0
        ? (result as any).updatedRecords
        : [result.record];
    updatedList.forEach((rec: any) => {
      broadcastRealtime('VEHICLE_RECORD_UPDATED', rec, [rec?.branchId || targetBranch]);
    });
    (result.reconciledDeletedSerials || []).forEach((sn) => {
      broadcastRealtime('VEHICLE_SERIAL_DELETED', { serialNo: sn }, [targetBranch]);
    });
    res.json({
      success: true,
      data: result.record,
      updatedRecords: updatedList,
      reconciledDeletedSerials: result.reconciledDeletedSerials,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
      remoteError: result.remoteError,
    });
  } catch (err: any) {
    return sendRouteError(res, err, 500);
  }
});

app.delete('/api/vehicle-records/:date', requireBranchAccess, requireBranchCategory('vehicle'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const targetBranch = parseBatteryRecordKey(req.params.date).branchId;
    if (!isBranchAllowed(req.branchAccess, targetBranch)) {
      return res.status(403).json({ success: false, error: 'Access denied for this branch' });
    }
    const delRes = await deleteVehicleLedger(req.params.date);
    const dbMeta = getDbResponseMeta();
    if (isStrictRemoteRequired() && (!delRes.success || !delRes.persistedToRemote)) {
      return res.status(503).json({
        success: false,
        ...dbMeta,
        persistedToRemote: false,
        error: delRes.remoteError || 'Remote database delete failed',
      });
    }
    if (delRes.success) {
      broadcastRealtime('VEHICLE_RECORD_DELETED', { date: req.params.date }, [targetBranch]);
      (delRes.reconciledDeletedSerials || []).forEach((sn) => {
        broadcastRealtime('VEHICLE_SERIAL_DELETED', { serialNo: sn }, [targetBranch]);
      });
    }
    res.json({
      success: delRes.success,
      reconciledDeletedSerials: delRes.reconciledDeletedSerials,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : delRes.persistedToRemote,
      remoteError: delRes.remoteError,
    });
  } catch (err: any) {
    return sendRouteError(res, err, 500);
  }
});

app.get('/api/vehicle-columns', requireBranchAccess, async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const access = req.branchAccess!;
    const cacheKey = buildScopedCacheKey('vehicle_columns', access.allowedBranchIds, access.allowedCategories);
    let cached = getCached<any[]>(cacheKey);
    if (!cached) {
      const columns = await getVehicleColumns();
      const etag = setCached(cacheKey, columns, 30000, ['vehicle_columns']);
      cached = { value: columns, etag };
    }
    res.setHeader('ETag', cached.etag);
    if (req.headers['if-none-match'] === cached.etag) {
      return res.status(304).end();
    }
    res.json({ success: true, data: cached.value, ...getDbResponseMeta() });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.post('/api/vehicle-columns', requireBranchAccess, requireBranchCategory('vehicle'), async (req, res) => {
  try {
    const columns = req.body;
    if (!Array.isArray(columns)) {
      return res.status(400).json({ success: false, error: 'Columns must be an array' });
    }
    const result = await saveVehicleColumnsWithStatus(columns);
    const dbMeta = getDbResponseMeta();
    const remoteRequired = isStrictRemoteRequired();
    if (remoteRequired && !result.persistedToRemote) {
      return res.status(503).json({
        success: false,
        data: result.columns,
        ...dbMeta,
        persistedToRemote: false,
        error: result.remoteError || 'Transaction aborted — remote database write failed (not queued).',
      });
    }
    invalidateCacheTags(['vehicle_columns']);
    broadcastRealtime('VEHICLE_COLUMNS_UPDATED', result.columns);
    res.json({
      success: true,
      data: result.columns,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
      remoteError: result.remoteError,
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.get('/api/vehicle-serials', requireBranchAccess, requireBranchCategory('vehicle'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const serials = await getAllVehicleSerials();
    const scoped: Record<string, any> = {};
    const statusCounts: Record<string, number> = {};
    Object.entries(serials).forEach(([k, item]) => {
      const bId = item?.branchId || DEFAULT_BRANCH_ID;
      if (isBranchAllowed(req.branchAccess, bId)) {
        scoped[k] = item;
        const st = String(item?.status || 'unknown').toLowerCase();
        statusCounts[st] = (statusCounts[st] || 0) + 1;
      }
    });
    const result = applyMapFiltersAndPagination(scoped, req.query, {
      searchFields: (s, k) => `${k} ${s.serialNo || ''} ${s.modelName || ''} ${s.batchNo || ''} ${s.partyName || ''}`,
    });
    res.json({
      success: true,
      data: result.data,
      totalCount: result.totalCount,
      aggregates: { totalAuthorizedSerials: Object.keys(scoped).length, byStatus: statusCounts },
      ...(result.pagination ? { pagination: result.pagination } : {}),
      ...getDbResponseMeta(),
      resetEpoch: getResetEpoch(),
      resetDateIST: getResetDateIST(),
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.get('/api/vehicle-serials/:serialNo', requireBranchAccess, requireBranchCategory('vehicle'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const item = await getVehicleSerial(req.params.serialNo);
    if (!item) {
      return res.status(404).json({ success: false, error: 'Vehicle serial not found' });
    }
    if (!isBranchAllowed(req.branchAccess, item.branchId || DEFAULT_BRANCH_ID)) {
      return res.status(403).json({ success: false, error: 'Access denied for this branch serial' });
    }
    res.json({ success: true, data: item, ...getDbResponseMeta() });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.post('/api/vehicle-serials', requireBranchAccess, requireBranchCategory('vehicle'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const item = req.body;
    if (!item || !item.serialNo) {
      return res.status(400).json({ success: false, error: 'serialNo is required' });
    }
    const targetBranch = item.branchId || DEFAULT_BRANCH_ID;
    if (!isBranchAllowed(req.branchAccess, targetBranch)) {
      return res.status(403).json({ success: false, error: 'Access denied for this branch' });
    }
    const rejectIfCurrentlyActive =
      req.query.rejectActive === '1' || req.headers['x-reject-active-serials'] === '1';
    const result = await saveVehicleSerialWithStatus(item, req.branchAccess?.loginId, {
      enforceStockCapacity: true,
      rejectIfCurrentlyActive,
    });
    const dbMeta = getDbResponseMeta();
    const remoteRequired = isStrictRemoteRequired();
    if (remoteRequired && !result.persistedToRemote) {
      return res.status(503).json({
        success: false,
        data: result.item,
        ...dbMeta,
        persistedToRemote: false,
        error: result.remoteError || 'Transaction aborted — remote database write failed (not queued).',
      });
    }
    broadcastRealtime('VEHICLE_SERIAL_UPDATED', result.item, [targetBranch]);
    if (result.componentDeductions) {
      const compBranches = Array.from(new Set([targetBranch, FACTORY_BRANCH_ID]));
      result.componentDeductions.updatedChassisSerials?.forEach((cs: any) => broadcastRealtime('CHASSIS_SERIAL_UPDATED', cs, compBranches));
      result.componentDeductions.updatedMotorSerials?.forEach((ms: any) => broadcastRealtime('MOTOR_SERIAL_UPDATED', ms, compBranches));
      result.componentDeductions.updatedControllerSerials?.forEach((cts: any) => broadcastRealtime('CONTROLLER_SERIAL_UPDATED', cts, compBranches));
      result.componentDeductions.chassisCascaded?.forEach((rec: any) => broadcastRealtime('CHASSIS_RECORD_UPDATED', rec, [FACTORY_BRANCH_ID]));
      result.componentDeductions.motorCascaded?.forEach((rec: any) => broadcastRealtime('MOTOR_RECORD_UPDATED', rec, [FACTORY_BRANCH_ID]));
      result.componentDeductions.controllerCascaded?.forEach((rec: any) => broadcastRealtime('CONTROLLER_RECORD_UPDATED', rec, [FACTORY_BRANCH_ID]));
    }
    res.json({
      success: true,
      data: result.item,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
      remoteError: result.remoteError,
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : err?.statusCode === 400 ? 400 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.post('/api/vehicle-serials/bulk', requireBranchAccess, requireBranchCategory('vehicle'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const items = req.body;
    if (!Array.isArray(items)) {
      return res.status(400).json({ success: false, error: 'Items must be an array' });
    }
    const targetBranches = new Set<string>();
    for (const item of items) {
      const bId = item?.branchId || DEFAULT_BRANCH_ID;
      if (!isBranchAllowed(req.branchAccess, bId)) {
        return res.status(403).json({ success: false, error: `Access denied for branch ${bId}` });
      }
      targetBranches.add(bId);
    }
    const rejectIfCurrentlyActive =
      req.query.rejectActive === '1' || req.headers['x-reject-active-serials'] === '1';
    const result = await bulkSaveVehicleSerialsWithStatus(items, req.branchAccess?.loginId, {
      enforceStockCapacity: true,
      rejectIfCurrentlyActive,
    });
    const dbMeta = getDbResponseMeta();
    const remoteRequired = isStrictRemoteRequired();
    if (remoteRequired && !result.persistedToRemote) {
      return res.status(503).json({
        success: false,
        data: result.items,
        ...dbMeta,
        persistedToRemote: false,
        error: result.remoteError || 'Transaction aborted — remote database write failed (not queued).',
      });
    }
    broadcastRealtime('VEHICLE_SERIALS_BULK_UPDATED', result.items, Array.from(targetBranches));
    if (result.componentDeductions) {
      const compBranches = Array.from(new Set([...Array.from(targetBranches), FACTORY_BRANCH_ID]));
      result.componentDeductions.updatedChassisSerials?.forEach((cs: any) => broadcastRealtime('CHASSIS_SERIAL_UPDATED', cs, compBranches));
      result.componentDeductions.updatedMotorSerials?.forEach((ms: any) => broadcastRealtime('MOTOR_SERIAL_UPDATED', ms, compBranches));
      result.componentDeductions.updatedControllerSerials?.forEach((cts: any) => broadcastRealtime('CONTROLLER_SERIAL_UPDATED', cts, compBranches));
      result.componentDeductions.chassisCascaded?.forEach((rec: any) => broadcastRealtime('CHASSIS_RECORD_UPDATED', rec, [FACTORY_BRANCH_ID]));
      result.componentDeductions.motorCascaded?.forEach((rec: any) => broadcastRealtime('MOTOR_RECORD_UPDATED', rec, [FACTORY_BRANCH_ID]));
      result.componentDeductions.controllerCascaded?.forEach((rec: any) => broadcastRealtime('CONTROLLER_RECORD_UPDATED', rec, [FACTORY_BRANCH_ID]));
    }
    res.json({
      success: true,
      data: result.items,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
      remoteError: result.remoteError,
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : err?.statusCode === 400 ? 400 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.delete('/api/vehicle-serials/:serialNo', requireBranchAccess, requireBranchCategory('vehicle'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const normSerial = String(req.params.serialNo || '').trim().toUpperCase();
    const existing = await getVehicleSerial(normSerial);
    const bId = existing?.branchId || DEFAULT_BRANCH_ID;
    if (existing && !isBranchAllowed(req.branchAccess, bId)) {
      return res.status(403).json({ success: false, error: 'Access denied for this branch serial' });
    }
    const delRes = await deleteVehicleSerial(normSerial);
    const dbMeta = getDbResponseMeta();
    if (isStrictRemoteRequired() && (!delRes.success || !delRes.persistedToRemote)) {
      return res.status(503).json({
        success: false,
        ...dbMeta,
        persistedToRemote: false,
        error: delRes.remoteError || 'Remote database delete failed',
      });
    }
    if (delRes.success) {
      broadcastRealtime('VEHICLE_SERIAL_DELETED', { serialNo: normSerial }, existing ? [bId] : undefined);
    }
    res.json({
      success: delRes.success,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : delRes.persistedToRemote,
      remoteError: delRes.remoteError,
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

// Charger Stock Register Routes (Branch-Scoped & Category-Scoped)
app.get('/api/chargers', requireBranchAccess, requireBranchCategory('charger'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const chargers = await getChargerRecords();
    const scoped: Record<string, any> = {};
    Object.entries(chargers || {}).forEach(([k, val]: [string, any]) => {
      const bId = val?.branchId || parseBatteryRecordKey(k).branchId || DEFAULT_BRANCH_ID;
      if (isBranchAllowed(req.branchAccess, bId)) {
        scoped[k] = val;
      }
    });
    res.json({ success: true, data: scoped, ...getDbResponseMeta() });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.post('/api/chargers', requireBranchAccess, requireBranchCategory('charger'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const { branchId, date, record } = req.body || {};
    if (!branchId || !date || !record) {
      return res.status(400).json({ success: false, error: 'branchId, date, and record are required' });
    }
    if (!isBranchAllowed(req.branchAccess, branchId)) {
      return res.status(403).json({ success: false, error: 'Access denied for this branch' });
    }
    const saved = await saveChargerRecord(branchId, date, record, req.branchAccess?.loginId);
    const dbMeta = getDbResponseMeta();
    const remoteRequired = isStrictRemoteRequired();
    if (remoteRequired && !saved.persistedToRemote) {
      return res.status(503).json({
        success: false,
        data: saved,
        ...dbMeta,
        persistedToRemote: false,
        error: saved.remoteError || 'Transaction aborted — remote database write failed (not queued).',
      });
    }
    broadcastRealtime('CHARGER_UPDATED', saved, [branchId]);
    res.json({
      success: true,
      data: saved,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : saved.persistedToRemote,
      remoteError: saved.remoteError,
    });
  } catch (err: any) {
    return sendRouteError(res, err, 500);
  }
});

// Vehicle Stock Register Routes (Branch-Scoped & Category-Scoped)
app.get('/api/vehicles', requireBranchAccess, requireBranchCategory('vehicle'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const vehicles = await getVehicleRecords();
    const scoped: Record<string, any> = {};
    Object.entries(vehicles || {}).forEach(([k, val]: [string, any]) => {
      const bId = val?.branchId || parseBatteryRecordKey(k).branchId || DEFAULT_BRANCH_ID;
      if (isBranchAllowed(req.branchAccess, bId)) {
        scoped[k] = val;
      }
    });
    res.json({ success: true, data: scoped, ...getDbResponseMeta() });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.post('/api/vehicles', requireBranchAccess, requireBranchCategory('vehicle'), async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const { branchId, date, record } = req.body || {};
    if (!branchId || !date || !record) {
      return res.status(400).json({ success: false, error: 'branchId, date, and record are required' });
    }
    if (!isBranchAllowed(req.branchAccess, branchId)) {
      return res.status(403).json({ success: false, error: 'Access denied for this branch' });
    }
    const saved = await saveVehicleRecord(branchId, date, record, req.branchAccess?.loginId);
    const dbMeta = getDbResponseMeta();
    const remoteRequired = isStrictRemoteRequired();
    if (remoteRequired && !saved.persistedToRemote) {
      return res.status(503).json({
        success: false,
        data: saved,
        ...dbMeta,
        persistedToRemote: false,
        error: saved.remoteError || 'Transaction aborted — remote database write failed (not queued).',
      });
    }
    broadcastRealtime('VEHICLE_UPDATED', saved, [branchId]);
    res.json({
      success: true,
      data: saved,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : saved.persistedToRemote,
      remoteError: saved.remoteError,
    });
  } catch (err: any) {
    return sendRouteError(res, err, 500);
  }
});

// =========================================================================
// Vehicle Manufacturing Factory Routes (Chassis, Motor, Controller & Assembly)
// Strictly scoped to Branch 5 (vehicle_factory)
// =========================================================================

for (const componentCategory of FACTORY_COMPONENT_CATEGORIES) {
  const upperPrefix = componentCategory.toUpperCase();

  app.get(
    `/api/${componentCategory}-records`,
    requireBranchAccess,
    requireBranchCategory(componentCategory),
    async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
      try {
        if (!isBranchAllowed(req.branchAccess, FACTORY_BRANCH_ID)) {
          return res.status(403).json({
            success: false,
            error: 'Access denied: component stock is only available for Vehicle Manufacturing Factory.',
          });
        }
        const records = await getAllComponentLedgers(componentCategory);
        const scoped: Record<string, any> = {};
        Object.entries(records).forEach(([key, rec]) => {
          const bId = rec?.branchId || parseBatteryRecordKey(key).branchId || DEFAULT_BRANCH_ID;
          if (bId === FACTORY_BRANCH_ID && isBranchAllowed(req.branchAccess, bId)) {
            scoped[key] = rec;
          }
        });
        res.json({
          success: true,
          data: scoped,
          ...getDbResponseMeta(),
          resetEpoch: getResetEpoch(),
          resetDateIST: getResetDateIST(),
        });
      } catch (err: any) {
        res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
      }
    }
  );

  app.get(
    `/api/${componentCategory}-records/:date`,
    requireBranchAccess,
    requireBranchCategory(componentCategory),
    async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
      try {
        if (!isBranchAllowed(req.branchAccess, FACTORY_BRANCH_ID)) {
          return res.status(403).json({ success: false, error: 'Access denied for this branch' });
        }
        const record = await getComponentLedger(componentCategory, req.params.date);
        if (!record) {
          return res.status(404).json({ success: false, error: `${componentCategory} record not found` });
        }
        res.json({ success: true, data: record, ...getDbResponseMeta() });
      } catch (err: any) {
        res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
      }
    }
  );

  app.post(
    `/api/${componentCategory}-records`,
    requireBranchAccess,
    requireBranchCategory(componentCategory),
    async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
      try {
        if (!isBranchAllowed(req.branchAccess, FACTORY_BRANCH_ID)) {
          return res.status(403).json({
            success: false,
            error: 'Component stock is restricted to Vehicle Manufacturing Factory.',
          });
        }
        const record = req.body;
        if (!record || !record.date) {
          return res.status(400).json({ success: false, error: 'Date is required' });
        }
        const normalizedRecord = { ...record, branchId: FACTORY_BRANCH_ID };
        const writeOpts = extractWriteRequestOptions(req);
        const result = await saveComponentLedgerWithStatus(
          componentCategory,
          normalizedRecord,
          req.branchAccess?.loginId,
          writeOpts
        );
        const dbMeta = getDbResponseMeta();
        const remoteRequired = isStrictRemoteRequired();
        if (remoteRequired && !result.persistedToRemote) {
          return res.status(503).json({
            success: false,
            data: result.record,
            ...dbMeta,
            persistedToRemote: false,
            error: result.remoteError || 'Transaction aborted — remote database write failed (not queued).',
          });
        }
        const updatedList =
          Array.isArray((result as any).updatedRecords) && (result as any).updatedRecords.length > 0
            ? (result as any).updatedRecords
            : [result.record];
        updatedList.forEach((rec: any) => {
          broadcastRealtime(`${upperPrefix}_RECORD_UPDATED`, rec, [FACTORY_BRANCH_ID]);
        });
        (result.reconciledDeletedSerials || []).forEach((sn) => {
          broadcastRealtime(`${upperPrefix}_SERIAL_DELETED`, { serialNo: sn }, [FACTORY_BRANCH_ID]);
        });
        res.json({
          success: true,
          data: result.record,
          updatedRecords: updatedList,
          reconciledDeletedSerials: result.reconciledDeletedSerials,
          ...dbMeta,
          persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
          remoteError: result.remoteError,
        });
      } catch (err: any) {
        return sendRouteError(res, err, 500);
      }
    }
  );

  app.delete(
    `/api/${componentCategory}-records/:date`,
    requireBranchAccess,
    requireBranchCategory(componentCategory),
    async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
      try {
        if (!isBranchAllowed(req.branchAccess, FACTORY_BRANCH_ID)) {
          return res.status(403).json({ success: false, error: 'Access denied for this branch' });
        }
        const delRes = await deleteComponentLedger(componentCategory, req.params.date);
        const dbMeta = getDbResponseMeta();
        if (isStrictRemoteRequired() && (!delRes.success || !delRes.persistedToRemote)) {
          return res.status(503).json({
            success: false,
            ...dbMeta,
            persistedToRemote: false,
            error: delRes.remoteError || 'Remote database delete failed',
          });
        }
        if (delRes.success) {
          broadcastRealtime(`${upperPrefix}_RECORD_DELETED`, { date: req.params.date }, [FACTORY_BRANCH_ID]);
          (delRes.reconciledDeletedSerials || []).forEach((sn) => {
            broadcastRealtime(`${upperPrefix}_SERIAL_DELETED`, { serialNo: sn }, [FACTORY_BRANCH_ID]);
          });
        }
        res.json({
          success: delRes.success,
          reconciledDeletedSerials: delRes.reconciledDeletedSerials,
          ...dbMeta,
          persistedToRemote: dbMeta.storage === 'local_file' ? false : delRes.persistedToRemote,
          remoteError: delRes.remoteError,
        });
      } catch (err: any) {
        return sendRouteError(res, err, 500);
      }
    }
  );

  app.get(`/api/${componentCategory}-columns`, requireBranchAccess, async (req, res) => {
    try {
      const columns = await getComponentColumns(componentCategory);
      res.json({ success: true, data: columns, ...getDbResponseMeta() });
    } catch (err: any) {
      res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
    }
  });

  app.post(
    `/api/${componentCategory}-columns`,
    requireBranchAccess,
    requireBranchCategory(componentCategory),
    async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
      try {
        if (!isBranchAllowed(req.branchAccess, FACTORY_BRANCH_ID)) {
          return res.status(403).json({ success: false, error: 'Access denied for this branch' });
        }
        const columns = req.body;
        if (!Array.isArray(columns)) {
          return res.status(400).json({ success: false, error: 'Columns must be an array' });
        }
        const result = await saveComponentColumnsWithStatus(componentCategory, columns);
        const dbMeta = getDbResponseMeta();
        const remoteRequired = isStrictRemoteRequired();
        if (remoteRequired && !result.persistedToRemote) {
          return res.status(503).json({
            success: false,
            data: result.columns,
            ...dbMeta,
            persistedToRemote: false,
            error: result.remoteError || 'Transaction aborted — remote database write failed (not queued).',
          });
        }
        broadcastRealtime(`${upperPrefix}_COLUMNS_UPDATED`, result.columns, [FACTORY_BRANCH_ID]);
        res.json({
          success: true,
          data: result.columns,
          ...dbMeta,
          persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
          remoteError: result.remoteError,
        });
      } catch (err: any) {
        res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
      }
    }
  );

  app.get(
    `/api/${componentCategory}-serials`,
    requireBranchAccess,
    requireBranchCategory(componentCategory),
    async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
      try {
        if (!isBranchAllowed(req.branchAccess, FACTORY_BRANCH_ID)) {
          return res.status(403).json({
            success: false,
            error: 'Component serials are restricted to Vehicle Manufacturing Factory.',
          });
        }
        const serials = await getAllComponentSerials(componentCategory);
        const scoped: Record<string, any> = {};
        Object.entries(serials).forEach(([k, item]) => {
          const bId = item?.branchId || FACTORY_BRANCH_ID;
          if (bId === FACTORY_BRANCH_ID && isBranchAllowed(req.branchAccess, bId)) {
            scoped[k] = item;
          }
        });
        res.json({
          success: true,
          data: scoped,
          ...getDbResponseMeta(),
          resetEpoch: getResetEpoch(),
          resetDateIST: getResetDateIST(),
        });
      } catch (err: any) {
        res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
      }
    }
  );

  app.get(
    `/api/${componentCategory}-serials/:serialNo`,
    requireBranchAccess,
    requireBranchCategory(componentCategory),
    async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
      try {
        if (!isBranchAllowed(req.branchAccess, FACTORY_BRANCH_ID)) {
          return res.status(403).json({ success: false, error: 'Access denied' });
        }
        const item = await getComponentSerial(componentCategory, req.params.serialNo);
        if (!item) {
          return res.status(404).json({ success: false, error: `${componentCategory} serial not found` });
        }
        res.json({ success: true, data: item, ...getDbResponseMeta() });
      } catch (err: any) {
        res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
      }
    }
  );

  app.post(
    `/api/${componentCategory}-serials`,
    requireBranchAccess,
    requireBranchCategory(componentCategory),
    async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
      try {
        if (!isBranchAllowed(req.branchAccess, FACTORY_BRANCH_ID)) {
          return res.status(403).json({ success: false, error: 'Access denied for this branch' });
        }
        const item = req.body;
        if (!item || !item.serialNo) {
          return res.status(400).json({ success: false, error: 'serialNo is required' });
        }
        const rejectIfCurrentlyActive =
          req.query.rejectActive === '1' || req.headers['x-reject-active-serials'] === '1';
        const result = await saveComponentSerialWithStatus(
          componentCategory,
          { ...item, branchId: FACTORY_BRANCH_ID },
          req.branchAccess?.loginId,
          { enforceStockCapacity: true, rejectIfCurrentlyActive }
        );
        const dbMeta = getDbResponseMeta();
        const remoteRequired = isStrictRemoteRequired();
        if (remoteRequired && !result.persistedToRemote) {
          return res.status(503).json({
            success: false,
            data: result.item,
            ...dbMeta,
            persistedToRemote: false,
            error: result.remoteError || 'Transaction aborted — remote database write failed (not queued).',
          });
        }
        broadcastRealtime(`${upperPrefix}_SERIAL_UPDATED`, result.item, [FACTORY_BRANCH_ID]);
        res.json({
          success: true,
          data: result.item,
          ...dbMeta,
          persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
          remoteError: result.remoteError,
        });
      } catch (err: any) {
        res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : err?.statusCode === 400 ? 400 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
      }
    }
  );

  app.post(
    `/api/${componentCategory}-serials/bulk`,
    requireBranchAccess,
    requireBranchCategory(componentCategory),
    async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
      try {
        if (!isBranchAllowed(req.branchAccess, FACTORY_BRANCH_ID)) {
          return res.status(403).json({ success: false, error: 'Access denied for this branch' });
        }
        const items = req.body;
        if (!Array.isArray(items)) {
          return res.status(400).json({ success: false, error: 'Items must be an array' });
        }
        const normalized = items.map((it) => ({ ...it, branchId: FACTORY_BRANCH_ID }));
        const rejectIfCurrentlyActive =
          req.query.rejectActive === '1' || req.headers['x-reject-active-serials'] === '1';
        const result = await bulkSaveComponentSerialsWithStatus(
          componentCategory,
          normalized,
          req.branchAccess?.loginId,
          { enforceStockCapacity: true, rejectIfCurrentlyActive }
        );
        const dbMeta = getDbResponseMeta();
        const remoteRequired = isStrictRemoteRequired();
        if (remoteRequired && !result.persistedToRemote) {
          return res.status(503).json({
            success: false,
            data: result.items,
            ...dbMeta,
            persistedToRemote: false,
            error: result.remoteError || 'Transaction aborted — remote database write failed (not queued).',
          });
        }
        broadcastRealtime(`${upperPrefix}_SERIALS_BULK_UPDATED`, result.items, [FACTORY_BRANCH_ID]);
        res.json({
          success: true,
          data: result.items,
          ...dbMeta,
          persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
          remoteError: result.remoteError,
        });
      } catch (err: any) {
        res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : err?.statusCode === 400 ? 400 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
      }
    }
  );

  app.delete(
    `/api/${componentCategory}-serials/:serialNo`,
    requireBranchAccess,
    requireBranchCategory(componentCategory),
    async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
      try {
        if (!isBranchAllowed(req.branchAccess, FACTORY_BRANCH_ID)) {
          return res.status(403).json({ success: false, error: 'Access denied' });
        }
        const normSerial = String(req.params.serialNo || '').trim().toUpperCase();
        const delRes = await deleteComponentSerial(componentCategory, normSerial);
        const dbMeta = getDbResponseMeta();
        if (isStrictRemoteRequired() && (!delRes.success || !delRes.persistedToRemote)) {
          return res.status(503).json({
            success: false,
            ...dbMeta,
            persistedToRemote: false,
            error: delRes.remoteError || 'Remote database delete failed',
          });
        }
        if (delRes.success) {
          broadcastRealtime(
            `${upperPrefix}_SERIAL_DELETED`,
            { serialNo: normSerial },
            [FACTORY_BRANCH_ID]
          );
        }
        res.json({
          success: delRes.success,
          ...dbMeta,
          persistedToRemote: dbMeta.storage === 'local_file' ? false : delRes.persistedToRemote,
          remoteError: delRes.remoteError,
        });
      } catch (err: any) {
        res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
      }
    }
  );
}

app.get(
  '/api/factory/manufacturing',
  requireBranchAccess,
  async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
    try {
      if (!isBranchAllowed(req.branchAccess, FACTORY_BRANCH_ID)) {
        return res.status(403).json({
          success: false,
          error: 'Manufacturing logs are only accessible for Vehicle Manufacturing Factory.',
        });
      }
      const logs = await getAllManufacturingLogs();
      res.json({
        success: true,
        data: logs,
        ...getDbResponseMeta(),
      });
    } catch (err: any) {
      res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
    }
  }
);

app.post(
  '/api/factory/manufacture',
  requireBranchAccess,
  requireBranchCategory('vehicle'),
  async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
    try {
      if (!isBranchAllowed(req.branchAccess, FACTORY_BRANCH_ID)) {
        return res.status(403).json({
          success: false,
          error: 'Vehicle manufacturing can only be performed inside Vehicle Manufacturing Factory.',
        });
      }
      const result = await executeVehicleManufacturing(req.body || {}, req.branchAccess?.loginId);
      const dbMeta = getDbResponseMeta();
      const remoteRequired = isStrictRemoteRequired();
      if (remoteRequired && !result.persistedToRemote) {
        return res.status(503).json({
          success: false,
          data: result,
          ...dbMeta,
          persistedToRemote: false,
          error: result.remoteError || 'Remote database write failed during manufacturing',
        });
      }

      broadcastRealtime('VEHICLE_RECORD_UPDATED', result.vehicleRecord, [FACTORY_BRANCH_ID]);
      result.vehicleCascadedRecords.forEach((rec) =>
        broadcastRealtime('VEHICLE_RECORD_UPDATED', rec, [FACTORY_BRANCH_ID])
      );
      result.vehicleSerials.forEach((vs) =>
        broadcastRealtime('VEHICLE_SERIAL_UPDATED', vs, [FACTORY_BRANCH_ID])
      );

      broadcastRealtime('CHASSIS_RECORD_UPDATED', result.chassisRecord, [FACTORY_BRANCH_ID]);
      result.chassisCascadedRecords.forEach((rec) =>
        broadcastRealtime('CHASSIS_RECORD_UPDATED', rec, [FACTORY_BRANCH_ID])
      );
      result.chassisSerials.forEach((cs) =>
        broadcastRealtime('CHASSIS_SERIAL_UPDATED', cs, [FACTORY_BRANCH_ID])
      );

      broadcastRealtime('MOTOR_RECORD_UPDATED', result.motorRecord, [FACTORY_BRANCH_ID]);
      result.motorCascadedRecords.forEach((rec) =>
        broadcastRealtime('MOTOR_RECORD_UPDATED', rec, [FACTORY_BRANCH_ID])
      );
      result.motorSerials.forEach((ms) =>
        broadcastRealtime('MOTOR_SERIAL_UPDATED', ms, [FACTORY_BRANCH_ID])
      );

      broadcastRealtime('CONTROLLER_RECORD_UPDATED', result.controllerRecord, [FACTORY_BRANCH_ID]);
      result.controllerCascadedRecords.forEach((rec) =>
        broadcastRealtime('CONTROLLER_RECORD_UPDATED', rec, [FACTORY_BRANCH_ID])
      );
      result.controllerSerials.forEach((cts) =>
        broadcastRealtime('CONTROLLER_SERIAL_UPDATED', cts, [FACTORY_BRANCH_ID])
      );

      result.manufacturingRecords.forEach((mfgRec) =>
        broadcastRealtime('VEHICLE_MANUFACTURED', mfgRec, [FACTORY_BRANCH_ID])
      );

      if (result.reconciledDeletedSerialsByCategory) {
        Object.entries(result.reconciledDeletedSerialsByCategory).forEach(([cat, serialList]) => {
          const prefix = getSerialEventPrefix(cat as StockCategoryId);
          (serialList || []).forEach((sn) => {
            broadcastRealtime(`${prefix}SERIAL_DELETED`, { serialNo: sn }, [FACTORY_BRANCH_ID]);
          });
        });
      }

      res.json({
        success: true,
        data: result,
        ...dbMeta,
        persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
        remoteError: result.remoteError,
      });
    } catch (err: any) {
      const statusCode = err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 400;
      res.status(statusCode).json({ success: false, ...getDbResponseMeta(), error: err?.message || 'Manufacturing failed' });
    }
  }
);

app.post(
  '/api/factory/manufacture/sync-stock',
  requireBranchAccess,
  requireBranchCategory('vehicle'),
  async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
    try {
      if (!isBranchAllowed(req.branchAccess, FACTORY_BRANCH_ID)) {
        return res.status(403).json({
          success: false,
          error: 'Manufactured stock sync can only be performed inside Vehicle Manufacturing Factory.',
        });
      }
      const includeDispatched = req.body?.includeDispatched !== false;
      const result = await syncManufacturedVehiclesToFactoryStockServer({
        includeDispatched,
        actorLoginId: req.branchAccess?.loginId,
        date: typeof req.body?.date === 'string' ? req.body.date : undefined,
      });
      const dbMeta = getDbResponseMeta();
      const remoteRequired = isStrictRemoteRequired();
      if (remoteRequired && !result.persistedToRemote) {
        return res.status(503).json({
          success: false,
          data: result,
          ...dbMeta,
          persistedToRemote: false,
          error: result.remoteError || 'Remote database write failed during factory stock sync',
        });
      }

      const affectedBranches = Array.from(
        new Set([
          FACTORY_BRANCH_ID,
          ...result.updatedVehicleRecords.map((r) => r.branchId || FACTORY_BRANCH_ID),
        ])
      );
      result.updatedVehicleRecords.forEach((rec) =>
        broadcastRealtime('VEHICLE_RECORD_UPDATED', rec, affectedBranches)
      );
      if (result.updatedVehicleSerials.length > 0) {
        broadcastRealtime(
          'VEHICLE_SERIALS_BULK_UPDATED',
          result.updatedVehicleSerials,
          affectedBranches
        );
      }

      res.json({
        success: true,
        data: result,
        ...dbMeta,
        persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
        remoteError: result.remoteError,
      });
    } catch (err: any) {
      const statusCode = err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 400;
      res.status(statusCode).json({
        success: false,
        ...getDbResponseMeta(),
        error: err?.message || 'Factory stock sync failed',
      });
    }
  }
);

// Inter-Branch Stock Transfers & Receive Goods Notifications (Branch-Scoped & Category-Scoped)
app.get('/api/transfers', requireBranchAccess, async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const access = req.branchAccess!;
    const sinceRaw = typeof req.query.since === 'string' ? req.query.since.trim() : '';
    const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim().toLowerCase() : '';
    const cacheKey = buildScopedCacheKey(
      'transfers',
      access.allowedBranchIds,
      access.allowedCategories,
      `s:${statusFilter}|t:${sinceRaw}`
    );
    let cached = getCached<{ data: any[]; totalCount: number; pendingCount: number }>(cacheKey);
    if (!cached) {
      const transfers = await getBranchTransfers();
      const allScoped = transfers.filter(
        (t) =>
          (isBranchAllowed(access, t.fromBranchId) || isBranchAllowed(access, t.toBranchId)) &&
          isCategoryAllowed(access, t.category || 'battery')
      );
      const pendingCount = allScoped.filter((t) => t.status !== 'received').length;
      const sinceMs = sinceRaw ? Date.parse(sinceRaw) : NaN;
      const filtered = allScoped.filter((t) => {
        if (statusFilter && String(t.status || '').toLowerCase() !== statusFilter) return false;
        if (Number.isFinite(sinceMs)) {
          const ts = Date.parse((t as any).updatedAt || t.createdAt || '');
          if (Number.isFinite(ts) && ts < sinceMs - 2000) return false;
        }
        return true;
      });
      const payload = { data: filtered, totalCount: allScoped.length, pendingCount };
      const etag = setCached(cacheKey, payload, 15000, ['transfers']);
      cached = { value: payload, etag };
    }

    res.setHeader('ETag', cached.etag);
    if (req.headers['if-none-match'] === cached.etag) {
      return res.status(304).end();
    }

    // Optional pagination while preserving totalCount & pendingCount aggregates
    const pageRaw = Number(req.query.page);
    const limitRaw = Number(req.query.limit);
    if (Number.isFinite(pageRaw) && pageRaw >= 1 && Number.isFinite(limitRaw) && limitRaw > 0) {
      const limit = Math.min(200, Math.max(10, Math.floor(limitRaw)));
      const total = cached.value.data.length;
      const totalPages = Math.max(1, Math.ceil(total / limit));
      const page = Math.min(totalPages, Math.floor(pageRaw));
      const start = (page - 1) * limit;
      return res.json({
        success: true,
        data: cached.value.data.slice(start, start + limit),
        totalCount: cached.value.totalCount,
        pendingCount: cached.value.pendingCount,
        pagination: { page, limit, total, totalPages, hasMore: page < totalPages },
        ...getDbResponseMeta(),
      });
    }

    res.json({
      success: true,
      data: cached.value.data,
      totalCount: cached.value.totalCount,
      pendingCount: cached.value.pendingCount,
      ...getDbResponseMeta(),
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.post('/api/transfers', requireBranchAccess, async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const body = req.body || {};
    if (!body.fromBranchId || !body.toBranchId || !body.date || !Array.isArray(body.items) || body.items.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'fromBranchId, toBranchId, date, and non-empty items array are required',
      });
    }
    if (!isBranchAllowed(req.branchAccess, body.fromBranchId)) {
      return res.status(403).json({ success: false, error: 'Access denied for sending from this branch' });
    }
    const transferCategory = body.category || 'battery';
    if (!isCategoryAllowed(req.branchAccess, transferCategory)) {
      return res.status(403).json({ success: false, error: `Access denied: your account cannot send ${transferCategory} stock transfers` });
    }
    const result = await createBranchTransfer(body, req.branchAccess?.loginId);
    const dbMeta = getDbResponseMeta();
    const remoteRequired = isStrictRemoteRequired();
    const filteredTransfers = result.transfers.filter(
      (t) =>
        (isBranchAllowed(req.branchAccess, t.fromBranchId) ||
          isBranchAllowed(req.branchAccess, t.toBranchId)) &&
        isCategoryAllowed(req.branchAccess, t.category || 'battery')
    );
    if (remoteRequired && !result.persistedToRemote) {
      return res.status(503).json({
        success: false,
        data: result.created,
        transfers: filteredTransfers,
        ...dbMeta,
        persistedToRemote: false,
        error: result.remoteError || 'Transaction aborted — remote database write failed (not queued).',
      });
    }
    broadcastRealtime('TRANSFERS_UPDATED', result.transfers, [body.fromBranchId, body.toBranchId]);
    res.json({
      success: true,
      data: result.created,
      transfers: filteredTransfers,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
      remoteError: result.remoteError,
    });
  } catch (err: any) {
    const statusCode = err?.statusCode === 503 ? 503 : err?.statusCode === 409 ? 409 : 400;
    res.status(statusCode).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.post('/api/transfers/receive', requireBranchAccess, async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const { selections, receivedBy, receivedItemsMeta, receivingDate, atomicCommit } = req.body || {};
    if (!Array.isArray(selections) || selections.length === 0) {
      return res.status(400).json({ success: false, error: 'selections array is required' });
    }
    const existingTransfers = await getBranchTransfers();
    for (const sel of selections) {
      const trf = existingTransfers.find((t) => t.id === sel.transferId);
      if (trf && !isBranchAllowed(req.branchAccess, trf.toBranchId)) {
        return res.status(403).json({ success: false, error: 'Only the receiving branch or master can accept this transfer' });
      }
      if (trf && !isCategoryAllowed(req.branchAccess, trf.category || 'battery')) {
        return res.status(403).json({ success: false, error: `Access denied for receiving ${trf.category || 'battery'} stock` });
      }
    }
    if (atomicCommit && typeof atomicCommit === 'object') {
      const acCat = atomicCommit.category as StockCategoryId;
      const acBranch =
        acCat === 'chassis' || acCat === 'motor' || acCat === 'controller'
          ? FACTORY_BRANCH_ID
          : atomicCommit.record?.branchId || DEFAULT_BRANCH_ID;
      if (!ALL_FACTORY_CATEGORIES.includes(acCat) || !isCategoryAllowed(req.branchAccess, acCat) || !isBranchAllowed(req.branchAccess, acBranch)) {
        return res.status(403).json({ success: false, error: 'Access denied for atomic receive commit.' });
      }
    }

    const result = await receiveBranchTransfersWithAtomicCommitServer(
      selections,
      receivedBy,
      req.branchAccess?.loginId,
      Array.isArray(receivedItemsMeta) ? receivedItemsMeta : undefined,
      {
        ...(receivingDate ? { receivingDate: String(receivingDate) } : {}),
        ...(atomicCommit && typeof atomicCommit === 'object' ? { atomicCommit } : {}),
      }
    );
    const dbMeta = getDbResponseMeta();
    const remoteRequired = isStrictRemoteRequired();
    const filteredTransfers = result.transfers.filter(
      (t) =>
        (isBranchAllowed(req.branchAccess, t.fromBranchId) ||
          isBranchAllowed(req.branchAccess, t.toBranchId)) &&
        isCategoryAllowed(req.branchAccess, t.category || 'battery')
    );
    if (remoteRequired && !result.persistedToRemote) {
      return res.status(503).json({
        success: false,
        data: filteredTransfers,
        newlyReceived: result.newlyReceived,
        ...dbMeta,
        persistedToRemote: false,
        error: result.remoteError || 'Transaction aborted — remote database write failed (not queued).',
      });
    }
    if (result.alreadyReceived || result.newlyReceived.length === 0) {
      return res.status(409).json({
        success: false,
        alreadyReceived: true,
        data: filteredTransfers,
        newlyReceived: result.newlyReceived,
        ...dbMeta,
        persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
        error: 'Transfer item(s) have already been received and cannot be inwarded twice.',
      });
    }
    const affectedBranches = Array.from(
      new Set(
        result.newlyReceived.flatMap((n) => [n.transfer.fromBranchId, n.transfer.toBranchId])
      )
    );
    broadcastRealtime('TRANSFERS_UPDATED', result.transfers, affectedBranches);
    if (result.atomicResult) {
      const acCat = (atomicCommit?.category || 'battery') as StockCategoryId;
      const acBranch =
        acCat === 'chassis' || acCat === 'motor' || acCat === 'controller'
          ? FACTORY_BRANCH_ID
          : result.atomicResult.record?.branchId || DEFAULT_BRANCH_ID;
      const recEventPrefix = acCat === 'battery' ? 'RECORD' : `${acCat.toUpperCase()}_RECORD`;
      const serEventPrefix = acCat === 'battery' ? 'SERIAL' : `${acCat.toUpperCase()}_SERIAL`;
      result.atomicResult.updatedRecords.forEach((rec: any) => {
        broadcastRealtime(`${recEventPrefix}_UPDATED`, rec, [rec?.branchId || acBranch]);
      });
      if (result.atomicResult.savedSerials.length > 0) {
        broadcastRealtime(`${serEventPrefix}_BULK_UPDATED`, result.atomicResult.savedSerials, [acBranch]);
      }
    }
    if (result.boxTransferHandledServerSide) {
      invalidateCacheTags(['charger_boxes']);
      broadcastRealtime('CHARGER_BOXES_UPDATED', { boxes: result.updatedChargerBoxes }, affectedBranches);
      Object.values(result.updatedChargerLedgers || {}).forEach((ledger) => {
        broadcastRealtime('CHARGER_RECORD_UPDATED', ledger, [ledger.branchId || DEFAULT_BRANCH_ID]);
      });
      if (result.updatedChargerSerials) {
        const touchedSerials = result.newlyReceived
          .flatMap((nr) => nr.items.flatMap((it) => it.serialNos || []))
          .map((sn) => result.updatedChargerSerials![sn.trim().toUpperCase()])
          .filter(Boolean);
        broadcastRealtime('CHARGER_SERIALS_BULK_UPDATED', touchedSerials, affectedBranches);
      }
    }
    res.json({
      success: true,
      data: filteredTransfers,
      newlyReceived: result.newlyReceived,
      alreadyReceived: false,
      boxTransferHandledServerSide: Boolean(result.boxTransferHandledServerSide),
      updatedChargerBoxes: result.updatedChargerBoxes,
      updatedChargerLedgers: result.updatedChargerLedgers,
      updatedChargerSerials: result.updatedChargerSerials,
      ...(result.atomicResult
        ? {
            atomicResult: {
              record: result.atomicResult.record,
              updatedRecords: result.atomicResult.updatedRecords,
              savedSerials: result.atomicResult.savedSerials,
            },
          }
        : {}),
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
      remoteError: result.remoteError,
    });
  } catch (err: any) {
    const statusCode = err?.statusCode === 503 ? 503 : err?.statusCode === 409 ? 409 : 400;
    res.status(statusCode).json({
      success: false,
      alreadyReceived: statusCode === 409,
      ...getDbResponseMeta(),
      error: err.message,
    });
  }
});

app.post('/api/transfers/discard', requireBranchAccess, async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const { selections, discardedBy, reason } = req.body || {};
    if (!Array.isArray(selections) || selections.length === 0) {
      return res.status(400).json({ success: false, error: 'selections array is required' });
    }
    const existingTransfers = await getBranchTransfers();
    for (const sel of selections) {
      const trf = existingTransfers.find((t) => t.id === sel.transferId);
      if (trf && !isBranchAllowed(req.branchAccess, trf.toBranchId)) {
        return res.status(403).json({ success: false, error: 'Only the receiving branch or master can discard this transfer' });
      }
      if (trf && !isCategoryAllowed(req.branchAccess, trf.category || 'battery')) {
        return res.status(403).json({ success: false, error: `Access denied for discarding ${trf.category || 'battery'} stock` });
      }
    }
    const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 300) : '';
    const result = await discardBranchTransfers(selections, discardedBy, cleanReason, req.branchAccess?.loginId);
    const dbMeta = getDbResponseMeta();
    const remoteRequired = isStrictRemoteRequired();
    const filteredTransfers = result.transfers.filter(
      (t) =>
        (isBranchAllowed(req.branchAccess, t.fromBranchId) ||
          isBranchAllowed(req.branchAccess, t.toBranchId)) &&
        isCategoryAllowed(req.branchAccess, t.category || 'battery')
    );
    if (remoteRequired && !result.persistedToRemote) {
      return res.status(503).json({
        success: false,
        data: filteredTransfers,
        createdReturns: result.createdReturns,
        ...dbMeta,
        persistedToRemote: false,
        error: result.remoteError || 'Transaction aborted — remote database write failed (not queued).',
      });
    }
    const affectedBranches = Array.from(
      new Set([
        ...result.discardedSources.flatMap((d) => [d.transfer.fromBranchId, d.transfer.toBranchId]),
        ...result.createdReturns.flatMap((r) => [r.fromBranchId, r.toBranchId]),
      ])
    );
    broadcastRealtime('TRANSFERS_UPDATED', result.transfers, affectedBranches);
    if (result.boxTransferRejectedServerSide) {
      invalidateCacheTags(['charger_boxes']);
      broadcastRealtime('CHARGER_BOXES_UPDATED', { boxes: result.updatedChargerBoxes }, affectedBranches);
      Object.values(result.updatedChargerLedgers || {}).forEach((ledger) => {
        broadcastRealtime('CHARGER_RECORD_UPDATED', ledger, [ledger.branchId || DEFAULT_BRANCH_ID]);
      });
      if (result.updatedChargerSerials) {
        const touchedSerials = result.discardedSources
          .flatMap((ds) => ds.items.flatMap((it) => it.serialNos || []))
          .map((sn) => result.updatedChargerSerials![sn.trim().toUpperCase()])
          .filter(Boolean);
        broadcastRealtime('CHARGER_SERIALS_BULK_UPDATED', touchedSerials, affectedBranches);
      }
    }
    res.json({
      success: true,
      data: filteredTransfers,
      createdReturns: result.createdReturns,
      discardedSources: result.discardedSources,
      boxTransferRejectedServerSide: Boolean(result.boxTransferRejectedServerSide),
      updatedChargerBoxes: result.updatedChargerBoxes,
      updatedChargerLedgers: result.updatedChargerLedgers,
      updatedChargerSerials: result.updatedChargerSerials,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
      remoteError: result.remoteError,
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 400).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.delete('/api/transfers/:id', requireBranchAccess, async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const transferId = typeof req.params.id === 'string' ? req.params.id.trim() : '';
    if (!transferId) {
      return res.status(400).json({ success: false, error: 'Transfer ID is required' });
    }
    const access = req.branchAccess!;
    // Execute existence, verified auth/branch/category scope, lifecycle, box, discard-return,
    // and associated-ledger safety checks atomically inside the meta:branch_transfers lock.
    const delRes = await deleteBranchTransfer(transferId, {
      actor: {
        loginId: access.loginId,
        role: access.role,
        allowedBranchIds: access.allowedBranchIds,
        allowedCategories: access.allowedCategories,
      },
      requireExisting: true,
    });
    const dbMeta = getDbResponseMeta();
    if (isStrictRemoteRequired() && !delRes.persistedToRemote) {
      return res.status(503).json({
        success: false,
        ...dbMeta,
        persistedToRemote: false,
        error: delRes.remoteError || 'Remote database delete failed',
      });
    }
    if (delRes.deleted) {
      invalidateCacheTags(['transfers']);
      broadcastRealtime('TRANSFERS_UPDATED', delRes.transfers, [
        delRes.deleted.fromBranchId,
        delRes.deleted.toBranchId,
      ]);
    }
    const filteredTransfers = delRes.transfers.filter(
      (t) =>
        (isBranchAllowed(access, t.fromBranchId) || isBranchAllowed(access, t.toBranchId)) &&
        isCategoryAllowed(access, t.category || 'battery')
    );
    res.json({
      success: true,
      data: filteredTransfers,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : delRes.persistedToRemote,
      remoteError: delRes.remoteError,
    });
  } catch (err: any) {
    const status =
      typeof err?.statusCode === 'number' && [400, 403, 404, 409, 503].includes(err.statusCode)
        ? err.statusCode
        : 500;
    res.status(status).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

// Permanent Codebase & Disk + Cloud Space Backup Sync (Admin Only)
app.post('/api/backup-permanent', requireAdmin, async (req, res) => {
  try {
    const { records, serials } = req.body || {};
    const result = await backupPermanentCodebase(records, serials);
    const dbMeta = getDbResponseMeta();
    if (isStrictRemoteRequired() && !result.persistedToRemote) {
      return res.status(503).json({
        ...result,
        success: false,
        ...dbMeta,
        persistedToRemote: false,
        error: 'Remote Supabase/PostgreSQL database backup failed',
      });
    }
    const cloudSpace = await triggerCloudSpaceBackupNow(
      undefined,
      undefined,
      'permanent_sync',
      { archiveVersioned: true }
    );
    broadcastRealtime('PERMANENT_SYNC_COMPLETE', result);
    res.json({
      ...result,
      cloudSpace,
      ...dbMeta,
      persistedToRemote: dbMeta.storage === 'local_file' ? false : result.persistedToRemote,
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

// Cloudinary Cloud Space Backup & Snapshot Restore Routes
app.get('/api/cloud/cloudinary/status', requireAdmin, (req, res) => {
  res.json({
    success: true,
    ...getCloudinaryStatus(),
  });
});

app.get('/api/cloud/cloudinary/backups', requireAdmin, async (req, res) => {
  try {
    const list = await listCloudSpaceBackups();
    res.json({
      success: true,
      ...list,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/cloud/cloudinary/backup', requireAdmin, async (req, res) => {
  try {
    const { records, serials, reason } = req.body || {};
    const result = await triggerCloudSpaceBackupNow(
      records,
      serials,
      typeof reason === 'string' && reason.trim() ? reason.trim() : 'manual_ui',
      { archiveVersioned: true }
    );
    await logAudit('ADMIN_CLOUD_BACKUP', {
      reason: typeof reason === 'string' ? reason : 'manual_ui',
      uploadedToCloudinary: result.uploadedToCloudinary,
      timestamp: new Date().toISOString(),
    });
    const dbMeta = getDbResponseMeta();
    res.json({
      ...result,
      ...dbMeta,
      persistedToRemote: dbMeta.storage !== 'local_file',
      cloudinaryStatus: getCloudinaryStatus(),
    });
  } catch (err: any) {
    res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({ success: false, ...getDbResponseMeta(), error: err.message });
  }
});

app.post('/api/cloud/cloudinary/restore', requireAdmin, async (req, res) => {
  try {
    const { source, secureUrl, fileName, dryRun, mode } = req.body || {};
    if (source !== 'cloudinary' && source !== 'local_disk') {
      return res.status(400).json({ success: false, error: 'Valid source (cloudinary or local_disk) is required' });
    }
    if (mode !== undefined && mode !== 'merge' && mode !== 'replace') {
      return res.status(400).json({ success: false, error: 'Valid mode (merge or replace) is required' });
    }
    const restoreMode: 'merge' | 'replace' = mode === 'replace' ? 'replace' : 'merge';
    // Never trust caller-supplied checksums — always verify against the stored backup manifest.
    const snapshot = await readCloudSpaceSnapshot({
      source,
      secureUrl,
      fileName,
      requireChecksum: true,
      allowLegacyWithoutManifest: false,
    });
    const restored = await restoreFullDatabaseSnapshot(snapshot, {
      dryRun: Boolean(dryRun),
      mode: restoreMode,
    });
    if (!dryRun && restored.success) {
      await logAudit('ADMIN_SNAPSHOT_RESTORE', {
        source,
        mode: restoreMode,
        atomicity: restored.atomicity,
        fileName: typeof fileName === 'string' && fileName.trim() ? fileName.trim().slice(0, 120) : 'snapshot',
        restoredRecords: restored.restoredRecords,
        restoredSerials: restored.restoredSerials,
        safetyBackupCreated: restored.safetyBackupCreated,
        safetyBackupVerified: restored.safetyBackupVerified,
        timestamp: new Date().toISOString(),
      });
      broadcastRealtime('PERMANENT_SYNC_COMPLETE', restored);
    }
    res.json({
      ...restored,
      source,
    });
  } catch (err: any) {
    const code = Number(err?.statusCode);
    const status = code === 400 || code === 404 || code === 409 || code === 503 ? code : 500;
    const rawMsg = typeof err?.message === 'string' ? err.message : 'Restore failed';
    const safeMsg = status === 500 ? 'Database restore failed unexpectedly' : rawMsg.replace(/(?:\/[A-Za-z0-9._-]+){2,}/g, '[path]');
    res.status(status).json({ success: false, error: safeMsg });
  }
});

// Preview affected record counts before any factory reset (Admin Only, Read-Only)
app.get('/api/system/factory-reset/preview', requireAdmin, async (req, res) => {
  try {
    const rawScope = String(req.query.scope || 'all').trim();
    const scope: 'all' | 'branch' | 'category' =
      rawScope === 'branch' || rawScope === 'category' ? rawScope : 'all';
    const branchId = typeof req.query.branchId === 'string' ? req.query.branchId.trim() : undefined;
    const category =
      typeof req.query.category === 'string' &&
      ALL_FACTORY_CATEGORIES.includes(req.query.category.trim() as StockCategoryId)
        ? (req.query.category.trim() as StockCategoryId)
        : undefined;
    const preview = await previewFactoryResetCounts({ scope, branchId, category });
    res.json({ success: true, preview });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || 'Failed to compute reset preview' });
  }
});

// Factory Reset All Stock Data, Serials, Transfers, History & Cloud Space (Admin Only)
app.post('/api/system/factory-reset', requireAdmin, async (req, res) => {
  try {
    const { confirmed, confirmationPhrase } = req.body || {};
    const result = await factoryResetAllData({
      confirmed: confirmed === true,
      confirmationPhrase: typeof confirmationPhrase === 'string' ? confirmationPhrase : '',
    });
    broadcastRealtime('FACTORY_RESET', {
      resetEpoch: result.resetEpoch,
      todayIST: result.todayIST,
    });
    res.json(result);
  } catch (err: any) {
    const code = Number(err?.statusCode);
    res.status(code === 400 || code === 409 || code === 503 ? code : 500).json({
      success: false,
      error: err.message,
    });
  }
});

// Factory Reset Specific Branch Only (Admin Only)
app.post('/api/system/factory-reset/branch', requireAdmin, async (req, res) => {
  try {
    const { branchId, confirmed, confirmationPhrase } = req.body || {};
    if (typeof branchId !== 'string' || !branchId.trim()) {
      return res.status(400).json({ success: false, error: 'Valid branchId is required' });
    }
    const result = await factoryResetBranchData(branchId.trim(), {
      confirmed: confirmed === true,
      confirmationPhrase: typeof confirmationPhrase === 'string' ? confirmationPhrase : '',
    });
    broadcastRealtime('FACTORY_RESET', {
      scope: 'branch',
      branchId: result.branchId,
      resetEpoch: result.resetEpoch,
      todayIST: result.todayIST,
      summary: result.summary,
    });
    res.json(result);
  } catch (err: any) {
    const code = Number(err?.statusCode);
    res.status(code === 409 || code === 503 ? code : 400).json({ success: false, error: err.message });
  }
});

// Factory Reset Specific Item Stock Category Only (Admin Only)
app.post('/api/system/factory-reset/category', requireAdmin, async (req, res) => {
  try {
    const { category, confirmed, confirmationPhrase } = req.body || {};
    if (typeof category !== 'string' || !category.trim()) {
      return res.status(400).json({ success: false, error: 'Valid item stock category is required' });
    }
    const result = await factoryResetCategoryData(category.trim() as StockCategoryId, {
      confirmed: confirmed === true,
      confirmationPhrase: typeof confirmationPhrase === 'string' ? confirmationPhrase : '',
    });
    broadcastRealtime('FACTORY_RESET', {
      scope: 'category',
      category: result.category,
      resetEpoch: result.resetEpoch,
      todayIST: result.todayIST,
      summary: result.summary,
    });
    res.json(result);
  } catch (err: any) {
    const code = Number(err?.statusCode);
    res.status(code === 409 || code === 503 ? code : 400).json({ success: false, error: err.message });
  }
});

app.get('/api/cloud/snapshot/export', requireAdmin, async (req, res) => {
  try {
    const snapshot = await exportFullDatabaseSnapshot('download');
    await logAudit('ADMIN_SNAPSHOT_EXPORT', { timestamp: new Date().toISOString() });
    res.setHeader('Content-Type', 'application/json');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="battery-stock-backup-${new Date().toISOString().slice(0, 10)}.json"`
    );
    res.send(JSON.stringify(snapshot, null, 2));
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/cloud/excel/export', requireAdmin, async (req, res) => {
  try {
    const excelBuffer = await exportFullDatabaseExcelBuffer();
    await logAudit('ADMIN_EXCEL_QUANTITY_EXPORT', { timestamp: new Date().toISOString() });
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="Battery_Quantity_Stock_${new Date().toISOString().slice(0, 10)}.xlsx"`
    );
    res.send(excelBuffer);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/cloud/excel/serials/export', requireAdmin, async (req, res) => {
  try {
    const excelBuffer = await exportFullSerialHistoryExcelBuffer();
    await logAudit('ADMIN_EXCEL_SERIALS_EXPORT', { timestamp: new Date().toISOString() });
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="Battery_Serials_And_History_${new Date().toISOString().slice(0, 10)}.xlsx"`
    );
    res.send(excelBuffer);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/cloud/pdf/export', requireAdmin, async (req, res) => {
  try {
    const pdfBuffer = await exportFullDatabasePdfBuffer();
    await logAudit('ADMIN_PDF_EXPORT', { timestamp: new Date().toISOString() });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="Stock_Inventory_Report_${new Date().toISOString().slice(0, 10)}.pdf"`
    );
    res.send(pdfBuffer);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Date-Scoped Branch / Combined Stock PDF Report (Quantities + Date Movements + All Serials)
app.get('/api/reports/date-pdf', requireBranchAccess, async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const access = req.branchAccess!;
    const rawDate = typeof req.query.date === 'string' ? req.query.date.trim() : '';
    let reportDate = '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
      const [y, m, d] = rawDate.split('-');
      reportDate = `${d}-${m}-${y}`;
    } else if (/^\d{2}-\d{2}-\d{4}$/.test(rawDate)) {
      reportDate = rawDate;
    } else {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(new Date());
      const y = parts.find((p) => p.type === 'year')?.value || '2026';
      const m = parts.find((p) => p.type === 'month')?.value || '01';
      const d = parts.find((p) => p.type === 'day')?.value || '01';
      reportDate = `${d}-${m}-${y}`;
    }

    const scope: 'combined' | 'branch' =
      String(req.query.scope || '').toLowerCase() === 'branch' ? 'branch' : 'combined';
    const requestedBranchId =
      typeof req.query.branchId === 'string' ? req.query.branchId.trim() : '';

    const allowedBranchIds =
      access.role === 'master'
        ? BRANCHES.map((b) => b.id)
        : access.allowedBranchIds || [];

    if (scope === 'branch') {
      if (!requestedBranchId) {
        return res.status(400).json({ success: false, error: 'branchId is required for branch PDF report.' });
      }
      if (!allowedBranchIds.includes(requestedBranchId)) {
        return res.status(403).json({ success: false, error: 'Access denied for selected branch.' });
      }
    }

    const sessionCats =
      access.role === 'master'
        ? [...ALL_FACTORY_CATEGORIES]
        : (access.allowedCategories || [...ALL_STOCK_CATEGORIES]);
    const requestedCatsRaw =
      typeof req.query.categories === 'string' ? req.query.categories.trim() : '';
    const allowedCategories = requestedCatsRaw
      ? requestedCatsRaw
          .split(',')
          .map((c) => c.trim() as StockCategoryId)
          .filter((c) => sessionCats.includes(c))
      : sessionCats;

    const effectiveCats = allowedCategories.length > 0 ? allowedCategories : sessionCats;

    const pdfBuffer = await exportDateScopedPdfBuffer({
      reportDate,
      scope,
      branchId: scope === 'branch' ? requestedBranchId : undefined,
      allowedBranchIds,
      allowedCategories: effectiveCats,
    });

    await logAudit('DATE_PDF_EXPORT', {
      reportDate,
      scope,
      branchId: scope === 'branch' ? requestedBranchId : 'combined',
      performedBy: access.loginId || 'system',
      timestamp: new Date().toISOString(),
    });

    const branchLabel =
      scope === 'branch'
        ? (BRANCHES.find((b) => b.id === requestedBranchId)?.shortName || requestedBranchId).replace(/[^a-z0-9]+/gi, '_')
        : 'Combined_All_Branches';
    const fileName = `${branchLabel}_Stock_Report_${reportDate}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(pdfBuffer);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || 'Failed to generate date PDF report' });
  }
});

// Automated WhatsApp Dispatch & Audit Log
app.post('/api/whatsapp/dispatch', requireBranchAccess, async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const { date, recipients, message, imageDataUrl, category } = req.body || {};
    const requestedCategory: StockCategoryId = normalizeCategoryId(category);
    if (!isCategoryAllowed(req.branchAccess, requestedCategory)) {
      return res.status(403).json({
        success: false,
        error: `Access denied: your account does not have permission for ${requestedCategory} stock.`,
      });
    }

    await logAudit('WHATSAPP_DISPATCH', {
      date: typeof date === 'string' ? date.slice(0, 32) : undefined,
      category: requestedCategory,
      recipientsCount: Array.isArray(recipients) ? recipients.length : 0,
      performedBy: req.branchAccess?.loginId || 'system',
      timestamp: new Date().toISOString(),
    });

    // If user configured a WhatsApp Business API webhook or Cloud token in environment
    if (process.env.WHATSAPP_API_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID) {
      console.log('[Server] Dispatching via official WhatsApp Cloud API...');
      // Future expansion: call WhatsApp graph API
    }

    res.json({
      success: true,
      message: 'Dispatch logged and recorded to database',
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Battery, Charger, Vehicle & Factory Component Barcode & Serial OCR via Gemini Vision
app.post('/api/scan-barcode-ocr', requireBranchAccess, ocrRateLimiter, async (req: express.Request & { branchAccess?: BranchAccessContext }, res) => {
  try {
    const { imageBase64, mimeType = 'image/jpeg', category, modelHint } = req.body || {};
    const scanCategory: StockCategoryId = normalizeCategoryId(category);
    if (!isCategoryAllowed(req.branchAccess, scanCategory)) {
      return res.status(403).json({
        success: false,
        error: `Access denied: your account does not have permission for ${scanCategory} stock.`,
      });
    }
    if (!imageBase64 || typeof imageBase64 !== 'string') {
      return res.status(400).json({ success: false, error: 'No image data provided.' });
    }

    const cleanBase64 = imageBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
    if (!cleanBase64) {
      return res.status(400).json({ success: false, error: 'Invalid image payload.' });
    }
    // Guard against oversized uncompressed images (~3 MB binary / ~4 MB base64)
    if (cleanBase64.length > 4 * 1024 * 1024) {
      return res.status(413).json({
        success: false,
        error: 'Image is too large for OCR. Please capture or upload a smaller photo.',
      });
    }
    recordGeminiOcrRequest(cleanBase64.length);

    const apiKey = (
      process.env.GEMINI_API_KEY ||
      process.env.GOOGLE_API_KEY ||
      process.env.API_KEY ||
      ''
    ).trim();
    if (!apiKey) {
      return res.status(503).json({
        success: false,
        error: 'AI text OCR requires GEMINI_API_KEY in Settings > Secrets (barcode/QR photos still scan locally).',
      });
    }

    const { GoogleGenAI, ThinkingLevel, Type } = await import('@google/genai');
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    const modelHintLine =
      typeof modelHint === 'string' && modelHint.trim()
        ? `Expected stock model context: ${modelHint.trim()}.`
        : '';

    const ocrPrompt =
      scanCategory === 'charger'
        ? `You are an expert industrial EV charger inventory scanner reading serial numbers from photos.
${modelHintLine}
Carefully inspect every sticker, barcode, QR code, laser-etched text, or printed label in this EV charger photo.
Extract:
1. "serialNos": Array of every unique Charger Serial Number visible in the image (e.g. strings labeled S/N, SN, Serial No, Sr No, codes printed beneath barcodes/QR codes like CHG-48V3AH-001, CHG483009, EVCHG109, or numeric barcode strings). Do NOT treat bare voltage/amp specifications alone (such as "48V 3AH", "60V 3AH") or generic brand words ("Made in India") as serial numbers unless they are part of an actual serial code.
2. "serialNo": The extracted serial numbers joined by ", " (or empty string if none is readable).
3. "model": Detected charger specification/model if visible (e.g. "48V 3AH", "48V 6AH", "60V 3AH", "67V 6AH", "69V 6AH", "72V 3AH"), else empty string.
4. "batchNo": Any batch or MFD date code if visible, else empty string.
5. "confidence": "high", "medium", or "low".
6. "rawText": Brief verbatim text read from the label.`
        : scanCategory === 'vehicle' || scanCategory === 'chassis' || scanCategory === 'motor' || scanCategory === 'controller'
        ? `You are an expert EV factory inventory scanner reading ${scanCategory === 'chassis' ? 'chassis / frame / VIN numbers' : scanCategory === 'motor' ? 'EV motor numbers' : scanCategory === 'controller' ? 'motor controller serial numbers' : 'chassis numbers, VINs, motor numbers, and vehicle serials'} from photos.
${modelHintLine}
Carefully inspect every metal plate, sticker, barcode, QR code, laser-etched text, stamped frame code, or printed label in this photo.
Extract:
1. "serialNos": Array of every unique ${scanCategory.toUpperCase()} Number / Serial visible in the image (e.g. strings labeled VIN, Chassis No, Frame No, Motor No, Controller No, S/N, SN, Serial No, codes printed beneath barcodes/QR codes). Do NOT treat bare model/colour words alone (such as "Vista", "Glider", "Classic", "Phantom", "Pulse", "Red", "Black") as serial numbers unless they are part of an actual serial code.
2. "serialNo": The extracted serial numbers joined by ", " (or empty string if none is readable).
3. "model": Detected EV model if visible (e.g. "Vista", "Glider", "Classic", "Phantom", "Pulse"), else empty string.
4. "batchNo": Detected colour or batch code if visible (e.g. "Red", "Black", "Grey", "White", "Green", "Blue", "Purple", "Cream"), else empty string.
5. "confidence": "high", "medium", or "low".
6. "rawText": Brief verbatim text read from the label.`
        : `You are an expert industrial EV/automotive battery inventory scanner reading serial numbers from photos.
${modelHintLine}
Carefully inspect every sticker, barcode, QR code, laser-etched text, heat-stamped code, or printed label in this battery photo.
Extract:
1. "serialNos": Array of every unique Battery Serial Number visible in the image (e.g. strings labeled S/N, SN, Serial No, Sr No, codes printed beneath barcodes/QR codes like BAT-6024-001, 6024-FLAT-009, AM1234567, EX9928374, or numeric barcode strings). Do NOT treat bare size/voltage labels alone (such as "60V 24Ah", "48V 24Ah") or generic brand/warning text as serial numbers unless they are part of an actual serial code.
2. "serialNo": The extracted serial numbers joined by ", " (or empty string if none is readable).
3. "model": Detected battery model/specification if visible (e.g. "60x24 OLD", "60x24 FLAT", "60x30", "48x24", "72x30"), else empty string.
4. "batchNo": Any batch or MFD date code if visible, else empty string.
5. "confidence": "high", "medium", or "low".
6. "rawText": Brief verbatim text read from the label.`;

    const imagePart = {
      inlineData: {
        mimeType: typeof mimeType === 'string' && mimeType.startsWith('image/') ? mimeType : 'image/jpeg',
        data: cleanBase64,
      },
    };
    const textPart = {
      text: ocrPrompt,
    };

    const responseSchema = {
      type: Type.OBJECT,
      properties: {
        serialNos: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'All extracted serial numbers in reading order.',
        },
        serialNo: {
          type: Type.STRING,
          description: 'Comma-separated serial numbers extracted from the photo, or empty string.',
        },
        model: {
          type: Type.STRING,
          description: 'Detected battery or charger model/spec if visible, or empty string.',
        },
        batchNo: {
          type: Type.STRING,
          description: 'Detected batch or MFD code if visible, or empty string.',
        },
        confidence: {
          type: Type.STRING,
          description: 'Confidence level: high, medium, or low.',
        },
        rawText: {
          type: Type.STRING,
          description: 'Short summary of label text read from the photo.',
        },
      },
    };

    const extractErrorInfo = (err: any): { status: number; message: string; isTransient: boolean } => {
      let status = Number(err?.status || err?.code || err?.error?.code || 0);
      let message = String(err?.error?.message || err?.message || 'Gemini OCR request failed');
      if (message.trim().startsWith('{')) {
        try {
          const parsedErr = JSON.parse(message);
          const nested = parsedErr?.error || parsedErr;
          if (nested?.code && !status) status = Number(nested.code) || 0;
          if (nested?.message) message = String(nested.message);
        } catch {
          // Keep original string if not valid JSON
        }
      }
      const isTransient =
        status === 503 ||
        status === 500 ||
        status === 429 ||
        /UNAVAILABLE|high demand|overloaded|temporar|timeout|ECONNRESET|RESOURCE_EXHAUSTED/i.test(
          `${message} ${err?.status || ''}`
        );
      return { status, message, isTransient };
    };

    // Max 2 attempts using current supported Gemini models (primary hydrogen low-thinking + 3.5-flash-lite fallback)
    const ocrAttempts: Array<{ model: string; useLowThinking: boolean; delayBeforeMs: number }> = [
      { model: 'gemini-4-hydrogen', useLowThinking: true, delayBeforeMs: 0 },
      { model: 'gemini-3.5-flash-lite', useLowThinking: false, delayBeforeMs: 350 },
    ];

    let response: any = null;
    let usedEngine = 'gemini-4-hydrogen';
    let lastErrInfo: { status: number; message: string; isTransient: boolean } | null = null;

    for (let i = 0; i < ocrAttempts.length; i++) {
      const attempt = ocrAttempts[i];
      if (i > 0) {
        recordGeminiOcrRetry();
        if (attempt.delayBeforeMs > 0) {
          await new Promise((r) => setTimeout(r, attempt.delayBeforeMs));
        }
      }
      try {
        response = await ai.models.generateContent({
          model: attempt.model,
          contents: { parts: [imagePart, textPart] },
          config: {
            responseMimeType: 'application/json',
            responseSchema,
            ...(attempt.useLowThinking
              ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
              : {}),
          },
        });
        usedEngine = attempt.model;
        lastErrInfo = null;
        break;
      } catch (err: any) {
        recordGeminiOcrError();
        lastErrInfo = extractErrorInfo(err);
        if (!lastErrInfo.isTransient) {
          break;
        }
        console.warn(
          `[Server] OCR attempt ${i + 1} (${attempt.model}) transient error (${lastErrInfo.status}): ${lastErrInfo.message}`
        );
      }
    }

    if (lastErrInfo || !response) {
      const status = lastErrInfo?.status || 502;
      const rawMsg = lastErrInfo?.message || 'Gemini OCR request failed';
      let friendlyError = rawMsg;
      if (status === 403 || /PERMISSION_DENIED/i.test(rawMsg)) {
        friendlyError = 'Gemini API permission denied. Please check GEMINI_API_KEY in Settings > Secrets.';
      } else if (status === 400 || /API_KEY_INVALID/i.test(rawMsg)) {
        friendlyError = 'Gemini API key is invalid or request was rejected. Please check Settings > Secrets.';
      } else if (status === 429 || /RESOURCE_EXHAUSTED/i.test(rawMsg)) {
        friendlyError = 'Gemini API rate limit or quota reached. Please wait a moment and tap Retry.';
      } else if (status === 503 || /UNAVAILABLE|high demand|overloaded/i.test(rawMsg)) {
        friendlyError = 'AI vision servers are temporarily busy. Please tap "Retry AI Read" in a few seconds.';
      } else if (status === 404 || /NOT_FOUND/i.test(rawMsg)) {
        friendlyError = 'Requested Gemini vision model was not found.';
      }
      const httpStatus = status >= 400 && status < 600 ? status : 502;
      return res.status(httpStatus).json({ success: false, error: friendlyError });
    }

    const rawTextResponse = (response.text ?? '').trim();
    let parsed: Record<string, any> | null = null;
    try {
      parsed = JSON.parse(rawTextResponse);
    } catch {
      const jsonMatch = rawTextResponse.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        try {
          parsed = JSON.parse(jsonMatch[0]);
        } catch {
          parsed = null;
        }
      }
    }

    const collectedSerials: string[] = [];
    const seen = new Set<string>();
    const pushSerial = (val: unknown) => {
      if (typeof val !== 'string') return;
      val
        .split(/[\n,;]+/)
        .map((part) => part.trim().replace(/^["'`]+|["'`]+$/g, '').toUpperCase())
        .filter((part) => part.length >= 3)
        .forEach((clean) => {
          if (!seen.has(clean)) {
            seen.add(clean);
            collectedSerials.push(clean);
          }
        });
    };

    if (parsed) {
      if (Array.isArray(parsed.serialNos)) {
        parsed.serialNos.forEach(pushSerial);
      }
      if (typeof parsed.serialNo === 'string') {
        pushSerial(parsed.serialNo);
      }
    } else if (rawTextResponse) {
      const regexMatches = rawTextResponse.match(
        /\b(?:(?:BAT|CHG|VEH|CHS|MTR|CTL)-[A-Z0-9-]+|[A-Z0-9]{2,8}[-/][A-Z0-9]{2,8}(?:[-/][A-Z0-9]+)*|[A-Z]{1,4}\d{5,14}|\d{7,18})\b/gi
      );
      regexMatches?.forEach(pushSerial);
    }

    return res.json({
      success: true,
      data: {
        serialNo: collectedSerials.join(', '),
        serialNos: collectedSerials,
        model: typeof parsed?.model === 'string' ? parsed.model.trim() : '',
        batchNo: typeof parsed?.batchNo === 'string' ? parsed.batchNo.trim() : '',
        confidence:
          parsed?.confidence === 'high' || parsed?.confidence === 'medium' || parsed?.confidence === 'low'
            ? parsed.confidence
            : collectedSerials.length > 0
            ? 'medium'
            : 'low',
        rawText:
          typeof parsed?.rawText === 'string'
            ? parsed.rawText.trim()
            : rawTextResponse.slice(0, 180),
      },
      engine: usedEngine,
    });
  } catch (err: any) {
    console.error('[Server] OCR scanning error:', err);
    res.status(500).json({ success: false, error: err?.message || 'Failed to read serial from photo.' });
  }
});

// Development Mode: Mount Vite Middlewares
async function startServer() {
  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    // Production Mode (Render standalone or monorepo)
    const distPath = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
      app.get('*', (req, res) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    } else {
      // Pure Backend API Mode (e.g. Render backend with Vercel frontend)
      app.get('/', (req, res) => {
        res.json({
          status: 'online',
          message: 'Battery Stock Register API Server is running on Render',
          endpoints: {
            health: '/api/health',
            records: '/api/records',
            columns: '/api/columns',
            team: '/api/team',
          },
          note: 'Connect your Vercel frontend with VITE_API_BASE_URL set to this domain',
        });
      });
    }
  }

  // Global error handler: return clean JSON errors without leaking stack traces or DB URLs
  app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) {
      return next(err);
    }
    if (err?.type === 'entity.too.large' || err?.status === 413) {
      return res.status(413).json({
        success: false,
        error: 'Request payload is too large.',
      });
    }
    if (err instanceof SyntaxError && (err as any)?.status === 400 && 'body' in err) {
      return res.status(400).json({
        success: false,
        error: 'Invalid JSON request body.',
      });
    }
    const statusCode = Number(err?.statusCode || err?.status);
    if (statusCode === 400 || statusCode === 401 || statusCode === 403 || statusCode === 404 || statusCode === 409) {
      const safeClientMsg =
        typeof err?.message === 'string' && err.message.trim()
          ? err.message.replace(/postgres(?:ql)?:\/\/\S+/gi, '[db-url]').replace(/(?:\/[A-Za-z0-9._-]+){2,}/g, '[path]').slice(0, 240)
          : 'Request could not be completed.';
      return res.status(statusCode).json({
        success: false,
        error: safeClientMsg,
      });
    }
    console.error('[Server] Unhandled request error:', sanitizeDbErrorMessage(err) || err?.message || 'Unknown error');
    return res.status(500).json({
      success: false,
      error: 'Internal server error.',
    });
  });

  const httpServer = app.listen(Number(PORT), '0.0.0.0', () => {
    console.log(`[Server] Battery Register Server listening on http://0.0.0.0:${PORT}`);
    console.log(`[Server] Production mode: ${isProduction}`);
  });

  let isShuttingDown = false;
  const shutdown = (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[Server] Received ${signal}, shutting down gracefully...`);
    for (const client of realtimeClients.splice(0)) {
      try {
        client.res.end();
      } catch {}
    }
    httpServer.close(() => {
      void closeDbPool().finally(() => {
        process.exit(0);
      });
    });
    const forceTimer = setTimeout(() => {
      void closeDbPool().finally(() => {
        process.exit(1);
      });
    }, 8000);
    if (typeof forceTimer.unref === 'function') forceTimer.unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => {
    console.error(
      '[Server] Unhandled promise rejection:',
      sanitizeDbErrorMessage(reason) || (reason instanceof Error ? reason.message : String(reason))
    );
  });
}

startServer();
