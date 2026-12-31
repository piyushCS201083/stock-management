import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  resolveEnv as resolveSupabaseServerEnv,
  createAdminClient as createSupabaseAdminClient,
  createContextClient as createSupabaseContextClient,
} from '@supabase/server/core';
import type {
  BatteryColumn,
  BatteryMovementEvent,
  BatterySerialItem,
  BranchCredentialSummary,
  BranchLoginAccountMeta,
  BranchTransfer,
  BranchTransferItem,
  BranchTransferSerialDetail,
  ChargerBox,
  ChargerBoxSummary,
  ChargerBoxTransaction,
  DayRecord,
  ManufacturingRecord,
  ReconciliationActionability,
  ReconciliationCorrectionAction,
  ReconciliationCorrectionAuditRecord,
  ReconciliationCorrectionState,
  ReconciliationDiscrepancyType,
  ReconciliationProposedCorrection,
  ReconciliationReport,
  ReconciliationReportFilter,
  ReconciliationReportItem,
  ReconciliationSlotSummary,
  ReconciliationSourceError,
  StockCategoryId,
  StockTransactionEntry,
  TeamMember,
} from '../src/types/stock.ts';
import {
  ALL_FACTORY_CATEGORIES,
  ALL_STOCK_CATEGORIES,
  BRANCHES,
  BRANCH_LOGIN_ACCOUNTS,
  CHARGER_BOX_CAPACITY,
  DEFAULT_BATTERY_COLUMNS,
  DEFAULT_BRANCH_ID,
  DEFAULT_CHARGER_COLUMNS,
  DEFAULT_CHASSIS_COLUMNS,
  DEFAULT_CONTROLLER_COLUMNS,
  DEFAULT_MOTOR_COLUMNS,
  DEFAULT_TEAM_MEMBERS,
  DEFAULT_VEHICLE_COLUMNS,
  FACTORY_BRANCH_ID,
  LEAD_ACID_BATTERY_COL_ID,
  getBatteryRecordKey,
  getCategoryMeta,
  getSpecialModelLabel,
  isLeadAcidBatteryColumn,
  isStandaloneBatteryColumn,
  normalizeVehicleColourName,
  parseBatteryRecordKey,
} from '../src/types/stock.ts';
import {
  computeChargerBoxSummary,
  excelColIndexToLabel,
  isChargerBoxActive,
  isInvalidOrSyntheticChargerSerial,
  normalizeChargerBoxCode,
  normalizeChargerSerial,
  partitionColumnGroupsIntoBoxes,
  partitionSerialsIntoBoxes,
  validateChargerBoxCodeInput,
  validateChargerSerialBatch,
  validateUniqueChargerBoxCodes,
} from '../src/utils/chargerBox.ts';
import {
  uploadSnapshotToCloudSpace,
  verifyBackupIntegrity,
  purgeAndResetCloudSpace,
  getCloudinaryConfig,
  getCloudinaryStatus,
  listCloudSpaceBackups,
  type CloudinaryBackupResult,
  type BackupIntegrityVerificationResult,
} from './cloudinary.ts';
import { computeSha256Hex } from './security.ts';
import {
  buildStockDatabaseExcelBuffer,
  buildSerialHistoryExcelBuffer,
} from './excelBuilder.ts';
import {
  commitHashedCredentialsToGitHub,
  getGitHubSyncStatus,
  type GitHubCommitResult,
} from './githubSync.ts';
import {
  recordCloudinaryBackupKind,
  recordDbQuery,
  setTombstonesTracked,
} from './diagnostics.ts';
import { sanitizeDbErrorMessage } from './statusEndpoints.ts';

const { Pool } = pg;

export interface AdminCredentialsRecord {
  passwordHash: string;
  salt: string;
  adminLabel: string;
  claimedAt: string;
  updatedAt?: string;
  sessionVersion?: number;
  sessionsInvalidatedAt?: number;
}

export interface BranchCredentialRecord {
  loginId: string;
  passwordHash: string;
  salt: string;
  isCustomPassword: boolean;
  version: number;
  updatedAt: string;
  role?: 'branch' | 'master';
  branchId?: string | null;
  allowedBranchIds?: string[];
  allowedCategories?: StockCategoryId[];
  label?: string;
  isBuiltIn?: boolean;
  deleted?: boolean;
}

interface DatabaseState {
  records: Record<string, DayRecord>;
  columns: BatteryColumn[];
  teamMembers: TeamMember[];
  serials: Record<string, BatterySerialItem>;
  chargerLedgers?: Record<string, DayRecord>;
  chargerColumns?: BatteryColumn[];
  chargerSerials?: Record<string, BatterySerialItem>;
  vehicleLedgers?: Record<string, DayRecord>;
  vehicleColumns?: BatteryColumn[];
  vehicleSerials?: Record<string, BatterySerialItem>;
  chassisLedgers?: Record<string, DayRecord>;
  chassisColumns?: BatteryColumn[];
  chassisSerials?: Record<string, BatterySerialItem>;
  motorLedgers?: Record<string, DayRecord>;
  motorColumns?: BatteryColumn[];
  motorSerials?: Record<string, BatterySerialItem>;
  controllerLedgers?: Record<string, DayRecord>;
  controllerColumns?: BatteryColumn[];
  controllerSerials?: Record<string, BatterySerialItem>;
  manufacturingLogs?: Record<string, ManufacturingRecord>;
  chargerRecords?: Record<string, any>;
  vehicleRecords?: Record<string, any>;
  branchTransfers?: BranchTransfer[];
  chargerBoxes?: Record<string, ChargerBox>;
  chargerBoxTransactions?: ChargerBoxTransaction[];
  resetEpoch?: string;
  resetDateIST?: string;
  adminCredentials?: AdminCredentialsRecord;
  branchCredentials?: Record<string, BranchCredentialRecord>;
  sessionSecrets?: { adminSecret: string; branchSecret: string; updatedAt?: string };
  revokedAdminTokens?: Record<string, string>;
  apiRateLimits?: Record<string, { count: number; resetAt: number }>;
  reconciliationCorrectionAudits?: ReconciliationCorrectionAuditRecord[];
  logs: any[];
}

let currentResetEpoch: string | null = null;
let currentResetDateIST: string | null = null;

function getIndianTodayDateServer(): string {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
  const parts = formatter.format(new Date()).split('/');
  return `${parts[0]}-${parts[1]}-${parts[2]}`;
}

function buildEmptyServerDayRecord(
  date: string,
  branchId: string,
  columns: BatteryColumn[],
  timestamp?: string,
  isAutoGenerated = true,
  includeLeadAcid = false
): DayRecord {
  const stock: Record<string, number> = {};
  const inStock: Record<string, number> = {};
  const outStock: Record<string, number> = {};
  columns.forEach((col) => {
    stock[col.id] = 0;
    inStock[col.id] = 0;
    outStock[col.id] = 0;
  });
  stock['repair'] = 0;
  inStock['repair'] = 0;
  outStock['repair'] = 0;
  stock['service'] = 0;
  inStock['service'] = 0;
  outStock['service'] = 0;
  if (includeLeadAcid) {
    stock[LEAD_ACID_BATTERY_COL_ID] = 0;
    inStock[LEAD_ACID_BATTERY_COL_ID] = 0;
    outStock[LEAD_ACID_BATTERY_COL_ID] = 0;
  }

  return {
    date,
    branchId,
    stock,
    inStock,
    inCause: {},
    outStock,
    outCause: {},
    totalInCause: '',
    totalOutCause: '',
    repairInCause: '',
    repairOutCause: '',
    lastModified: timestamp || (isAutoGenerated ? '1970-01-01T00:00:00.000Z' : new Date().toISOString()),
    notes: `Fresh register initialized for ${date}`,
    isAutoGenerated,
  };
}

export class RemoteDbUnavailableError extends Error {
  statusCode = 503;
  code = 'REMOTE_DB_UNAVAILABLE';
  constructor(message = 'Supabase / PostgreSQL database is temporarily unreachable. Retrying connection automatically.') {
    super(message);
    this.name = 'RemoteDbUnavailableError';
  }
}

export class ConcurrentWriteConflictError extends Error {
  readonly statusCode = 409;
  readonly code = 'CONCURRENT_WRITE_CONFLICT';
  readonly conflict = true;
  readonly target: string;
  constructor(target: string, message?: string) {
    super(
      message ||
        `Concurrent modification detected on "${target}". Refresh the latest data and retry.`
    );
    this.name = 'ConcurrentWriteConflictError';
    this.target = target;
  }
}

export class PgTxAbortedError extends Error {
  readonly statusCode = 503;
  readonly code = 'PG_TRANSACTION_ABORTED';
  readonly transactionRolledBack = true;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'PgTxAbortedError';
  }
}

interface SupabaseExpectedSnapshot {
  exists: boolean;
  data: any;
}

const supabaseMetaReadSnapshots = new AsyncLocalStorage<Map<string, SupabaseExpectedSnapshot>>();

function recordSupabaseMetaReadSnapshot(key: string, exists: boolean, rawData: any): void {
  const store = supabaseMetaReadSnapshots.getStore();
  if (!store || store.has(key)) return;
  let parsed = rawData;
  if (exists && typeof rawData === 'string') {
    try {
      parsed = JSON.parse(rawData);
    } catch {
      parsed = rawData;
    }
  }
  store.set(key, {
    exists,
    data: exists ? deepCloneJson(parsed) : null,
  });
}

function isPgConcurrencyConflictError(err: any): boolean {
  const code = String(err?.code || '');
  const msg = String(err?.message || '');
  const detail = String(err?.details || err?.detail || '');
  return (
    code === '40001' ||
    code === '55P03' ||
    /CONFLICT_STALE_DATA|CONFLICT_CONCURRENT_INSERT|MAINTENANCE_LOCK_ACTIVE|lock timeout|could not serialize/i.test(
      `${detail} ${msg}`
    )
  );
}

function maybeRethrowPgConflictError(err: any, targetLabel: string): void {
  if (err instanceof ConcurrentWriteConflictError) {
    throw err;
  }
  if (isPgConcurrencyConflictError(err)) {
    const code = String(err?.code || '');
    const msg = String(err?.message || '');
    throw new ConcurrentWriteConflictError(
      targetLabel,
      code === '55P03' || /MAINTENANCE_LOCK_ACTIVE|lock timeout/i.test(msg)
        ? `Maintenance operation is currently in progress (${targetLabel}). Refresh and retry shortly.`
        : `Concurrent write conflict detected on "${targetLabel}". Refresh the latest data and retry.`
    );
  }
}

async function readPgMetadataEntryStrict(
  client: pg.PoolClient | pg.Pool,
  key: string
): Promise<SupabaseExpectedSnapshot> {
  const res = await client.query('SELECT data FROM battery_metadata WHERE key = $1', [key]);
  if (!res.rows || res.rows.length === 0) {
    return { exists: false, data: null };
  }
  const raw = res.rows[0].data;
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return { exists: true, data: deepCloneJson(parsed) };
}

async function callSupabaseConditionalWriteRpc(
  fnName:
    | 'rpc_conditional_write_stock_record'
    | 'rpc_conditional_delete_stock_record'
    | 'rpc_conditional_write_battery_serial'
    | 'rpc_conditional_delete_battery_serial'
    | 'rpc_conditional_bulk_write_battery_serials'
    | 'rpc_conditional_write_metadata'
    | 'rpc_conditional_write_metadata_batch',
  args: Record<string, any>,
  targetLabel: string
): Promise<any> {
  if (!supabaseClient || typeof (supabaseClient as any).rpc !== 'function') {
    throw new RemoteDbUnavailableError(
      `Conditional Supabase write RPC (${fnName}) is unavailable. Apply migration 20261227020000_conditional_rest_writers_rpc.sql before writing via Supabase REST.`
    );
  }
  const { data, error } = await (supabaseClient as any).rpc(fnName, args);
  if (error) {
    const code = String(error.code || '');
    const msg = String(error.message || '');
    const detail = String(error.details || error.detail || '');
    if (
      code === '42883' ||
      code === 'PGRST202' ||
      /could not find the function|function .* does not exist/i.test(msg)
    ) {
      throw new RemoteDbUnavailableError(
        `Conditional Supabase write RPC (${fnName}) is missing. Apply migration 20261227020000_conditional_rest_writers_rpc.sql before writing via Supabase REST.`
      );
    }
    if (
      code === '40001' ||
      code === '55P03' ||
      code === '23505' ||
      /CONFLICT_STALE_DATA|CONFLICT_CONCURRENT_INSERT|MAINTENANCE_LOCK_ACTIVE|lock timeout/i.test(
        `${detail} ${msg}`
      ) ||
      /stale or concurrently modified|inserted concurrently/i.test(msg)
    ) {
      throw new ConcurrentWriteConflictError(
        targetLabel,
        /MAINTENANCE_LOCK_ACTIVE|lock timeout/i.test(`${detail} ${msg}`)
          ? `Maintenance operation is currently in progress (${targetLabel}). Retry shortly.`
          : /CONFLICT_CONCURRENT_INSERT/i.test(detail) || /inserted concurrently/i.test(msg)
          ? `A competing writer inserted "${targetLabel}" concurrently. Refresh and retry.`
          : `Stale write rejected for "${targetLabel}" because it was modified concurrently. Refresh and retry.`
      );
    }
    throw error instanceof Error
      ? error
      : new Error(sanitizeDbErrorMessage(error) || `Conditional Supabase RPC ${fnName} failed`);
  }
  if (!data || (data as any).ok !== true) {
    throw new Error(`Conditional Supabase RPC ${fnName} did not confirm success for ${targetLabel}.`);
  }
  return data;
}

export async function __callRemoteRpcForTesting(fnName: string, payload: any): Promise<any> {
  const mapRpcConflict = (err: any): ConcurrentWriteConflictError | null => {
    const code = String(err?.code || '');
    const msg = String(err?.message || '');
    const detail = String(err?.details || err?.detail || '');
    if (
      code === '40001' ||
      code === '55P03' ||
      code === '23505' ||
      /CONFLICT_STALE_DATA|CONFLICT_CONCURRENT_INSERT|MAINTENANCE_LOCK_ACTIVE|lock timeout/i.test(
        `${detail} ${msg}`
      )
    ) {
      return new ConcurrentWriteConflictError(
        fnName,
        'Maintenance lock active or concurrent write conflict. Refresh and retry.'
      );
    }
    return null;
  };

  if (isPostgresConnected && pgPool) {
    const activeCtx = pgTxStorage.getStore();
    const pgClient = activeCtx ? activeCtx.client : pgPool;
    try {
      const res = await pgClient.query(`SELECT public.${fnName}($1::jsonb) AS res`, [JSON.stringify(payload)]);
      const data = res.rows[0]?.res;
      if (!data || data.ok !== true) {
        throw new Error(`Remote RPC ${fnName} failed or did not return ok: true`);
      }
      return data;
    } catch (err: any) {
      const conflictErr = mapRpcConflict(err);
      if (conflictErr) throw conflictErr;
      throw err instanceof Error
        ? err
        : new Error(sanitizeDbErrorMessage(err) || `Remote RPC ${fnName} failed`);
    }
  }
  if (isSupabaseReady && supabaseClient) {
    const { data, error } = await (supabaseClient as any).rpc(fnName, { p_payload: payload });
    if (error) {
      const conflictErr = mapRpcConflict(error);
      if (conflictErr) throw conflictErr;
      throw error instanceof Error ? error : new Error(sanitizeDbErrorMessage(error) || `Remote RPC ${fnName} failed`);
    }
    if (!data || data.ok !== true) {
      throw new Error(`Remote RPC ${fnName} did not confirm success.`);
    }
    return data;
  }
  throw new RemoteDbUnavailableError('Remote database client unavailable for RPC.');
}

async function callRemoteRpc(fnName: string, payload: any): Promise<any> {
  return __callRemoteRpcForTesting(fnName, payload);
}

export function isProductionRuntime(): boolean {
  return Boolean(
    process.env.RENDER === 'true' ||
      process.env.RENDER_SERVICE_ID ||
      process.env.NODE_ENV === 'production'
  );
}

export function isStrictRemoteRequired(): boolean {
  return (
    hasRemoteDbEnvConfigured() ||
    process.env.RENDER === 'true' ||
    Boolean(process.env.RENDER_SERVICE_ID)
  );
}

export function getResetEpoch(): string | undefined {
  if (currentResetEpoch) return currentResetEpoch;
  if (isStrictRemoteRequired()) {
    return undefined;
  }
  try {
    if (fs.existsSync(DATA_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'));
      if (parsed?.resetEpoch) {
        currentResetEpoch = parsed.resetEpoch;
        return currentResetEpoch || undefined;
      }
    }
  } catch {}
  return undefined;
}

export function getResetDateIST(): string | undefined {
  if (currentResetDateIST) return currentResetDateIST;
  if (isStrictRemoteRequired()) {
    return undefined;
  }
  try {
    if (fs.existsSync(DATA_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'));
      if (parsed?.resetDateIST) {
        currentResetDateIST = parsed.resetDateIST;
        return currentResetDateIST || undefined;
      }
      if (parsed?.resetEpoch) {
        const formatter = new Intl.DateTimeFormat('en-GB', {
          timeZone: 'Asia/Kolkata',
          day: '2-digit',
          month: '2-digit',
          year: 'numeric',
        });
        const parts = formatter.format(new Date(parsed.resetEpoch)).split('/');
        currentResetDateIST = `${parts[0]}-${parts[1]}-${parts[2]}`;
        return currentResetDateIST;
      }
    }
  } catch {}
  return undefined;
}

let pgPool: pg.Pool | null = null;
let isPostgresConnected = false;

let supabaseClient: SupabaseClient | null = null;
let isSupabaseReady = false;
let supabaseNeedsSchema = false;
let supabaseNeedsServiceKey = false;
let supabaseProjectRef = '';
let supabaseUsingSecretKey = false;
let supabaseJwksConfigured = false;
let supabaseLastError = '';
let lastVerifiedAt: string | null = null;
let lastPingAt = 0;
let pingInFlight: Promise<ReturnType<typeof getDbStatus>> | null = null;
let initDbPromise: Promise<{
  type: 'postgresql' | 'supabase_rest' | 'file_dbms';
  ready: boolean;
  error?: string;
}> | null = null;

const DATA_DIR = path.resolve(process.cwd(), 'data');
const DATA_FILE = path.join(DATA_DIR, '.runtime-db-cache.json');
const LEGACY_DATA_FILE = path.join(DATA_DIR, 'database.json');
const BRANCH_CREDENTIALS_FILE = path.join(DATA_DIR, 'branch-credentials.json');

let dataFileOverride: string | null = null;
let legacyDataFileOverride: string | null = null;

function getActiveDataFile(): string {
  return dataFileOverride || DATA_FILE;
}

function getActiveLegacyDataFile(): string {
  return legacyDataFileOverride || LEGACY_DATA_FILE;
}

// Ensure data directory exists
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function cleanEnvValue(raw?: string): string {
  if (!raw) return '';
  let val = raw.replace(/[\r\n\u200B-\u200D\uFEFF]+/g, '').trim();
  const stripQuotes = (s: string) =>
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'")) ||
    (s.startsWith('`') && s.endsWith('`'))
      ? s.slice(1, -1).trim()
      : s;
  val = stripQuotes(val);
  // Strip accidental "KEY_NAME=value" paste into secret value field
  const eqMatch = val.match(/^[A-Z0-9_]+\s*[:=]\s*(.+)$/);
  if (eqMatch && eqMatch[1]) {
    val = eqMatch[1].trim();
  }
  val = stripQuotes(val);
  if (val.toLowerCase().startsWith('bearer ')) {
    val = val.slice(7).trim();
  }
  return val;
}

function cleanPasscodeEnvValue(raw?: string): string {
  if (!raw) return '';
  return raw.replace(/[\r\n\u200B-\u200D\uFEFF]+/g, '').trim();
}

function parseSupabaseProjectRef(url?: string): string {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    const hostParts = parsed.hostname.split('.');
    return hostParts[0] || '';
  } catch {
    return '';
  }
}

function isPlaceholderDatabaseUrl(dbUrl?: string): boolean {
  if (!dbUrl) return true;
  const lower = dbUrl.toLowerCase();
  return (
    dbUrl.includes('[YOUR-DATABASE-PASSWORD]') ||
    dbUrl.includes('<YOUR-DATABASE-PASSWORD>') ||
    lower.includes('your_password') ||
    lower.includes('your-database-password')
  );
}

function isPlaceholderKey(key?: string): boolean {
  if (!key) return true;
  const lower = key.toLowerCase();
  return (
    key.includes('•') ||
    key.includes('\u2022') ||
    key.includes('***') ||
    key.includes('...') ||
    lower.includes('your_') ||
    lower.includes('your-') ||
    key.includes('<')
  );
}

export function hasRemoteDbEnvConfigured(): boolean {
  const dbUrl = cleanEnvValue(process.env.SUPABASE_DB_URL || process.env.DATABASE_URL);
  const isPgUrl = Boolean(
    dbUrl &&
      !isPlaceholderDatabaseUrl(dbUrl) &&
      (dbUrl.startsWith('postgres://') || dbUrl.startsWith('postgresql://'))
  );
  if (isPgUrl) return true;
  const supabaseUrl = cleanEnvValue(process.env.SUPABASE_URL);
  const secretEnv = cleanEnvValue(
    process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY
  );
  const pubEnv = cleanEnvValue(
    process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY
  );
  return Boolean(
    supabaseUrl &&
      ((secretEnv && !isPlaceholderKey(secretEnv)) || (pubEnv && !isPlaceholderKey(pubEnv)))
  );
}

function resolveLocalDataSourceFile(
  fsOps: Pick<AtomicFileFsOps, 'existsSync'> = DEFAULT_ATOMIC_FS_OPS
): { activeFile: string; sourceFile: string | null; isLegacy: boolean } {
  const activeFile = getActiveDataFile();
  if (fsOps.existsSync(activeFile)) {
    return { activeFile, sourceFile: activeFile, isLegacy: false };
  }
  const legacyFile = getActiveLegacyDataFile();
  const canUseLegacy = Boolean(legacyDataFileOverride) || !dataFileOverride;
  if (canUseLegacy && !hasRemoteDbEnvConfigured() && fsOps.existsSync(legacyFile)) {
    return { activeFile, sourceFile: legacyFile, isLegacy: true };
  }
  return { activeFile, sourceFile: null, isLegacy: false };
}

function buildFreshLocalDatabaseState(): DatabaseState {
  const todayIST = getIndianTodayDateServer();
  const now = new Date().toISOString();
  const freshRecords: Record<string, DayRecord> = {};
  const freshChargerLedgers: Record<string, DayRecord> = {};
  const freshVehicleLedgers: Record<string, DayRecord> = {};
  for (const branch of BRANCHES) {
    freshRecords[getBatteryRecordKey(branch.id, todayIST)] = buildEmptyServerDayRecord(
      todayIST,
      branch.id,
      DEFAULT_BATTERY_COLUMNS,
      '1970-01-01T00:00:00.000Z',
      true,
      true
    );
    freshChargerLedgers[getBatteryRecordKey(branch.id, todayIST)] = buildEmptyServerDayRecord(
      todayIST,
      branch.id,
      DEFAULT_CHARGER_COLUMNS,
      '1970-01-01T00:00:00.000Z',
      true
    );
    freshVehicleLedgers[getBatteryRecordKey(branch.id, todayIST)] = buildEmptyServerDayRecord(
      todayIST,
      branch.id,
      DEFAULT_VEHICLE_COLUMNS,
      '1970-01-01T00:00:00.000Z',
      true
    );
  }
  const resetEpoch = currentResetEpoch || now;
  const resetDateIST = currentResetDateIST || todayIST;

  return {
    records: freshRecords,
    columns: DEFAULT_BATTERY_COLUMNS,
    teamMembers: DEFAULT_TEAM_MEMBERS,
    serials: {},
    chargerLedgers: freshChargerLedgers,
    chargerColumns: DEFAULT_CHARGER_COLUMNS,
    chargerSerials: {},
    vehicleLedgers: freshVehicleLedgers,
    vehicleColumns: DEFAULT_VEHICLE_COLUMNS,
    vehicleSerials: {},
    chassisLedgers: {
      [getBatteryRecordKey(FACTORY_BRANCH_ID, todayIST)]: buildEmptyServerDayRecord(
        todayIST,
        FACTORY_BRANCH_ID,
        DEFAULT_CHASSIS_COLUMNS,
        '1970-01-01T00:00:00.000Z',
        true
      ),
    },
    chassisColumns: DEFAULT_CHASSIS_COLUMNS,
    chassisSerials: {},
    motorLedgers: {
      [getBatteryRecordKey(FACTORY_BRANCH_ID, todayIST)]: buildEmptyServerDayRecord(
        todayIST,
        FACTORY_BRANCH_ID,
        DEFAULT_MOTOR_COLUMNS,
        '1970-01-01T00:00:00.000Z',
        true
      ),
    },
    motorColumns: DEFAULT_MOTOR_COLUMNS,
    motorSerials: {},
    controllerLedgers: {
      [getBatteryRecordKey(FACTORY_BRANCH_ID, todayIST)]: buildEmptyServerDayRecord(
        todayIST,
        FACTORY_BRANCH_ID,
        DEFAULT_CONTROLLER_COLUMNS,
        '1970-01-01T00:00:00.000Z',
        true
      ),
    },
    controllerColumns: DEFAULT_CONTROLLER_COLUMNS,
    controllerSerials: {},
    manufacturingLogs: {},
    chargerRecords: {},
    vehicleRecords: {},
    branchTransfers: [],
    resetEpoch,
    resetDateIST,
    logs: [
      {
        action: 'INITIALIZED_FRESH',
        timestamp: now,
        details: `Initialized clean stock register starting ${todayIST}`,
      },
    ],
  };
}

// Persistent local file storage (used ONLY when no remote Supabase/PostgreSQL env is configured)
function readLocalFile(): DatabaseState {
  try {
    const { sourceFile } = resolveLocalDataSourceFile();
    if (sourceFile) {
      const raw = fs.readFileSync(sourceFile, 'utf-8');
      const parsed = JSON.parse(raw);
      if (parsed) {
        parsed.records = parsed.records || {};
        parsed.serials = parsed.serials || {};
        if (!parsed.chargerLedgers || typeof parsed.chargerLedgers !== 'object') {
          const todayIST = getIndianTodayDateServer();
          const freshChargerLedgers: Record<string, DayRecord> = {};
          for (const branch of BRANCHES) {
            freshChargerLedgers[getBatteryRecordKey(branch.id, todayIST)] = buildEmptyServerDayRecord(
              todayIST,
              branch.id,
              DEFAULT_CHARGER_COLUMNS,
              '1970-01-01T00:00:00.000Z',
              true
            );
          }
          parsed.chargerLedgers = freshChargerLedgers;
        }
        parsed.chargerColumns =
          Array.isArray(parsed.chargerColumns) && parsed.chargerColumns.length > 0
            ? parsed.chargerColumns
            : DEFAULT_CHARGER_COLUMNS;
        parsed.chargerSerials = parsed.chargerSerials || {};
        if (!parsed.vehicleLedgers || typeof parsed.vehicleLedgers !== 'object') {
          const todayIST = getIndianTodayDateServer();
          const freshVehicleLedgers: Record<string, DayRecord> = {};
          for (const branch of BRANCHES) {
            freshVehicleLedgers[getBatteryRecordKey(branch.id, todayIST)] = buildEmptyServerDayRecord(
              todayIST,
              branch.id,
              DEFAULT_VEHICLE_COLUMNS,
              '1970-01-01T00:00:00.000Z',
              true
            );
          }
          parsed.vehicleLedgers = freshVehicleLedgers;
        }
        parsed.vehicleColumns =
          Array.isArray(parsed.vehicleColumns) && parsed.vehicleColumns.length > 0
            ? parsed.vehicleColumns
            : DEFAULT_VEHICLE_COLUMNS;
        parsed.vehicleSerials = parsed.vehicleSerials || {};
        const todayForDefaults = getIndianTodayDateServer();
        if (!parsed.chassisLedgers || typeof parsed.chassisLedgers !== 'object') {
          parsed.chassisLedgers = {
            [getBatteryRecordKey(FACTORY_BRANCH_ID, todayForDefaults)]: buildEmptyServerDayRecord(
              todayForDefaults,
              FACTORY_BRANCH_ID,
              DEFAULT_CHASSIS_COLUMNS,
              '1970-01-01T00:00:00.000Z',
              true
            ),
          };
        }
        parsed.chassisColumns =
          Array.isArray(parsed.chassisColumns) && parsed.chassisColumns.length > 0
            ? parsed.chassisColumns
            : DEFAULT_CHASSIS_COLUMNS;
        parsed.chassisSerials = parsed.chassisSerials || {};
        if (!parsed.motorLedgers || typeof parsed.motorLedgers !== 'object') {
          parsed.motorLedgers = {
            [getBatteryRecordKey(FACTORY_BRANCH_ID, todayForDefaults)]: buildEmptyServerDayRecord(
              todayForDefaults,
              FACTORY_BRANCH_ID,
              DEFAULT_MOTOR_COLUMNS,
              '1970-01-01T00:00:00.000Z',
              true
            ),
          };
        }
        parsed.motorColumns =
          Array.isArray(parsed.motorColumns) && parsed.motorColumns.length > 0
            ? parsed.motorColumns
            : DEFAULT_MOTOR_COLUMNS;
        parsed.motorSerials = parsed.motorSerials || {};
        if (!parsed.controllerLedgers || typeof parsed.controllerLedgers !== 'object') {
          parsed.controllerLedgers = {
            [getBatteryRecordKey(FACTORY_BRANCH_ID, todayForDefaults)]: buildEmptyServerDayRecord(
              todayForDefaults,
              FACTORY_BRANCH_ID,
              DEFAULT_CONTROLLER_COLUMNS,
              '1970-01-01T00:00:00.000Z',
              true
            ),
          };
        }
        parsed.controllerColumns =
          Array.isArray(parsed.controllerColumns) && parsed.controllerColumns.length > 0
            ? parsed.controllerColumns
            : DEFAULT_CONTROLLER_COLUMNS;
        parsed.controllerSerials = parsed.controllerSerials || {};
        parsed.manufacturingLogs = parsed.manufacturingLogs || {};
        if (parsed.resetEpoch && !currentResetEpoch) {
          currentResetEpoch = parsed.resetEpoch;
        }
        if (parsed.resetDateIST && !currentResetDateIST) {
          currentResetDateIST = parsed.resetDateIST;
        }
        const removedIds = ['luvkush', 'sonu_bhaiya', 'nikhil', 'reena_ent', 'store_staff'];
        if (Array.isArray(parsed.teamMembers)) {
          const nextTeam = parsed.teamMembers
            .filter((m: any) => !removedIds.includes(m.id))
            .map((m: any) =>
              m.name.toLowerCase().includes('piyush') || m.id.includes('piyush')
                ? {
                    ...m,
                    id: 'piyush_shivhare',
                    name: 'Piyush Shivhare',
                    role: 'Owner & Admin',
                    phone: '9009156696',
                    active: true,
                  }
                : m
            );
          parsed.teamMembers = nextTeam.length > 0 ? nextTeam : DEFAULT_TEAM_MEMBERS;
        } else {
          parsed.teamMembers = DEFAULT_TEAM_MEMBERS;
        }
        return parsed;
      }
    }
  } catch (err) {
    console.error('[DBMS] Error reading local database file:', err);
  }

  const initialState = buildFreshLocalDatabaseState();
  currentResetEpoch = currentResetEpoch || initialState.resetEpoch || new Date().toISOString();
  currentResetDateIST = currentResetDateIST || initialState.resetDateIST || getIndianTodayDateServer();

  writeLocalFile(initialState);
  return initialState;
}

export interface AtomicFileFsOps {
  openSync: typeof fs.openSync;
  writeSync: typeof fs.writeSync;
  fsyncSync: typeof fs.fsyncSync;
  closeSync: typeof fs.closeSync;
  renameSync: typeof fs.renameSync;
  unlinkSync: typeof fs.unlinkSync;
  existsSync: typeof fs.existsSync;
  readFileSync: typeof fs.readFileSync;
  mkdirSync: typeof fs.mkdirSync;
}

const DEFAULT_ATOMIC_FS_OPS: AtomicFileFsOps = {
  openSync: fs.openSync,
  writeSync: fs.writeSync,
  fsyncSync: fs.fsyncSync,
  closeSync: fs.closeSync,
  renameSync: fs.renameSync,
  unlinkSync: fs.unlinkSync,
  existsSync: fs.existsSync,
  readFileSync: fs.readFileSync,
  mkdirSync: fs.mkdirSync,
};

const DIR_FSYNC_UNSUPPORTED_CODES = new Set([
  'EINVAL',
  'ENOTSUP',
  'EOPNOTSUPP',
  'EBADF',
  'EPERM',
  'EISDIR',
]);

/**
 * Atomically replace `targetPath` with `serializedJson`:
 * 1. Create a uniquely named temp file in the same directory (same filesystem).
 * 2. Write the complete buffer in a loop (rejects 0-byte short writes).
 * 3. Flush contents with fsyncSync.
 * 4. Close the temp file descriptor cleanly.
 * 5. Atomically rename temp file over targetPath (never delete/truncate target first).
 * 6. Sync the containing directory where supported for crash durability.
 * 7. Clean up abandoned temp file on any failure before rename, and rethrow loudly.
 */
export function writeJsonFileAtomically(
  targetPath: string,
  serializedJson: string,
  fsOps: AtomicFileFsOps = DEFAULT_ATOMIC_FS_OPS
): { tmpPath: string; bytesWritten: number } {
  if (typeof serializedJson !== 'string' || serializedJson.length === 0) {
    throw new Error('Refusing to atomically write an empty JSON payload');
  }

  const resolvedTarget = path.resolve(targetPath);
  const dir = path.dirname(resolvedTarget);
  if (!fsOps.existsSync(dir)) {
    fsOps.mkdirSync(dir, { recursive: true });
  }

  const tmpName = `.${path.basename(resolvedTarget)}.tmp-${process.pid}-${Date.now()}-${crypto
    .randomBytes(6)
    .toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);
  const payload = Buffer.from(serializedJson, 'utf-8');

  let fd: number | null = null;
  let fdClosed = false;
  let renamed = false;

  try {
    fd = fsOps.openSync(tmpPath, 'wx', 0o600);
    let offset = 0;
    while (offset < payload.byteLength) {
      const written = fsOps.writeSync(fd, payload, offset, payload.byteLength - offset);
      if (typeof written !== 'number' || written <= 0) {
        throw new Error(`Atomic temp write stalled at offset ${offset} of ${payload.byteLength} bytes`);
      }
      offset += written;
    }

    fsOps.fsyncSync(fd);
    fsOps.closeSync(fd);
    fdClosed = true;

    fsOps.renameSync(tmpPath, resolvedTarget);
    renamed = true;

    // Best-effort crash durability sync for the containing directory after rename.
    let dirFd: number | null = null;
    try {
      dirFd = fsOps.openSync(dir, 'r');
      fsOps.fsyncSync(dirFd);
    } catch (dirErr: any) {
      if (!DIR_FSYNC_UNSUPPORTED_CODES.has(String(dirErr?.code || ''))) {
        throw dirErr;
      }
    } finally {
      if (dirFd !== null) {
        try {
          fsOps.closeSync(dirFd);
        } catch {}
      }
    }

    return { tmpPath, bytesWritten: payload.byteLength };
  } catch (err) {
    if (fd !== null && !fdClosed) {
      try {
        fsOps.closeSync(fd);
      } catch {}
    }
    if (!renamed) {
      try {
        if (fsOps.existsSync(tmpPath)) {
          fsOps.unlinkSync(tmpPath);
        }
      } catch {}
    }
    throw err;
  }
}

function readLocalFileStrict(
  targetPath: string,
  fsOps: AtomicFileFsOps = DEFAULT_ATOMIC_FS_OPS
): { rawBytes: Buffer; parsed: DatabaseState } {
  const rawBuf = fsOps.readFileSync(targetPath);
  const rawBytes = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf as any, 'utf-8');
  const parsed = JSON.parse(rawBytes.toString('utf-8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Local database file root is not a valid JSON object');
  }
  return { rawBytes, parsed: parsed as DatabaseState };
}

function writeLocalFile(state: DatabaseState) {
  if (isStrictRemoteRequired()) {
    return;
  }
  try {
    const serialized = JSON.stringify(state, null, 2);
    writeJsonFileAtomically(getActiveDataFile(), serialized);
  } catch (err) {
    console.error('[DBMS] Error writing to database file:', err);
  }
}

function parseTs(ts?: string): number {
  if (!ts) return 0;
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : 0;
}

function mirrorToLocalFile(updater: (local: DatabaseState) => void) {
  if (isStrictRemoteRequired() || isRemoteDbConfigured()) {
    return;
  }
  try {
    const local = readLocalFile();
    updater(local);
    writeLocalFile(local);
  } catch (err) {
    console.warn('[DBMS] Local mirror update warning:', err);
  }
}

// =========================================================================
// Monthly Automatic Cloudinary Backup Scheduler (DB-backed Timestamp + Lease Lock)
// Replaces per-edit / per-startup backups that consumed >4 GB/month on Render.
// =========================================================================
const MONTHLY_BACKUP_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const BACKUP_CHECK_INTERVAL_MS = 60 * 60 * 1000; // Check once per hour (no upload unless >= 30d elapsed)
const BACKUP_LOCK_LEASE_MS = 10 * 60 * 1000; // 10 minute distributed lease
const BACKUP_INSTANCE_ID = `inst_${process.pid}_${crypto.randomBytes(4).toString('hex')}`;

interface BackupScheduleMeta {
  lastFullBackupAt?: string;
  lastAutoBackupAt?: string;
  lastManualBackupAt?: string;
  lastBackupSource?: 'cloudinary' | 'local_disk';
  lastBackupError?: string | null;
  lastBackupRecordCount?: number;
  lastBackupSerialCount?: number;
  lock?: {
    ownerId: string;
    acquiredAt: string;
    expiresAt: string;
  } | null;
}

let cachedBackupMeta: BackupScheduleMeta = {};
let monthlyBackupTimer: ReturnType<typeof setInterval> | null = null;
let hasStartedMonthlyScheduler = false;
let isLocalBackupRunActive = false;

/**
 * Intentionally no longer uploads full snapshots/Excel files to Cloudinary on every edit.
 * Supabase PostgreSQL is the authoritative live database; Cloudinary runs once every 30 days
 * automatically or on explicit Admin manual backup.
 */
function scheduleCloudSpaceBackup(reason: string, _delayMs = 2500) {
  // No-op by design to eliminate redundant multi-MB outbound transfers after every stock edit.
  recordCloudinaryBackupKind('skipped');
  if (process.env.NODE_ENV !== 'production' && reconciliationTestAdapters.onBackupScheduled) {
    reconciliationTestAdapters.onBackupScheduled(reason);
  }
}

function scheduleStartupCloudBackupIfNeeded() {
  if (hasStartedMonthlyScheduler) return;
  hasStartedMonthlyScheduler = true;

  // Defer initial due-check so startup health checks stay instantaneous
  const initialCheck = setTimeout(() => {
    void checkAndRunMonthlyBackupIfDue().catch((err) => {
      console.warn('[CloudSpace] Monthly backup check warning:', err?.message || err);
    });
  }, 45 * 1000);
  if (typeof initialCheck.unref === 'function') initialCheck.unref();

  if (!monthlyBackupTimer) {
    monthlyBackupTimer = setInterval(() => {
      void checkAndRunMonthlyBackupIfDue().catch((err) => {
        console.warn('[CloudSpace] Periodic monthly backup check warning:', err?.message || err);
      });
    }, BACKUP_CHECK_INTERVAL_MS);
    if (typeof monthlyBackupTimer.unref === 'function') monthlyBackupTimer.unref();
  }
}

async function seedSupabaseBaseline(client: SupabaseClient): Promise<void> {
  const now = new Date().toISOString();

  // Supabase is the strict single source of truth: ONLY load remote system_meta
  // and ensure minimal default structural metadata keys exist when missing.
  // NEVER push or overwrite stock_records, serials, or ledgers from repo JSON files.
  const { data: metaRow, error: metaErr } = await client
    .from('battery_metadata')
    .select('data')
    .eq('key', 'system_meta')
    .maybeSingle();

  if (metaErr && metaErr.code !== 'PGRST116') {
    throw metaErr;
  }

  const metaData =
    typeof metaRow?.data === 'string' ? JSON.parse(metaRow.data) : metaRow?.data;
  if (metaData?.resetEpoch) {
    currentResetEpoch = metaData.resetEpoch;
    currentResetDateIST = metaData.resetDateIST || currentResetDateIST;
  }

  const metaRows: Array<{ key: string; data: any; updated_at: string }> = [
    {
      key: 'columns',
      data: DEFAULT_BATTERY_COLUMNS,
      updated_at: now,
    },
    {
      key: 'team_members',
      data: DEFAULT_TEAM_MEMBERS,
      updated_at: now,
    },
    {
      key: 'charger_columns',
      data: DEFAULT_CHARGER_COLUMNS,
      updated_at: now,
    },
    {
      key: 'vehicle_columns',
      data: DEFAULT_VEHICLE_COLUMNS,
      updated_at: now,
    },
  ];

  const { error: upsertMetaErr } = await client.from('battery_metadata').upsert(metaRows, {
    onConflict: 'key',
    ignoreDuplicates: true,
  });
  if (upsertMetaErr) {
    throw upsertMetaErr;
  }
}

let lastInitAttemptAt = 0;

export async function ensureDbReady(): Promise<void> {
  if (!initDbPromise) {
    lastInitAttemptAt = Date.now();
    initDbPromise = initDb();
    await initDbPromise;
    return;
  }
  await initDbPromise;
  if (!isPostgresConnected && !isSupabaseReady && Date.now() - lastInitAttemptAt > 15000) {
    lastInitAttemptAt = Date.now();
    initDbPromise = initDb();
    await initDbPromise;
  }
}

export function getActiveStorageTarget(): 'postgresql' | 'supabase' | 'local_file' {
  if (isPostgresConnected && pgPool) return 'postgresql';
  if (isSupabaseReady && supabaseClient) return 'supabase';
  return 'local_file';
}

export function isRemoteDbConfigured(): boolean {
  return Boolean((isPostgresConnected && pgPool) || (isSupabaseReady && supabaseClient));
}

async function assertRemoteDbReadyIfConfigured(): Promise<void> {
  if (!isStrictRemoteRequired()) return;
  if (!hasRemoteDbEnvConfigured()) {
    supabaseLastError =
      'Supabase database credentials (SUPABASE_URL & SUPABASE_SECRET_KEY) are not configured on the backend server.';
    throw new RemoteDbUnavailableError(supabaseLastError);
  }
  if (isRemoteDbConfigured()) return;
  await ensureDbReady();
  if (!isRemoteDbConfigured()) {
    throw new RemoteDbUnavailableError(
      supabaseLastError
        ? `Supabase database disconnected: ${supabaseLastError}`
        : 'Remote Supabase / PostgreSQL database is disconnected. Retrying connection automatically.'
    );
  }
}

function markRemoteDbFailure(source: 'postgresql' | 'supabase', err: any): string {
  const msg = String(err?.message || err || 'Database operation failed');
  const lower = msg.toLowerCase();
  const code = String(err?.code || '');
  supabaseLastError = msg;

  const isConnOrAuthFailure =
    isTransientPgError(err) ||
    code === '42501' ||
    code === '42P01' ||
    code === 'PGRST205' ||
    code === 'PGRST301' ||
    /fetch failed|enotfound|econnrefused|etimedout|timeout|network|socket|invalid api key|jwt|permission denied|row-level security|does not exist|schema cache|401|403|502|503|504/.test(
      lower
    );

  if (isConnOrAuthFailure) {
    if (source === 'postgresql') {
      isPostgresConnected = false;
    } else {
      isSupabaseReady = false;
      if (code === 'PGRST205' || code === '42P01' || lower.includes('schema cache') || lower.includes('does not exist')) {
        supabaseNeedsSchema = true;
      } else if (code === '42501' || lower.includes('permission') || lower.includes('invalid api key')) {
        supabaseNeedsServiceKey = true;
      }
    }
  }
  return msg;
}

interface PgTxContext {
  client: pg.PoolClient;
  heldLocks: Set<string>;
  savepointSeq: number;
  aborted: boolean;
  abortError?: unknown;
  pendingTombstones: SyncTombstoneEntry[];
}

const pgTxStorage = new AsyncLocalStorage<PgTxContext>();
const inProcessLockStorage = new AsyncLocalStorage<Set<string>>();
const localJsonLockStorage = new AsyncLocalStorage<boolean>();
const dbKeyLockQueues = new Map<string, Promise<void>>();
let localJsonWriteQueue: Promise<void> = Promise.resolve();
let nonPgRestoreBarrier: Promise<void> | null = null;

const SYSTEM_MAINTENANCE_LOCK_KEY = 'system:maintenance';
const SYSTEM_MAINTENANCE_SHARED_TRACK_KEY = 'system:maintenance:shared';

const CHARGER_DOMAIN_LOCK_ORDER: readonly string[] = [
  SYSTEM_MAINTENANCE_LOCK_KEY,
  'system:full_restore',
  'meta:branch_transfers',
  'atomic:charger_box_store',
  'meta:charger_ledgers',
  'meta:charger_serials',
];

const FULL_RESTORE_LOCK_KEYS: readonly string[] = [
  SYSTEM_MAINTENANCE_LOCK_KEY,
  'system:full_restore',
  'meta:branch_transfers',
  'atomic:charger_box_store',
  'meta:charger_ledgers',
  'meta:charger_serials',
  'meta:vehicle_ledgers',
  'meta:vehicle_serials',
  'meta:chassis_ledgers',
  'meta:chassis_serials',
  'meta:motor_ledgers',
  'meta:motor_serials',
  'meta:controller_ledgers',
  'meta:controller_serials',
  'factory:manufacturing',
  'meta:charger_records',
  'meta:vehicle_records',
  'serials:bulk',
];

function sortDbLockKeysCanonical(lockKeys: string[]): string[] {
  const unique = Array.from(new Set(lockKeys.filter(Boolean)));
  return unique.sort((a, b) => {
    const rankA = CHARGER_DOMAIN_LOCK_ORDER.indexOf(a);
    const rankB = CHARGER_DOMAIN_LOCK_ORDER.indexOf(b);
    if (rankA !== -1 && rankB !== -1) return rankA - rankB;
    if (rankA !== -1) return -1;
    if (rankB !== -1) return 1;
    return a.localeCompare(b);
  });
}

export function hashLockKeyToBigInt(key: string): string {
  return crypto.createHash('sha256').update(String(key)).digest().readBigInt64BE(0).toString();
}

const SYSTEM_MAINTENANCE_LOCK_ID = hashLockKeyToBigInt(SYSTEM_MAINTENANCE_LOCK_KEY);

async function ensurePgSharedMaintenanceLock(
  client: pg.PoolClient,
  ctx?: PgTxContext | null,
  targetLabel?: string
): Promise<void> {
  if (
    ctx &&
    (ctx.heldLocks.has(SYSTEM_MAINTENANCE_LOCK_KEY) ||
      ctx.heldLocks.has(SYSTEM_MAINTENANCE_SHARED_TRACK_KEY))
  ) {
    return;
  }
  try {
    await client.query('SELECT pg_advisory_xact_lock_shared($1::bigint)', [
      SYSTEM_MAINTENANCE_LOCK_ID,
    ]);
    if (ctx) {
      ctx.heldLocks.add(SYSTEM_MAINTENANCE_SHARED_TRACK_KEY);
    }
  } catch (err: any) {
    if (ctx) {
      ctx.aborted = true;
      if (ctx.abortError === undefined) ctx.abortError = err;
    }
    maybeRethrowPgConflictError(err, targetLabel || SYSTEM_MAINTENANCE_LOCK_KEY);
    throw err;
  }
}

async function runInPgMaintenanceTx<T>(
  targetLabel: string,
  fn: (client: pg.PoolClient, ctx: PgTxContext) => Promise<T>
): Promise<T> {
  const existingCtx = pgTxStorage.getStore();
  if (existingCtx) {
    return withPgSavepoint(async () => {
      await ensurePgSharedMaintenanceLock(existingCtx.client, existingCtx, targetLabel);
      return fn(existingCtx.client, existingCtx);
    });
  }
  if (!pgPool) {
    throw new Error('PostgreSQL pool unavailable');
  }
  const client = await pgPool.connect();
  let began = false;
  const ctx: PgTxContext = {
    client,
    heldLocks: new Set<string>(),
    savepointSeq: 0,
    aborted: false,
    abortError: undefined,
    pendingTombstones: [],
  };
  const runBody = async () => {
    await client.query('BEGIN');
    began = true;
    await ensurePgSharedMaintenanceLock(client, ctx, targetLabel);
    const result = await pgTxStorage.run(ctx, () => fn(client, ctx));
    if (ctx.aborted) {
      ctx.pendingTombstones.length = 0;
      await client.query('ROLLBACK').catch(() => {});
      const underlying = ctx.abortError;
      const detail =
        underlying instanceof Error
          ? underlying.message
          : typeof underlying === 'string' && underlying.trim()
          ? underlying
          : '';
      throw new PgTxAbortedError(
        detail
          ? `PostgreSQL transaction was aborted and rolled back: ${detail}`
          : 'PostgreSQL transaction was aborted and rolled back; operation did not commit.',
        underlying !== undefined ? { cause: underlying } : undefined
      );
    }
    await client.query('COMMIT');
    return result;
  };
  try {
    const existingSnapStore = supabaseMetaReadSnapshots.getStore();
    if (!existingSnapStore) {
      return await supabaseMetaReadSnapshots.run(new Map(), runBody);
    }
    return await runBody();
  } catch (err) {
    ctx.pendingTombstones.length = 0;
    if (began) {
      await client.query('ROLLBACK').catch(() => {});
    }
    throw err;
  } finally {
    client.release();
  }
}

export function buildPgSslConfig(
  dbUrl: string,
  env: NodeJS.ProcessEnv = process.env
): false | { rejectUnauthorized: boolean; ca?: string } {
  const lower = String(dbUrl || '').toLowerCase();
  if (lower.includes('localhost') || lower.includes('127.0.0.1') || lower.includes('[::1]')) {
    return false;
  }

  const rawCa = env.PG_SSL_CA?.trim();
  if (rawCa) {
    let ca = rawCa.replace(/\\n/g, '\n');
    if (!ca.includes('-----BEGIN') && fs.existsSync(rawCa)) {
      ca = fs.readFileSync(rawCa, 'utf-8');
    }
    return { ca, rejectUnauthorized: true };
  }

  const isProd = Boolean(
    env.RENDER === 'true' ||
      env.RENDER_SERVICE_ID ||
      env.NODE_ENV === 'production'
  );
  if (!isProd && env.PG_SSL_ALLOW_SELF_SIGNED === 'true') {
    return { rejectUnauthorized: false };
  }
  return { rejectUnauthorized: true };
}

async function withPgSavepoint<T>(fn: () => Promise<T>): Promise<T> {
  const ctx = pgTxStorage.getStore();
  if (!ctx) {
    return fn();
  }
  const spName = `sp_${++ctx.savepointSeq}`;
  const prevAborted = ctx.aborted;
  const prevAbortError = ctx.abortError;
  const prevHeldLocks = new Set(ctx.heldLocks);
  const prevPendingTombstoneCount = ctx.pendingTombstones.length;
  const snapStore = supabaseMetaReadSnapshots.getStore();
  const prevSnapEntries = snapStore
    ? Array.from(snapStore.entries()).map(([k, v]) => [k, { exists: v.exists, data: deepCloneJson(v.data) }] as const)
    : null;
  await ctx.client.query(`SAVEPOINT ${spName}`);
  try {
    const result = await fn();
    await ctx.client.query(`RELEASE SAVEPOINT ${spName}`);
    return result;
  } catch (err) {
    try {
      await ctx.client.query(`ROLLBACK TO SAVEPOINT ${spName}`);
      await ctx.client.query(`RELEASE SAVEPOINT ${spName}`);
      ctx.aborted = prevAborted;
      ctx.abortError = prevAbortError;
      ctx.heldLocks = prevHeldLocks;
      ctx.pendingTombstones.length = prevPendingTombstoneCount;
      if (snapStore && prevSnapEntries) {
        snapStore.clear();
        for (const [k, v] of prevSnapEntries) {
          snapStore.set(k, v);
        }
      }
    } catch (rbErr) {
      ctx.aborted = true;
      ctx.abortError = ctx.abortError ?? rbErr ?? err;
    }
    throw err;
  }
}

async function withDbKeyLock<T>(
  lockKey: string,
  fn: () => Promise<T>,
  options?: { throwOnAbort?: boolean }
): Promise<T> {
  const activeCtx = pgTxStorage.getStore();

  // Re-entrant acquisition of a lock already held in the current PostgreSQL transaction
  if (activeCtx && activeCtx.heldLocks.has(lockKey)) {
    if (lockKey !== SYSTEM_MAINTENANCE_LOCK_KEY) {
      await ensurePgSharedMaintenanceLock(activeCtx.client, activeCtx, lockKey);
    }
    return fn();
  }

  // Nested lock acquisition on a different key within the same PostgreSQL transaction:
  // use a SAVEPOINT and acquire the advisory lock on the SAME transaction client.
  if (activeCtx) {
    const lockId64 = hashLockKeyToBigInt(lockKey);
    return withPgSavepoint(async () => {
      if (lockKey !== SYSTEM_MAINTENANCE_LOCK_KEY) {
        await ensurePgSharedMaintenanceLock(activeCtx.client, activeCtx, lockKey);
      }
      await activeCtx.client.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockId64]);
      activeCtx.heldLocks.add(lockKey);
      if (lockKey === SYSTEM_MAINTENANCE_LOCK_KEY) {
        activeCtx.heldLocks.add(SYSTEM_MAINTENANCE_SHARED_TRACK_KEY);
      }
      return fn();
    });
  }

  // Re-entrant acquisition in non-PG (Supabase REST / local JSON) mode
  const activeInProcessLocks = inProcessLockStorage.getStore();
  if (activeInProcessLocks && activeInProcessLocks.has(lockKey)) {
    return fn();
  }

  // Wait for any active in-process full restore barrier on top-level non-restore operations
  if (
    nonPgRestoreBarrier &&
    !activeInProcessLocks?.has('system:full_restore') &&
    lockKey !== 'system:full_restore' &&
    lockKey !== SYSTEM_MAINTENANCE_LOCK_KEY
  ) {
    await nonPgRestoreBarrier.catch(() => undefined);
  }

  const hasTxPool = Boolean(
    isPostgresConnected && pgPool && typeof (pgPool as any).connect === 'function'
  );
  const needsLocalJsonFileMutex =
    !hasTxPool && !isSupabaseReady && !localJsonLockStorage.getStore();

  const runWithKeyQueue = async (): Promise<T> => {
    // Top-level or nested acquisition: serialize in-process callers on the same key first
    const prev = dbKeyLockQueues.get(lockKey) || Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.catch(() => undefined).then(() => gate);
    dbKeyLockQueues.set(lockKey, chained);

    await prev.catch(() => undefined);

    try {
      const nextInProcessLocks = new Set(activeInProcessLocks || []);
      nextInProcessLocks.add(lockKey);

      if (!hasTxPool) {
        const existingSnapStore = supabaseMetaReadSnapshots.getStore();
        if (isSupabaseReady && !existingSnapStore) {
          return await supabaseMetaReadSnapshots.run(new Map(), () =>
            inProcessLockStorage.run(nextInProcessLocks, fn)
          );
        }
        return await inProcessLockStorage.run(nextInProcessLocks, fn);
      }

    const client = await pgPool!.connect();
    let began = false;
    const ctx: PgTxContext = {
      client,
      heldLocks: new Set([lockKey]),
      savepointSeq: 0,
      aborted: false,
      abortError: undefined,
      pendingTombstones: [],
    };
    const lockId64 = hashLockKeyToBigInt(lockKey);
    try {
      await client.query('BEGIN');
      began = true;
      // Canonical Rank 0: acquire shared system:maintenance lock FIRST on every ordinary PG writer TX
      // (exclusive system:maintenance lock when lockKey === 'system:maintenance').
      if (lockKey === SYSTEM_MAINTENANCE_LOCK_KEY) {
        await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockId64]);
        ctx.heldLocks.add(SYSTEM_MAINTENANCE_SHARED_TRACK_KEY);
      } else {
        await ensurePgSharedMaintenanceLock(client, ctx, lockKey);
        await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockId64]);
      }
      const existingSnapStore = supabaseMetaReadSnapshots.getStore();
      const executeInTx = () =>
        pgTxStorage.run(ctx, () => inProcessLockStorage.run(nextInProcessLocks, fn));
      const result = existingSnapStore
        ? await executeInTx()
        : await supabaseMetaReadSnapshots.run(new Map(), executeInTx);
      if (ctx.aborted) {
        // Discard ALL deferred effects (tombstones, etc.) and ROLLBACK.
        // NEVER return a successful business result for an aborted transaction.
        ctx.pendingTombstones.length = 0;
        await client.query('ROLLBACK').catch(() => {});
        const underlying = ctx.abortError;
        const detail =
          underlying instanceof Error
            ? underlying.message
            : typeof underlying === 'string' && underlying.trim()
            ? underlying
            : '';
        throw new PgTxAbortedError(
          detail
            ? `PostgreSQL transaction was aborted and rolled back: ${detail}`
            : 'PostgreSQL transaction was aborted and rolled back; operation did not commit.',
          underlying !== undefined ? { cause: underlying } : undefined
        );
      }
      await client.query('COMMIT');
      // Flush deferred in-memory tombstones ONLY after PostgreSQL COMMIT succeeds.
      if (ctx.pendingTombstones.length > 0) {
        for (let i = ctx.pendingTombstones.length - 1; i >= 0; i--) {
          memoryTombstones.unshift(ctx.pendingTombstones[i]);
        }
        if (memoryTombstones.length > MAX_TOMBSTONES) {
          memoryTombstones = memoryTombstones.slice(0, MAX_TOMBSTONES);
        }
        setTombstonesTracked(memoryTombstones.length);
      }
      return result;
    } catch (err) {
      ctx.pendingTombstones.length = 0;
      if (began) {
        await client.query('ROLLBACK').catch(() => {});
      }
      throw err;
    } finally {
      client.release();
    }
    } finally {
      release();
      if (dbKeyLockQueues.get(lockKey) === chained) {
        dbKeyLockQueues.delete(lockKey);
      }
    }
  };

  if (!needsLocalJsonFileMutex) {
    return runWithKeyQueue();
  }

  // In pure local JSON mode (single-file persistence), serialize ALL top-level
  // locked operations within this Node.js process so individual record/serial
  // writes cannot interleave with bulk reconciliation, audit, or rollback.
  // NOTE: This does NOT provide multi-process or multi-instance protection.
  const prevFile = localJsonWriteQueue;
  let releaseFile!: () => void;
  const fileGate = new Promise<void>((resolve) => {
    releaseFile = resolve;
  });
  localJsonWriteQueue = prevFile.catch(() => undefined).then(() => fileGate);
  await prevFile.catch(() => undefined);
  try {
    return await localJsonLockStorage.run(true, runWithKeyQueue);
  } finally {
    releaseFile();
  }
}

async function withOrderedDbKeyLocks<T>(
  lockKeys: string[],
  fn: () => Promise<T>,
  options?: { throwOnAbort?: boolean }
): Promise<T> {
  const ordered = sortDbLockKeysCanonical(lockKeys);
  if (ordered.length === 0) {
    return fn();
  }
  const acquireAt = (index: number): Promise<T> => {
    if (index >= ordered.length) {
      return fn();
    }
    return withDbKeyLock(ordered[index], () => acquireAt(index + 1), options);
  };
  return acquireAt(0);
}

async function fetchAllSupabaseRows<T = any>(
  table: string,
  selectColumns: string,
  orderCol?: string,
  ascending = false
): Promise<T[]> {
  if (!supabaseClient) return [];
  const pageSize = 1000;
  const allRows: T[] = [];
  let from = 0;

  while (true) {
    recordDbQuery(false);
    let query = supabaseClient.from(table).select(selectColumns);
    if (orderCol) {
      query = query.order(orderCol, { ascending });
    }
    const { data, error } = await query.range(from, from + pageSize - 1);
    if (error) {
      throw error;
    }
    const chunk = Array.isArray(data) ? (data as T[]) : [];
    allRows.push(...chunk);
    if (chunk.length < pageSize) {
      break;
    }
    from += pageSize;
  }

  return allRows;
}

function isTransientPgError(err: any): boolean {
  const code = String(err?.code || '');
  const msg = String(err?.message || '').toLowerCase();
  if (
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNREFUSED' ||
    code === '57P01' ||
    code === '57P02' ||
    code === '57P03' ||
    code === '08000' ||
    code === '08003' ||
    code === '08006'
  ) {
    return true;
  }
  return /terminat|timeout|connection|reset|closed|socket|idle|network/.test(msg);
}

async function pgQueryWithRetry<R extends pg.QueryResultRow = any>(
  text: string,
  params?: any[]
): Promise<pg.QueryResult<R>> {
  const activeCtx = pgTxStorage.getStore();
  if (activeCtx) {
    recordDbQuery(false);
    if (process.env.NODE_ENV !== 'production' && reconciliationTestAdapters.onPgQuery) {
      reconciliationTestAdapters.onPgQuery(text, true);
    }
    try {
      return await activeCtx.client.query<R>(text, params);
    } catch (err: any) {
      activeCtx.aborted = true;
      if (activeCtx.abortError === undefined) {
        activeCtx.abortError = err;
      }
      throw err;
    }
  }

  if (!pgPool) {
    throw new Error('PostgreSQL pool unavailable');
  }
  recordDbQuery(false);
  try {
    return await pgPool.query<R>(text, params);
  } catch (err: any) {
    if (!isTransientPgError(err)) {
      throw err;
    }
    console.warn('[DBMS] Transient PG error, retrying query:', err?.message || err);
    try {
      await pgPool.query('SELECT 1');
    } catch {
      const dbUrl = cleanEnvValue(process.env.SUPABASE_DB_URL || process.env.DATABASE_URL);
      if (dbUrl && !isPlaceholderDatabaseUrl(dbUrl)) {
        try {
          const oldPool = pgPool;
          const nextPool = new Pool({
            connectionString: dbUrl,
            ssl: buildPgSslConfig(dbUrl),
            max: 10,
            idleTimeoutMillis: 20000,
            connectionTimeoutMillis: 10000,
            keepAlive: true,
            keepAliveInitialDelayMillis: 10000,
          });
          nextPool.on('error', (poolErr) => {
            console.warn('[DBMS] PostgreSQL pool error:', poolErr.message);
          });
          await nextPool.query('SELECT 1');
          pgPool = nextPool;
          isPostgresConnected = true;
          oldPool.end().catch(() => {});
        } catch (reconnectErr: any) {
          console.warn('[DBMS] PG pool reconnect failed:', reconnectErr?.message || reconnectErr);
        }
      }
    }
    return await pgPool.query<R>(text, params);
  }
}

export async function initDb(): Promise<{
  type: 'postgresql' | 'supabase_rest' | 'file_dbms';
  ready: boolean;
  error?: string;
}> {
  lastInitAttemptAt = Date.now();
  const runInit = async (): Promise<{
    type: 'postgresql' | 'supabase_rest' | 'file_dbms';
    ready: boolean;
    error?: string;
  }> => {
  // Reset transient probe flags so re-testing updates state cleanly
  isSupabaseReady = false;
  supabaseNeedsSchema = false;
  supabaseNeedsServiceKey = false;
  supabaseUsingSecretKey = false;
  supabaseLastError = '';

  const dbUrl = cleanEnvValue(process.env.SUPABASE_DB_URL || process.env.DATABASE_URL);
  const isPostgresUrl = Boolean(
    dbUrl &&
      !isPlaceholderDatabaseUrl(dbUrl) &&
      (dbUrl.startsWith('postgres://') || dbUrl.startsWith('postgresql://'))
  );

  // Tier 1: Direct PostgreSQL connection (Supabase direct / pooler or Cloud Postgres)
  if (isPostgresUrl && dbUrl) {
    try {
      console.log('[DBMS] Connecting to PostgreSQL (Supabase / Cloud)...');
      const pool = new Pool({
        connectionString: dbUrl,
        ssl: buildPgSslConfig(dbUrl),
        max: 10,
        idleTimeoutMillis: 20000,
        connectionTimeoutMillis: 10000,
        keepAlive: true,
        keepAliveInitialDelayMillis: 10000,
      });

      pool.on('error', (err) => {
        console.warn('[DBMS] PostgreSQL pool error:', err.message);
      });

      const client = await pool.connect();
      try {
        await client.query(`
          CREATE TABLE IF NOT EXISTS stock_records (
            date VARCHAR(50) PRIMARY KEY,
            data JSONB NOT NULL,
            updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
          );
          CREATE TABLE IF NOT EXISTS battery_metadata (
            key VARCHAR(50) PRIMARY KEY,
            data JSONB NOT NULL,
            updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
          );
          CREATE TABLE IF NOT EXISTS battery_serials (
            serial_no VARCHAR(100) PRIMARY KEY,
            data JSONB NOT NULL,
            updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
          );
          CREATE TABLE IF NOT EXISTS audit_logs (
            id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
            action VARCHAR(100) NOT NULL,
            details JSONB,
            created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
          );
        `);

        await client.query(
          `INSERT INTO battery_metadata (key, data, updated_at)
           VALUES ('columns', $1, NOW())
           ON CONFLICT (key) DO NOTHING`,
          [JSON.stringify(DEFAULT_BATTERY_COLUMNS)]
        );
        await client.query(
          `INSERT INTO battery_metadata (key, data, updated_at)
           VALUES ('team_members', $1, NOW())
           ON CONFLICT (key) DO NOTHING`,
          [JSON.stringify(DEFAULT_TEAM_MEMBERS)]
        );
        const metaRes = await client.query(
          "SELECT data FROM battery_metadata WHERE key = 'system_meta'"
        );
        if (metaRes.rows.length > 0) {
          const parsedMeta =
            typeof metaRes.rows[0].data === 'string'
              ? JSON.parse(metaRes.rows[0].data)
              : metaRes.rows[0].data;
          if (parsedMeta?.resetEpoch) {
            currentResetEpoch = parsedMeta.resetEpoch;
            currentResetDateIST = parsedMeta.resetDateIST || currentResetDateIST;
          }
        }

        pgPool = pool;
        isPostgresConnected = true;
        supabaseLastError = '';
        lastVerifiedAt = new Date().toISOString();
        await syncEnvAdminPasscodeToDb();
        await getSessionSigningSecrets().catch((e) =>
          console.warn('[DBMS] Session signing secrets init warning:', e?.message || e)
        );
        console.log('[DBMS] Successfully connected to PostgreSQL database!');
        // Safety guard: never run destructive stock/serial purges or negative-stock rewrites automatically on startup.
        // Administrators can inspect discrepancies via the dry-run reconciliation report and approve explicitly.
        void ensureManufactured45TransferredOnceServer().catch((e) =>
          console.warn('[DBMS] Startup manufactured vehicle factory stock transfer warning:', e?.message || e)
        );
        scheduleStartupCloudBackupIfNeeded();
        return { type: 'postgresql', ready: true };
      } finally {
        client.release();
      }
    } catch (err: any) {
      supabaseLastError = err?.message || 'PostgreSQL connection unavailable';
      console.warn(
        '[DBMS] Direct PostgreSQL connection unavailable, checking @supabase/server HTTPS API:',
        supabaseLastError
      );
      if (pgPool) {
        await pgPool.end().catch(() => {});
      }
      isPostgresConnected = false;
      pgPool = null;
    }
  } else if (dbUrl && isPlaceholderDatabaseUrl(dbUrl)) {
    console.warn(
      '[DBMS] DATABASE_URL still contains the placeholder password; skipping direct TCP Postgres.'
    );
  }

  // Tier 2: @supabase/server HTTPS REST Client (SUPABASE_URL + SUPABASE_SECRET_KEY / SUPABASE_SERVICE_ROLE_KEY / SUPABASE_PUBLISHABLE_KEY)
  const supabaseUrl = cleanEnvValue(process.env.SUPABASE_URL);
  const rawSecretPrimary = cleanEnvValue(process.env.SUPABASE_SECRET_KEY);
  const rawServiceRole = cleanEnvValue(process.env.SUPABASE_SERVICE_ROLE_KEY);
  const secretKeysToTry = Array.from(
    new Set(
      [rawSecretPrimary, rawServiceRole].filter((k) => k && !isPlaceholderKey(k))
    )
  );
  const rawPublishableKey = cleanEnvValue(
    process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY
  );
  const publishableKey =
    rawPublishableKey && !isPlaceholderKey(rawPublishableKey) ? rawPublishableKey : '';

  supabaseJwksConfigured = Boolean(cleanEnvValue(process.env.SUPABASE_JWKS_URL) || supabaseUrl);

  const buildSupabaseClient = (mode: 'secret' | 'publishable', explicitKey?: string): SupabaseClient | null => {
    if (!supabaseUrl) return null;
    const key = explicitKey || (mode === 'secret' ? secretKeysToTry[0] : publishableKey);
    if (!key) return null;

    const isOpaqueApiKey = key.startsWith('sb_secret_') || key.startsWith('sb_publishable_');
    const customFetch: typeof fetch | undefined = isOpaqueApiKey
      ? (input, init) => {
          const headers = new Headers(init?.headers);
          if (headers.get('Authorization') === `Bearer ${key}`) {
            headers.delete('Authorization');
          }
          if (!headers.has('apikey')) {
            headers.set('apikey', key);
          }
          return fetch(input, { ...init, headers });
        }
      : undefined;

    const { data: resolvedEnv } = resolveSupabaseServerEnv({
      url: supabaseUrl,
      ...(mode === 'secret' ? { secretKeys: { default: key } } : { publishableKeys: { default: key } }),
    });

    if (resolvedEnv) {
      try {
        return mode === 'secret'
          ? createSupabaseAdminClient({
              env: resolvedEnv,
              supabaseOptions: customFetch ? { global: { fetch: customFetch } } : undefined,
            })
          : createSupabaseContextClient({
              env: resolvedEnv,
              supabaseOptions: customFetch ? { global: { fetch: customFetch } } : undefined,
            });
      } catch {
        // Fallback below for legacy JWT keys
      }
    }

    return createClient(supabaseUrl, key, {
      global: customFetch ? { fetch: customFetch } : undefined,
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });
  };

  if (supabaseUrl && (secretKeysToTry.length > 0 || publishableKey)) {
    supabaseProjectRef = parseSupabaseProjectRef(supabaseUrl);
    const candidates: Array<{ mode: 'secret' | 'publishable'; key: string; client: SupabaseClient }> = [];

    for (const sk of secretKeysToTry) {
      const c = buildSupabaseClient('secret', sk);
      if (c) candidates.push({ mode: 'secret', key: sk, client: c });
    }
    if (publishableKey) {
      const c = buildSupabaseClient('publishable', publishableKey);
      if (c) candidates.push({ mode: 'publishable', key: publishableKey, client: c });
    }

    let invalidSecretHint = '';

    for (const candidate of candidates) {
      try {
        const { error, status } = await candidate.client
          .from('stock_records')
          .select('date')
          .limit(1);

        if (!error) {
          supabaseClient = candidate.client;
          supabaseUsingSecretKey = candidate.mode === 'secret';
          try {
            await seedSupabaseBaseline(candidate.client);
            isSupabaseReady = true;
            supabaseNeedsSchema = false;
            supabaseNeedsServiceKey = false;
            supabaseLastError = '';
            lastVerifiedAt = new Date().toISOString();
            await syncEnvAdminPasscodeToDb();
            await getSessionSigningSecrets().catch((e) =>
              console.warn('[DBMS] Session signing secrets init warning:', e?.message || e)
            );
            console.log(
              `[DBMS] Connected to Supabase HTTPS REST API (${candidate.mode}):`,
              supabaseUrl
            );
            // Safety guard: never auto-purge inventory or serial histories at startup.
            void ensureManufactured45TransferredOnceServer().catch((e) =>
              console.warn('[DBMS] Startup manufactured vehicle factory stock transfer warning:', e?.message || e)
            );
            scheduleStartupCloudBackupIfNeeded();
            return { type: 'supabase_rest', ready: true };
          } catch (seedErr: any) {
            const seedCode = seedErr?.code || '';
            const seedMsg = seedErr?.message || 'Supabase baseline verification failed';
            supabaseLastError = [seedCode, seedMsg].filter(Boolean).join(' — ');
            if (seedCode === '42501' || seedMsg.toLowerCase().includes('row-level security') || seedMsg.toLowerCase().includes('permission denied')) {
              if (candidate.mode === 'secret') {
                supabaseNeedsSchema = true;
              } else {
                supabaseNeedsServiceKey = true;
              }
            }
            isSupabaseReady = false;
            console.warn('[DBMS] Supabase seed verification failed:', supabaseLastError);
          }
          continue;
        }

        const errCode = error.code || '';
        const errMsg = error.message || '';
        const formattedErr = [errCode, errMsg, status ? `HTTP ${status}` : '']
          .filter(Boolean)
          .join(' — ');

        // If a secret key is invalid (401 Invalid API key), try next candidate
        if (
          candidate.mode === 'secret' &&
          (status === 401 || errMsg.toLowerCase().includes('invalid api key'))
        ) {
          const looksValidFormat =
            candidate.key.startsWith('sb_secret_') || candidate.key.startsWith('eyJ');
          invalidSecretHint = looksValidFormat
            ? 'SUPABASE_SECRET_KEY was rejected by Supabase (401 Invalid API key) — verify you copied the unmasked active secret key for project ' +
              supabaseProjectRef
            : 'SUPABASE_SECRET_KEY does not match a Supabase secret key format (must start with sb_secret_ or eyJ...)';
          supabaseLastError = invalidSecretHint;
          console.warn('[DBMS]', invalidSecretHint);
          continue;
        }

        supabaseClient = candidate.client;
        supabaseUsingSecretKey = candidate.mode === 'secret';
        supabaseLastError = invalidSecretHint
          ? `${invalidSecretHint}; publishable fallback: ${formattedErr}`
          : formattedErr;

        if (
          errCode === 'PGRST205' ||
          errCode === '42P01' ||
          status === 404 ||
          errMsg.includes('schema cache') ||
          errMsg.includes('does not exist')
        ) {
          supabaseNeedsSchema = true;
          isSupabaseReady = false;
          console.warn(
            '[DBMS] Supabase project reachable, but tables are not created yet. Run supabase/migrations/20261122000000_init_stock_register.sql.'
          );
          break;
        }

        if (
          errCode === '42501' ||
          errCode === 'PGRST301' ||
          status === 401 ||
          status === 403 ||
          errMsg.toLowerCase().includes('permission') ||
          errMsg.toLowerCase().includes('row-level security') ||
          errMsg.toLowerCase().includes('api key')
        ) {
          if (candidate.mode === 'secret' && errCode === '42501') {
            supabaseNeedsSchema = true;
            supabaseNeedsServiceKey = false;
            supabaseLastError =
              'Secret key authenticated as service_role, but PostgreSQL table GRANT privileges are missing. Run GRANT USAGE ON SCHEMA public TO service_role and GRANT ALL ON TABLE ... TO service_role in Supabase SQL Editor.';
          } else {
            supabaseNeedsServiceKey = true;
          }
          isSupabaseReady = false;
          console.warn('[DBMS] Supabase access blocked:', supabaseLastError);
          break;
        }

        console.warn('[DBMS] Supabase check warning:', supabaseLastError);
      } catch (err: any) {
        supabaseLastError = err?.message || 'Connection failed';
        console.warn('[DBMS] Supabase HTTPS client init failed:', supabaseLastError);
      }
    }
  }

  // Tier 3: Persistent local JSON file ONLY allowed in non-production local dev when no remote DB is configured
  if (isStrictRemoteRequired()) {
    if (!hasRemoteDbEnvConfigured()) {
      supabaseLastError =
        'Production runtime requires SUPABASE_URL & SUPABASE_SECRET_KEY (or DATABASE_URL). Ephemeral local disk storage is disabled.';
    }
    console.warn(
      '[DBMS] Remote DB (Supabase/PostgreSQL) is required but disconnected:',
      supabaseLastError || 'Remote database unreachable'
    );
    return {
      type: 'file_dbms',
      ready: false,
      error: supabaseLastError || 'Remote database temporarily unreachable',
    };
  }

  readLocalFile();
  await syncEnvAdminPasscodeToDb();
  // Safety guard: never auto-purge inventory or serial histories at startup.
  await ensureManufactured45TransferredOnceServer().catch((e) =>
    console.warn('[DBMS] Startup manufactured vehicle factory stock transfer warning:', e?.message || e)
  );
  console.log('[DBMS] Using Local Mode JSON file (dev only) at:', DATA_FILE);
  return { type: 'file_dbms', ready: true, error: supabaseLastError || undefined };
  };

  initDbPromise = runInit();
  return initDbPromise;
}

export async function closeDbPool(): Promise<void> {
  const pool = pgPool;
  pgPool = null;
  isPostgresConnected = false;
  if (pool) {
    await pool.end().catch(() => {});
  }
}

export async function pingRemoteDb(force = false): Promise<ReturnType<typeof getDbStatus>> {
  const now = Date.now();
  if (!force && now - lastPingAt < 3000) {
    return getDbStatus();
  }
  if (pingInFlight) {
    return pingInFlight;
  }

  pingInFlight = (async () => {
    try {
      lastPingAt = Date.now();
      if (isPostgresConnected && pgPool) {
        try {
          await pgPool.query('SELECT 1');
          supabaseLastError = '';
          lastVerifiedAt = new Date().toISOString();
          return getDbStatus();
        } catch (err: any) {
          markRemoteDbFailure('postgresql', err);
        }
      }

      if (isSupabaseReady && supabaseClient) {
        try {
          const { error } = await supabaseClient
            .from('stock_records')
            .select('date')
            .limit(1);
          if (!error) {
            supabaseLastError = '';
            lastVerifiedAt = new Date().toISOString();
            return getDbStatus();
          }
          markRemoteDbFailure('supabase', error);
        } catch (err: any) {
          markRemoteDbFailure('supabase', err);
        }
      }

      if (hasRemoteDbEnvConfigured() && !isRemoteDbConfigured() && Date.now() - lastInitAttemptAt > 5000) {
        await initDb();
      }
      return getDbStatus();
    } finally {
      pingInFlight = null;
    }
  })();

  return pingInFlight;
}

export function getDbStatus() {
  const isPg = Boolean(isPostgresConnected && pgPool);
  const dbUrl = cleanEnvValue(process.env.SUPABASE_DB_URL || process.env.DATABASE_URL);
  const isPgUrl = Boolean(
    dbUrl &&
      !isPlaceholderDatabaseUrl(dbUrl) &&
      (dbUrl.startsWith('postgres://') || dbUrl.startsWith('postgresql://'))
  );
  const secretEnv = cleanEnvValue(
    process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY
  );
  const pubEnv = cleanEnvValue(
    process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY
  );
  const supabaseUrl = cleanEnvValue(process.env.SUPABASE_URL);
  const supabaseConfigured = Boolean(
    supabaseUrl &&
      ((secretEnv && !isPlaceholderKey(secretEnv)) || (pubEnv && !isPlaceholderKey(pubEnv)))
  );
  const remoteConfigured = isPgUrl || supabaseConfigured;
  const remoteRequired = isStrictRemoteRequired();
  const remoteConnected = isRemoteDbConfigured();

  let connectionState: 'supabase_connected' | 'disconnected' | 'local_mode' = 'local_mode';
  if (remoteConnected) {
    connectionState = 'supabase_connected';
  } else if (remoteRequired) {
    connectionState = 'disconnected';
  }

  let engine = 'Local Mode (Ephemeral JSON — Dev Only)';
  let storageLocation = DATA_FILE;

  if (isPg) {
    engine = 'Supabase Connected (PostgreSQL Direct)';
    storageLocation = 'Supabase PostgreSQL Database';
  } else if (isSupabaseReady && supabaseClient) {
    engine = `Supabase Connected (${supabaseProjectRef || 'Cloud PostgreSQL'})`;
    storageLocation = supabaseUrl || 'Supabase Cloud';
  } else if (connectionState === 'disconnected') {
    if (!remoteConfigured) {
      engine = 'Disconnected — Supabase Credentials Missing';
      storageLocation = 'None (Remote DB Required)';
    } else if (supabaseNeedsSchema) {
      engine = 'Disconnected — Supabase Schema Setup Required';
      storageLocation = supabaseUrl || 'Supabase Cloud';
    } else if (supabaseNeedsServiceKey) {
      engine = 'Disconnected — Supabase Key / Permissions Error';
      storageLocation = supabaseUrl || 'Supabase Cloud';
    } else {
      engine = 'Disconnected — Supabase Unreachable';
      storageLocation = supabaseUrl || 'Remote Database (Offline)';
    }
  }

  return {
    engine,
    connectionState,
    status: remoteConnected
      ? ('connected' as const)
      : connectionState === 'disconnected'
      ? ('disconnected' as const)
      : ('local_mode' as const),
    storage: getActiveStorageTarget(),
    postgresConnected: isPg,
    remoteConfigured,
    remoteRequired,
    remoteConnected,
    ephemeralStorageWarning: isProductionRuntime() && !remoteConnected,
    hasPostgresUrl: isPgUrl,
    supabaseConfigured,
    supabaseReady: isSupabaseReady,
    supabaseNeedsSchema,
    supabaseNeedsServiceKey,
    supabaseUsingSecretKey,
    supabaseJwksConfigured,
    supabaseLastError: supabaseLastError || undefined,
    remoteError: supabaseLastError || undefined,
    lastVerifiedAt: lastVerifiedAt || undefined,
    supabaseProjectRef:
      supabaseProjectRef || parseSupabaseProjectRef(supabaseUrl) || 'anaibpuhnxlwfeypprlb',
    storageLocation,
    resetEpoch: getResetEpoch(),
    resetDateIST: getResetDateIST(),
    cloudinary: getCloudinaryStatus(),
  };
}

function mergeServerTransactions(
  a: StockTransactionEntry[] = [],
  b: StockTransactionEntry[] = []
): StockTransactionEntry[] {
  const map = new Map<string, StockTransactionEntry>();
  const add = (tx: StockTransactionEntry) => {
    if (!tx || !tx.id) return;
    const prev = map.get(tx.id);
    if (!prev) {
      map.set(tx.id, tx);
    } else if (tx.performedBy && !prev.performedBy) {
      map.set(tx.id, { ...prev, ...tx });
    }
  };
  (Array.isArray(a) ? a : []).forEach(add);
  (Array.isArray(b) ? b : []).forEach(add);
  return Array.from(map.values()).sort((x, y) => parseTs(x.timestamp) - parseTs(y.timestamp));
}

function mergeNormalizedRecordMap(
  target: Record<string, DayRecord>,
  source: Record<string, DayRecord>
) {
  Object.entries(source || {}).forEach(([rawKey, rec]) => {
    if (!rec || !rec.date) return;
    const branchId = rec.branchId || DEFAULT_BRANCH_ID;
    const normalizedKey = getBatteryRecordKey(branchId, rec.date) || rawKey;
    const existing = target[normalizedKey];
    if (!existing) {
      target[normalizedKey] = { ...rec, branchId };
      return;
    }
    const combinedTx = mergeServerTransactions(existing.transactions, rec.transactions);
    if (existing.isAutoGenerated && !rec.isAutoGenerated) {
      target[normalizedKey] = combinedTx.length > 0 ? { ...rec, branchId, transactions: combinedTx } : { ...rec, branchId };
      return;
    }
    if (!existing.isAutoGenerated && rec.isAutoGenerated) {
      if (combinedTx.length > 0) {
        target[normalizedKey] = { ...existing, transactions: combinedTx };
      }
      return;
    }
    if (parseTs(rec.lastModified) > parseTs(existing.lastModified)) {
      target[normalizedKey] = combinedTx.length > 0 ? { ...rec, branchId, transactions: combinedTx } : { ...rec, branchId };
    } else if (combinedTx.length > (existing.transactions?.length || 0)) {
      target[normalizedKey] = { ...existing, transactions: combinedTx };
    }
  });
}

export async function getAllRecords(): Promise<Record<string, DayRecord>> {
  await assertRemoteDbReadyIfConfigured();

  if (isPostgresConnected && pgPool) {
    try {
      const res = await pgQueryWithRetry(
        'SELECT date, data FROM stock_records ORDER BY updated_at DESC'
      );
      lastVerifiedAt = new Date().toISOString();
      const remoteMap: Record<string, DayRecord> = {};
      res.rows.forEach((row) => {
        remoteMap[row.date] = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
      });
      const normalized: Record<string, DayRecord> = {};
      mergeNormalizedRecordMap(normalized, remoteMap);
      return normalized;
    } catch (err: any) {
      const msg = markRemoteDbFailure('postgresql', err);
      throw new RemoteDbUnavailableError(msg || 'PostgreSQL getAllRecords failed');
    }
  }

  if (isSupabaseReady && supabaseClient) {
    try {
      const data = await fetchAllSupabaseRows<{ date: string; data: any }>(
        'stock_records',
        'date, data',
        'updated_at',
        false
      );
      lastVerifiedAt = new Date().toISOString();
      const remoteMap: Record<string, DayRecord> = {};
      data.forEach((row: any) => {
        remoteMap[row.date] = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
      });
      const normalized: Record<string, DayRecord> = {};
      mergeNormalizedRecordMap(normalized, remoteMap);
      return normalized;
    } catch (error: any) {
      const msg = markRemoteDbFailure('supabase', error);
      console.error('[DBMS] Supabase getAllRecords error:', msg);
      throw new RemoteDbUnavailableError(msg || 'Supabase getAllRecords failed');
    }
  }

  if (isStrictRemoteRequired()) {
    throw new RemoteDbUnavailableError('Supabase database is disconnected.');
  }

  const local = readLocalFile();
  const normalized: Record<string, DayRecord> = {};
  mergeNormalizedRecordMap(normalized, local.records || {});
  return normalized;
}

export async function getRecord(date: string): Promise<DayRecord | null> {
  if (typeof date !== 'string' || !date.trim()) return null;
  await assertRemoteDbReadyIfConfigured();

  if (isPostgresConnected && pgPool) {
    const res = await pgQueryWithRetry('SELECT data FROM stock_records WHERE date = $1', [date]);
    if (res.rows.length > 0) {
      return typeof res.rows[0].data === 'string' ? JSON.parse(res.rows[0].data) : res.rows[0].data;
    }
    return null;
  }

  if (isSupabaseReady && supabaseClient) {
    const { data, error } = await supabaseClient
      .from('stock_records')
      .select('data')
      .eq('date', date)
      .maybeSingle();
    if (error) {
      console.error('[DBMS] Supabase getRecord error:', error.message);
      throw new Error(error.message || 'Supabase getRecord failed');
    }
    if (!data) return null;
    return typeof data.data === 'string' ? JSON.parse(data.data) : data.data;
  }

  const local = readLocalFile();
  return local.records[date] || null;
}

export interface SaveRecordResult {
  record: DayRecord;
  persistedToRemote: boolean;
  remoteError?: string;
  reconciledDeletedSerials?: string[];
}

export async function saveRecordWithStatus(
  record: DayRecord,
  actorLoginId?: string
): Promise<SaveRecordResult> {
  if (!record || typeof record.date !== 'string' || !record.date.trim()) {
    throw new Error('Valid record date is required');
  }

  const branchId =
    typeof record.branchId === 'string' && record.branchId.trim()
      ? record.branchId.trim()
      : DEFAULT_BRANCH_ID;
  const storageKey = getBatteryRecordKey(branchId, record.date);

  const lockResult: SaveRecordResult = await withDbKeyLock(`record:${storageKey}`, async () => {
    await assertRemoteDbReadyIfConfigured();

    const nowIso = new Date().toISOString();
    const cleanActor = actorLoginId ? String(actorLoginId).trim().toLowerCase() : '';

    const [prevRecord, columns] = await Promise.all([
      getRecord(storageKey),
      isStrictRemoteRequired()
        ? getColumns()
        : getColumns().catch(() => DEFAULT_BATTERY_COLUMNS),
    ]);
    const expectedStockSnapshot: SupabaseExpectedSnapshot = {
      exists: prevRecord !== null,
      data: prevRecord !== null ? deepCloneJson(prevRecord) : null,
    };

  const prevTxIds = new Set((prevRecord?.transactions || []).map((t) => t.id));
  const incomingTx = Array.isArray(record.transactions) ? record.transactions : [];
  const stampedIncomingTx: StockTransactionEntry[] = incomingTx.map((tx) =>
    prevTxIds.has(tx.id)
      ? tx
      : {
          ...tx,
          branchId: tx.branchId || branchId,
          performedBy: cleanActor || tx.performedBy || 'system',
        }
  );
  const mergedTx = mergeServerTransactions(prevRecord?.transactions || [], stampedIncomingTx);
  const newlyAddedTx = stampedIncomingTx.filter((tx) => !prevTxIds.has(tx.id));

  // Detect any IN/OUT delta not already captured by newlyAddedTx (e.g., direct ExcelGrid edits)
  const mainCols = (columns.length > 0 ? columns : DEFAULT_BATTERY_COLUMNS).filter(
    (c) => !isStandaloneBatteryColumn(c)
  );
  const trackedModels: Array<{ id: string; name: string }> = [
    ...mainCols.map((c) => ({ id: c.id, name: c.name })),
    { id: LEAD_ACID_BATTERY_COL_ID, name: getSpecialModelLabel(LEAD_ACID_BATTERY_COL_ID, 'battery', 'short') },
    { id: 'repair', name: 'OLD BATTERY FOR REPAIR' },
    { id: 'service', name: 'SERVICE BATTERY' },
  ];

  const hasNewTxFor = (modelId: string, isOut: boolean) =>
    newlyAddedTx.some(
      (t) =>
        t.modelId === modelId &&
        (isOut ? t.quantity < 0 || t.action === 'out' || t.action === 'repair_out' : t.quantity > 0)
    );

  const syntheticTx: StockTransactionEntry[] = [];
  const effectiveActor = cleanActor || record.lastModifiedBy || prevRecord?.lastModifiedBy || '';

  if (effectiveActor) {
    trackedModels.forEach((m) => {
      const prevIn = Number(prevRecord?.inStock?.[m.id] || 0);
      const nextIn = Number(record.inStock?.[m.id] || 0);
      const deltaIn = nextIn - prevIn;
      const inCause =
        (m.id === 'repair' ? record.repairInCause : record.inCause?.[m.id]) ||
        (isLeadAcidBatteryColumn(m.id) ? '' : record.totalInCause) ||
        '';

      if (deltaIn !== 0 && !hasNewTxFor(m.id, false)) {
        syntheticTx.push({
          id: `tx_srv_${Date.now()}_${m.id}_in_${Math.random().toString(36).slice(2, 6)}`,
          timestamp: nowIso,
          date: record.date,
          branchId,
          category: 'battery',
          action: m.id === 'repair' ? 'repair_in' : m.id === 'service' ? 'service' : 'in',
          modelId: m.id,
          modelName: m.name,
          quantity: deltaIn,
          cause: inCause || undefined,
          performedBy: effectiveActor,
        });
      } else if (deltaIn === 0 && nextIn > 0 && inCause) {
        // If user added/edited remarks right after changing quantity, attach remarks to latest matching entry by same actor
        const latestIdx = [...mergedTx]
          .reverse()
          .findIndex(
            (t) =>
              t.category === 'battery' &&
              t.modelId === m.id &&
              t.quantity > 0 &&
              t.performedBy === effectiveActor
          );
        if (latestIdx !== -1) {
          const actualIdx = mergedTx.length - 1 - latestIdx;
          mergedTx[actualIdx] = { ...mergedTx[actualIdx], cause: inCause };
        }
      }

      const prevOut = Number(prevRecord?.outStock?.[m.id] || 0);
      const nextOut = Number(record.outStock?.[m.id] || 0);
      const deltaOut = nextOut - prevOut;
      const outCause =
        (m.id === 'repair' ? record.repairOutCause : record.outCause?.[m.id]) ||
        (isLeadAcidBatteryColumn(m.id) ? '' : record.totalOutCause) ||
        '';

      if (deltaOut !== 0 && !hasNewTxFor(m.id, true)) {
        syntheticTx.push({
          id: `tx_srv_${Date.now()}_${m.id}_out_${Math.random().toString(36).slice(2, 6)}`,
          timestamp: nowIso,
          date: record.date,
          branchId,
          category: 'battery',
          action: m.id === 'repair' ? 'repair_out' : m.id === 'service' ? 'service' : 'out',
          modelId: m.id,
          modelName: m.name,
          quantity: deltaOut,
          cause: outCause || undefined,
          performedBy: effectiveActor,
        });
      } else if (deltaOut === 0 && nextOut !== 0 && outCause) {
        const latestIdx = [...mergedTx]
          .reverse()
          .findIndex(
            (t) =>
              t.category === 'battery' &&
              t.modelId === m.id &&
              t.quantity < 0 &&
              t.performedBy === effectiveActor
          );
        if (latestIdx !== -1) {
          const actualIdx = mergedTx.length - 1 - latestIdx;
          mergedTx[actualIdx] = { ...mergedTx[actualIdx], cause: outCause };
        }
      }
    });
  }

  const finalTransactions = mergeServerTransactions(mergedTx, syntheticTx).slice(-500);

  const hasMovementOrRemarks =
    finalTransactions.length > 0 ||
    Object.values(record.inStock || {}).some((v) => Number(v || 0) !== 0) ||
    Object.values(record.outStock || {}).some((v) => Number(v || 0) !== 0) ||
    Object.values(record.inCause || {}).some((v) => typeof v === 'string' && v.trim() !== '') ||
    Object.values(record.outCause || {}).some((v) => typeof v === 'string' && v.trim() !== '') ||
    Boolean(record.totalInCause?.trim()) ||
    Boolean(record.totalOutCause?.trim()) ||
    Boolean(record.repairInCause?.trim()) ||
    Boolean(record.repairOutCause?.trim()) ||
    Boolean(record.hasManualOpeningOverride);
  const preserveAuto = Boolean(record.isAutoGenerated && !hasMovementOrRemarks);

  const updatedRecord: DayRecord = {
    ...record,
    branchId,
    isAutoGenerated: preserveAuto,
    lastModified: preserveAuto
      ? record.lastModified || prevRecord?.lastModified || nowIso
      : nowIso,
    lastModifiedBy: cleanActor || record.lastModifiedBy || prevRecord?.lastModifiedBy,
    transactions: finalTransactions,
  };

  assertLedgerOutwardNotNegativeServer(
    prevRecord,
    updatedRecord,
    columns.length > 0 ? columns : DEFAULT_BATTERY_COLUMNS,
    'battery'
  );

  await assertRemoteDbReadyIfConfigured();

  let persistedToRemote = false;
  let remoteError: string | undefined;

  if (isPostgresConnected && pgPool) {
    try {
      const pgRes = expectedStockSnapshot.exists
        ? await pgQueryWithRetry(
            `UPDATE stock_records
             SET data = $2::jsonb, updated_at = NOW()
             WHERE date = $1 AND data IS NOT DISTINCT FROM $3::jsonb
             RETURNING date`,
            [storageKey, JSON.stringify(updatedRecord), JSON.stringify(expectedStockSnapshot.data)]
          )
        : await pgQueryWithRetry(
            `INSERT INTO stock_records (date, data, updated_at)
             VALUES ($1, $2::jsonb, NOW())
             ON CONFLICT (date) DO NOTHING
             RETURNING date`,
            [storageKey, JSON.stringify(updatedRecord)]
          );
      if ((pgRes.rowCount || 0) !== 1) {
        throw new ConcurrentWriteConflictError(
          `stock_records:${storageKey}`,
          expectedStockSnapshot.exists
            ? `Stale write rejected for stock record "${storageKey}" because it was modified concurrently. Refresh and retry.`
            : `A competing writer inserted stock record "${storageKey}" concurrently. Refresh and retry.`
        );
      }

      await withPgSavepoint(() =>
        pgQueryWithRetry('INSERT INTO audit_logs (action, details) VALUES ($1, $2)', [
          'SAVE_RECORD',
          JSON.stringify({
            key: storageKey,
            date: record.date,
            branchId,
            performedBy: updatedRecord.lastModifiedBy || 'system',
          }),
        ])
      ).catch(() => {});

      persistedToRemote = true;
      lastVerifiedAt = new Date().toISOString();
      supabaseLastError = '';
    } catch (err: any) {
      maybeRethrowPgConflictError(err, `stock_records:${storageKey}`);
      remoteError = markRemoteDbFailure('postgresql', err);
      console.error('[DBMS] PG saveRecord error:', remoteError);
    }
  } else if (isSupabaseReady && supabaseClient) {
    try {
      if (process.env.NODE_ENV !== 'production' && reconciliationTestAdapters.beforeRestWrite) {
        await reconciliationTestAdapters.beforeRestWrite({
          table: 'stock_records',
          key: storageKey,
          expectedExists: expectedStockSnapshot.exists,
        });
      }
      await callSupabaseConditionalWriteRpc(
        'rpc_conditional_write_stock_record',
        {
          p_date: storageKey,
          p_expected_exists: expectedStockSnapshot.exists,
          p_expected_data: expectedStockSnapshot.data,
          p_data: updatedRecord,
        },
        `stock_records:${storageKey}`
      );
      persistedToRemote = true;
      lastVerifiedAt = new Date().toISOString();
      supabaseLastError = '';
      supabaseClient
        .from('audit_logs')
        .insert({
          action: 'SAVE_RECORD',
          details: {
            key: storageKey,
            date: record.date,
            branchId,
            performedBy: updatedRecord.lastModifiedBy || 'system',
          },
        })
        .then(() => {}, () => {});
    } catch (err: any) {
      if (err instanceof ConcurrentWriteConflictError) {
        throw err;
      }
      remoteError = markRemoteDbFailure('supabase', err);
      console.error('[DBMS] Supabase saveRecord conditional RPC error:', remoteError);
    }
  }

  if (!isStrictRemoteRequired() || persistedToRemote) {
    mirrorToLocalFile((local) => {
      local.records[storageKey] = updatedRecord;
      local.logs.unshift({
        action: 'SAVE_RECORD',
        date: storageKey,
        performedBy: updatedRecord.lastModifiedBy || 'system',
        timestamp: updatedRecord.lastModified,
      });
      if (local.logs.length > 200) local.logs = local.logs.slice(0, 200);
    });
    scheduleCloudSpaceBackup(`saveRecord:${storageKey}`);
  }

  return {
    record: updatedRecord,
    persistedToRemote,
    remoteError,
  };
  });

  if (!isStrictRemoteRequired() || lockResult.persistedToRemote) {
    const recRes = await reconcileZeroStockAndExcessSerialsServer({
      categories: ['battery'],
      branchId,
    }).catch(() => ({ removedCount: 0, removed: [] as Array<{ serialNo: string }> }));
    if (recRes.removed.length > 0) {
      lockResult.reconciledDeletedSerials = recRes.removed.map((r) => r.serialNo);
    }
  }
  return lockResult;
}

export async function saveRecord(record: DayRecord, actorLoginId?: string): Promise<DayRecord> {
  const res = await saveRecordWithStatus(record, actorLoginId);
  return res.record;
}

export async function deleteRecord(date: string): Promise<{
  success: boolean;
  persistedToRemote: boolean;
  remoteError?: string;
  reconciledDeletedSerials?: string[];
}> {
  if (typeof date !== 'string' || !date.trim()) {
    return { success: false, persistedToRemote: false, remoteError: 'Valid record date is required' };
  }

  const parsedBranch = parseBatteryRecordKey(date).branchId;
  let lockRes: {
    success: boolean;
    persistedToRemote: boolean;
    remoteError?: string;
    reconciledDeletedSerials?: string[];
  };

  try {
    lockRes = await withDbKeyLock(`record:${date}`, async () => {
      await assertRemoteDbReadyIfConfigured();

      const persistTombstoneInsideTx = async () => {
        try {
          await recordSyncTombstone('record', date, parsedBranch, 'battery');
        } catch (err: any) {
          if (isStrictRemoteRequired()) {
            throw new Error(err?.message || 'Tombstone persistence failed');
          }
        }
      };

      if (isPostgresConnected && pgPool) {
        try {
          const existingRecord = await getRecord(date);
          if (existingRecord !== null) {
            const delRes = await pgQueryWithRetry(
              `DELETE FROM stock_records
               WHERE date = $1 AND data IS NOT DISTINCT FROM $2::jsonb
               RETURNING date`,
              [date, JSON.stringify(existingRecord)]
            );
            if ((delRes.rowCount || 0) !== 1) {
              throw new ConcurrentWriteConflictError(
                `stock_records:${date}`,
                `Stock record "${date}" was concurrently modified or deleted before delete. Refresh and retry.`
              );
            }
          }
          await persistTombstoneInsideTx();
          lastVerifiedAt = new Date().toISOString();
          supabaseLastError = '';
          scheduleCloudSpaceBackup(`deleteRecord:${date}`);
          return { success: true, persistedToRemote: true };
        } catch (err: any) {
          maybeRethrowPgConflictError(err, `stock_records:${date}`);
          if (isStrictRemoteRequired() && /tombstone/i.test(String(err?.message || ''))) {
            throw err;
          }
          const remoteError = markRemoteDbFailure('postgresql', err);
          console.error('[DBMS] PG deleteRecord error:', remoteError);
          if (pgTxStorage.getStore()) {
            throw err;
          }
          return { success: false, persistedToRemote: false, remoteError };
        }
      }

      if (isSupabaseReady && supabaseClient) {
        try {
          const existingRecord = await getRecord(date);
          if (existingRecord !== null) {
            if (process.env.NODE_ENV !== 'production' && reconciliationTestAdapters.beforeRestWrite) {
              await reconciliationTestAdapters.beforeRestWrite({
                table: 'stock_records',
                key: date,
                expectedExists: true,
              });
            }
            await callSupabaseConditionalWriteRpc(
              'rpc_conditional_delete_stock_record',
              {
                p_date: date,
                p_expected_data: deepCloneJson(existingRecord),
              },
              `stock_records:${date}`
            );
          }
          await persistTombstoneInsideTx();
          lastVerifiedAt = new Date().toISOString();
          supabaseLastError = '';
          scheduleCloudSpaceBackup(`deleteRecord:${date}`);
          return { success: true, persistedToRemote: true };
        } catch (err: any) {
          if (err instanceof ConcurrentWriteConflictError) {
            throw err;
          }
          if (isStrictRemoteRequired() && /tombstone/i.test(String(err?.message || ''))) {
            return { success: false, persistedToRemote: false, remoteError: err?.message || 'Tombstone persistence failed' };
          }
          const remoteError = markRemoteDbFailure('supabase', err);
          console.error('[DBMS] Supabase deleteRecord conditional RPC exception:', remoteError);
          return { success: false, persistedToRemote: false, remoteError };
        }
      }

      if (isStrictRemoteRequired()) {
        return {
          success: false,
          persistedToRemote: false,
          remoteError: supabaseLastError || 'Supabase database is disconnected.',
        };
      }

      mirrorToLocalFile((local) => {
        if (local.records[date]) {
          delete local.records[date];
        }
      });
      await persistTombstoneInsideTx();
      scheduleCloudSpaceBackup(`deleteRecord:${date}`);
      return { success: true, persistedToRemote: false };
    });
  } catch (err: any) {
    if (err instanceof ConcurrentWriteConflictError) {
      throw err;
    }
    return {
      success: false,
      persistedToRemote: false,
      remoteError: err?.message || 'Remote database delete failed',
    };
  }

  if (lockRes.success) {
    try {
      const recRes = await reconcileZeroStockAndExcessSerialsServer({
        categories: ['battery'],
        branchId: parsedBranch,
      });
      if (recRes.removed.length > 0) {
        return {
          ...lockRes,
          reconciledDeletedSerials: recRes.removed.map((r) => r.serialNo),
        };
      }
    } catch (err: any) {
      if (isStrictRemoteRequired()) {
        return {
          success: false,
          persistedToRemote: false,
          remoteError: err?.message || 'Tombstone persistence failed',
        };
      }
    }
  }
  return lockRes;
}

export async function getColumns(): Promise<BatteryColumn[]> {
  await assertRemoteDbReadyIfConfigured();

  const stripLeadAcid = (cols: BatteryColumn[]) => {
    if (!Array.isArray(cols) || cols.length === 0) return DEFAULT_BATTERY_COLUMNS;
    const filtered = cols.filter((c) => !isStandaloneBatteryColumn(c));
    return filtered.length > 0 ? filtered : DEFAULT_BATTERY_COLUMNS;
  };

  if (isPostgresConnected && pgPool) {
    const res = await pgQueryWithRetry("SELECT data FROM battery_metadata WHERE key = 'columns'");
    recordSupabaseMetaReadSnapshot('columns', res.rows.length > 0, res.rows[0]?.data);
    if (res.rows.length > 0 && res.rows[0].data) {
      const cols = typeof res.rows[0].data === 'string' ? JSON.parse(res.rows[0].data) : res.rows[0].data;
      if (Array.isArray(cols) && cols.length > 0) return stripLeadAcid(cols);
    }
    return DEFAULT_BATTERY_COLUMNS;
  }

  if (isSupabaseReady && supabaseClient) {
    const { data, error } = await supabaseClient
      .from('battery_metadata')
      .select('data')
      .eq('key', 'columns')
      .maybeSingle();
    if (error) {
      console.error('[DBMS] Supabase getColumns error:', error.message);
      throw new Error(error.message || 'Supabase getColumns failed');
    }
    recordSupabaseMetaReadSnapshot('columns', Boolean(data?.data), data?.data);
    if (data?.data) {
      const cols = typeof data.data === 'string' ? JSON.parse(data.data) : data.data;
      if (Array.isArray(cols) && cols.length > 0) return stripLeadAcid(cols);
    }
    return DEFAULT_BATTERY_COLUMNS;
  }

  const local = readLocalFile();
  return stripLeadAcid(local.columns || DEFAULT_BATTERY_COLUMNS);
}

export async function saveColumnsWithStatus(
  columns: BatteryColumn[]
): Promise<{ columns: BatteryColumn[]; persistedToRemote: boolean; remoteError?: string }> {
  const sanitized = (Array.isArray(columns) ? columns : []).filter(
    (c) => !isStandaloneBatteryColumn(c)
  );
  const res = await writeMetadataValue('columns', sanitized, 'saveColumns');
  if (!isStrictRemoteRequired() || res.persistedToRemote) {
    mirrorToLocalFile((local) => {
      local.columns = sanitized;
    });
  }
  return { columns: sanitized, persistedToRemote: res.persistedToRemote, remoteError: res.remoteError };
}

export async function saveColumns(columns: BatteryColumn[]): Promise<BatteryColumn[]> {
  const res = await saveColumnsWithStatus(columns);
  return res.columns;
}

export async function getTeamMembers(): Promise<TeamMember[]> {
  await assertRemoteDbReadyIfConfigured();

  if (isPostgresConnected && pgPool) {
    const res = await pgQueryWithRetry("SELECT data FROM battery_metadata WHERE key = 'team_members'");
    recordSupabaseMetaReadSnapshot('team_members', res.rows.length > 0, res.rows[0]?.data);
    if (res.rows.length > 0 && res.rows[0].data) {
      const team = typeof res.rows[0].data === 'string' ? JSON.parse(res.rows[0].data) : res.rows[0].data;
      if (Array.isArray(team)) return team;
    }
    return DEFAULT_TEAM_MEMBERS;
  }

  if (isSupabaseReady && supabaseClient) {
    const { data, error } = await supabaseClient
      .from('battery_metadata')
      .select('data')
      .eq('key', 'team_members')
      .maybeSingle();
    if (error) {
      console.error('[DBMS] Supabase getTeamMembers error:', error.message);
      throw new Error(error.message || 'Supabase getTeamMembers failed');
    }
    recordSupabaseMetaReadSnapshot('team_members', Boolean(data?.data), data?.data);
    if (data?.data) {
      const team = typeof data.data === 'string' ? JSON.parse(data.data) : data.data;
      if (Array.isArray(team)) return team;
    }
    return DEFAULT_TEAM_MEMBERS;
  }

  const local = readLocalFile();
  return local.teamMembers || DEFAULT_TEAM_MEMBERS;
}

export async function saveTeamMembersWithStatus(
  team: TeamMember[]
): Promise<{ team: TeamMember[]; persistedToRemote: boolean; remoteError?: string }> {
  const res = await writeMetadataValue('team_members', team, 'saveTeamMembers');
  if (!isStrictRemoteRequired() || res.persistedToRemote) {
    mirrorToLocalFile((local) => {
      local.teamMembers = team;
    });
  }
  return { team, persistedToRemote: res.persistedToRemote, remoteError: res.remoteError };
}

export async function saveTeamMembers(team: TeamMember[]): Promise<TeamMember[]> {
  const res = await saveTeamMembersWithStatus(team);
  return res.team;
}

export async function logAudit(action: string, details: any) {
  if (isPostgresConnected && pgPool) {
    try {
      await withPgSavepoint(() =>
        pgQueryWithRetry('INSERT INTO audit_logs (action, details) VALUES ($1, $2)', [
          action,
          JSON.stringify(details),
        ])
      );
      return;
    } catch {
      // ignore if DB transiently fails during non-critical audit log
    }
  }

  if (isSupabaseReady && supabaseClient) {
    try {
      const { error } = await supabaseClient.from('audit_logs').insert({
        action,
        details,
      });
      if (!error) return;
    } catch {
      // ignore if DB transiently fails during non-critical audit log
    }
  }

  if (isStrictRemoteRequired()) {
    return;
  }

  const local = readLocalFile();
  local.logs.unshift({ action, details, timestamp: new Date().toISOString() });
  if (local.logs.length > 100) local.logs = local.logs.slice(0, 100);
  writeLocalFile(local);
}

// Battery Serial & Batch Tracker DBMS Functions
export async function getAllSerials(): Promise<Record<string, BatterySerialItem>> {
  await assertRemoteDbReadyIfConfigured();

  if (isPostgresConnected && pgPool) {
    try {
      const res = await pgQueryWithRetry(
        'SELECT serial_no, data FROM battery_serials ORDER BY updated_at DESC'
      );
      lastVerifiedAt = new Date().toISOString();
      const map: Record<string, BatterySerialItem> = {};
      res.rows.forEach((r) => {
        map[r.serial_no] = typeof r.data === 'string' ? JSON.parse(r.data) : r.data;
      });
      return map;
    } catch (err: any) {
      const msg = markRemoteDbFailure('postgresql', err);
      throw new RemoteDbUnavailableError(msg || 'PostgreSQL getAllSerials failed');
    }
  }

  if (isSupabaseReady && supabaseClient) {
    try {
      const data = await fetchAllSupabaseRows<{ serial_no: string; data: any }>(
        'battery_serials',
        'serial_no, data',
        'updated_at',
        false
      );
      lastVerifiedAt = new Date().toISOString();
      const map: Record<string, BatterySerialItem> = {};
      data.forEach((r: any) => {
        map[r.serial_no] = typeof r.data === 'string' ? JSON.parse(r.data) : r.data;
      });
      return map;
    } catch (error: any) {
      const msg = markRemoteDbFailure('supabase', error);
      console.error('[DBMS] Supabase getAllSerials error:', msg);
      throw new RemoteDbUnavailableError(msg || 'Supabase getAllSerials failed');
    }
  }

  if (isStrictRemoteRequired()) {
    throw new RemoteDbUnavailableError('Supabase database is disconnected.');
  }

  const local = readLocalFile();
  return local.serials || {};
}

export async function getSerial(serialNo: string): Promise<BatterySerialItem | null> {
  if (typeof serialNo !== 'string' || !serialNo.trim()) return null;
  const clean = serialNo.trim();
  const norm = clean.toUpperCase();
  await assertRemoteDbReadyIfConfigured();

  if (isPostgresConnected && pgPool) {
    const res =
      norm !== clean
        ? await pgQueryWithRetry(
            'SELECT data FROM battery_serials WHERE serial_no = $1 OR serial_no = $2 ORDER BY (serial_no = $1) DESC LIMIT 1',
            [norm, clean]
          )
        : await pgQueryWithRetry('SELECT data FROM battery_serials WHERE serial_no = $1', [norm]);
    if (res.rows.length > 0) {
      return typeof res.rows[0].data === 'string' ? JSON.parse(res.rows[0].data) : res.rows[0].data;
    }
    return null;
  }

  if (isSupabaseReady && supabaseClient) {
    let { data, error } = await supabaseClient
      .from('battery_serials')
      .select('data')
      .eq('serial_no', norm)
      .maybeSingle();
    if (!error && !data && norm !== clean) {
      const fallback = await supabaseClient
        .from('battery_serials')
        .select('data')
        .eq('serial_no', clean)
        .maybeSingle();
      data = fallback.data;
      error = fallback.error;
    }
    if (error) {
      console.error('[DBMS] Supabase getSerial error:', error.message);
      throw new Error(error.message || 'Supabase getSerial failed');
    }
    if (!data) return null;
    return typeof data.data === 'string' ? JSON.parse(data.data) : data.data;
  }

  const local = readLocalFile();
  return local.serials?.[norm] || local.serials?.[clean] || local.serials?.[serialNo] || null;
}

function applySerialActorAttribution(
  item: BatterySerialItem,
  prevItem: BatterySerialItem | null | undefined,
  actorLoginId?: string
): BatterySerialItem {
  const cleanActor = actorLoginId ? String(actorLoginId).trim().toLowerCase() : '';
  const prevHistory = Array.isArray(prevItem?.history) ? prevItem!.history : [];
  const prevEventIds = new Set(prevHistory.map((e) => e.id));
  const incomingHistory = Array.isArray(item.history) ? item.history : [];

  const mergedEventsMap = new Map<string, BatteryMovementEvent>();
  prevHistory.forEach((e) => {
    if (e && e.id) mergedEventsMap.set(e.id, e);
  });
  incomingHistory.forEach((e) => {
    if (!e) return;
    const key = e.id || `${e.date}|${e.type}|${e.timestamp}`;
    if (prevEventIds.has(e.id)) {
      const prevEvt = mergedEventsMap.get(e.id)!;
      mergedEventsMap.set(e.id, {
        ...e,
        performedBy: prevEvt.performedBy || e.performedBy || cleanActor || undefined,
      });
    } else {
      mergedEventsMap.set(key, {
        ...e,
        performedBy: cleanActor || e.performedBy || undefined,
      });
    }
  });

  const mergedHistory = Array.from(mergedEventsMap.values());
  const isReInwardFromDispatched =
    prevItem?.status === 'dispatched' && item.status !== 'dispatched';
  const isNewInward =
    !prevItem ||
    isReInwardFromDispatched ||
    (!prevItem.inwardDate && Boolean(item.inwardDate));
  const isRelocatedToNewBranch = Boolean(
    item.branchId && prevItem?.branchId && item.branchId.trim() !== prevItem.branchId.trim()
  );
  const becameDispatched =
    (item.status === 'dispatched' && prevItem?.status !== 'dispatched') ||
    (!prevItem?.outwardDate && Boolean(item.outwardDate));

  const cleanLot = (val?: string | null) => {
    const c = String(val || '')
      .trim()
      .toUpperCase()
      .replace(/\s+/g, ' ');
    return c || undefined;
  };
  const resolvedChassisNo = item.chassisNo?.trim().toUpperCase() || prevItem?.chassisNo;
  const resolvedMotorNo = item.motorNo?.trim().toUpperCase() || prevItem?.motorNo;
  const resolvedControllerNo = item.controllerNo?.trim().toUpperCase() || prevItem?.controllerNo;
  const resolvedBatchNo = item.batchNo || prevItem?.batchNo;
  const resolvedContainerLotNo = cleanLot(item.containerLotNo) || cleanLot(prevItem?.containerLotNo);
  const resolvedChassisLotNo = cleanLot(item.chassisLotNo) || cleanLot(prevItem?.chassisLotNo);
  const resolvedMotorLotNo = cleanLot(item.motorLotNo) || cleanLot(prevItem?.motorLotNo);
  const resolvedControllerLotNo = cleanLot(item.controllerLotNo) || cleanLot(prevItem?.controllerLotNo);

  const isPresentlyActive = item.status !== 'dispatched';

  return {
    ...item,
    ...(resolvedChassisNo ? { chassisNo: resolvedChassisNo } : {}),
    ...(resolvedMotorNo ? { motorNo: resolvedMotorNo } : {}),
    ...(resolvedControllerNo ? { controllerNo: resolvedControllerNo } : {}),
    ...(resolvedBatchNo ? { batchNo: resolvedBatchNo } : {}),
    ...(resolvedContainerLotNo ? { containerLotNo: resolvedContainerLotNo } : {}),
    ...(resolvedChassisLotNo ? { chassisLotNo: resolvedChassisLotNo } : {}),
    ...(resolvedMotorLotNo ? { motorLotNo: resolvedMotorLotNo } : {}),
    ...(resolvedControllerLotNo ? { controllerLotNo: resolvedControllerLotNo } : {}),
    inwardBy:
      (isRelocatedToNewBranch || isReInwardFromDispatched) && isPresentlyActive
        ? cleanActor || item.inwardBy || prevItem?.inwardBy
        : prevItem?.inwardBy || (isNewInward ? cleanActor || item.inwardBy : item.inwardBy),
    outwardDate: isPresentlyActive ? undefined : item.outwardDate || prevItem?.outwardDate,
    outwardCause: isPresentlyActive ? undefined : item.outwardCause || prevItem?.outwardCause,
    outwardPartner: isPresentlyActive ? undefined : item.outwardPartner || prevItem?.outwardPartner,
    outwardBy: isPresentlyActive
      ? undefined
      : becameDispatched
      ? cleanActor || item.outwardBy || prevItem?.outwardBy
      : item.outwardBy || prevItem?.outwardBy,
    lastUpdatedBy: cleanActor || item.lastUpdatedBy || prevItem?.lastUpdatedBy,
    lastModified: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    history: mergedHistory,
  };
}

export async function saveSerialWithStatus(
  item: BatterySerialItem,
  actorLoginId?: string,
  options?: { enforceStockCapacity?: boolean; rejectIfCurrentlyActive?: boolean }
): Promise<{ item: BatterySerialItem; persistedToRemote: boolean; remoteError?: string }> {
  const normalizedSerial = assertStrictRealSerialItem(item, 'battery');
  const normalizedItem: BatterySerialItem = { ...item, serialNo: normalizedSerial };

  return withDbKeyLock(`serial:${normalizedSerial}`, async () => {
    await assertRemoteDbReadyIfConfigured();

    const prevNormItem = await getSerial(normalizedSerial);
    const prevItem =
      prevNormItem ||
      (normalizedSerial !== item.serialNo ? await getSerial(item.serialNo) : null);
    const expectedSerialSnapshot: SupabaseExpectedSnapshot = {
      exists: prevNormItem !== null,
      data: prevNormItem !== null ? deepCloneJson(prevNormItem) : null,
    };
    const attributedItem = applySerialActorAttribution(normalizedItem, prevItem, actorLoginId);

    if (attributedItem.status !== 'dispatched') {
      const existingAll = options?.enforceStockCapacity
        ? await getAllSerials()
        : prevItem
        ? { [prevItem.serialNo.trim().toUpperCase()]: prevItem }
        : {};
      assertNoActiveSerialConflictServer('battery', [attributedItem], existingAll, options);
      if (options?.enforceStockCapacity) {
        await assertSerialStockCapacityServer('battery', [attributedItem], existingAll);
      }
    } else {
      assertValidOutwardSerialsServer(
        'battery',
        [attributedItem],
        prevItem ? { [prevItem.serialNo.trim().toUpperCase()]: prevItem } : {}
      );
    }

    let persistedToRemote = false;
    let remoteError: string | undefined;

    if (isPostgresConnected && pgPool) {
      try {
        const pgRes = expectedSerialSnapshot.exists
          ? await pgQueryWithRetry(
              `UPDATE battery_serials
               SET data = $2::jsonb, updated_at = NOW()
               WHERE serial_no = $1 AND data IS NOT DISTINCT FROM $3::jsonb
               RETURNING serial_no`,
              [
                attributedItem.serialNo,
                JSON.stringify(attributedItem),
                JSON.stringify(expectedSerialSnapshot.data),
              ]
            )
          : await pgQueryWithRetry(
              `INSERT INTO battery_serials (serial_no, data, updated_at)
               VALUES ($1, $2::jsonb, NOW())
               ON CONFLICT (serial_no) DO NOTHING
               RETURNING serial_no`,
              [attributedItem.serialNo, JSON.stringify(attributedItem)]
            );
        if ((pgRes.rowCount || 0) !== 1) {
          throw new ConcurrentWriteConflictError(
            `battery_serials:${attributedItem.serialNo}`,
            expectedSerialSnapshot.exists
              ? `Stale write rejected for battery serial "${attributedItem.serialNo}" because it was modified concurrently. Refresh and retry.`
              : `A competing writer inserted battery serial "${attributedItem.serialNo}" concurrently. Refresh and retry.`
          );
        }
        persistedToRemote = true;
        lastVerifiedAt = new Date().toISOString();
        supabaseLastError = '';
      } catch (err: any) {
        maybeRethrowPgConflictError(err, `battery_serials:${attributedItem.serialNo}`);
        remoteError = markRemoteDbFailure('postgresql', err);
        console.error('[DBMS] PG saveSerial error:', remoteError);
      }
    } else if (isSupabaseReady && supabaseClient) {
      try {
        if (process.env.NODE_ENV !== 'production' && reconciliationTestAdapters.beforeRestWrite) {
          await reconciliationTestAdapters.beforeRestWrite({
            table: 'battery_serials',
            key: attributedItem.serialNo,
            expectedExists: expectedSerialSnapshot.exists,
          });
        }
        await callSupabaseConditionalWriteRpc(
          'rpc_conditional_write_battery_serial',
          {
            p_serial_no: attributedItem.serialNo,
            p_expected_exists: expectedSerialSnapshot.exists,
            p_expected_data: expectedSerialSnapshot.data,
            p_data: attributedItem,
          },
          `battery_serials:${attributedItem.serialNo}`
        );
        persistedToRemote = true;
        lastVerifiedAt = new Date().toISOString();
        supabaseLastError = '';
      } catch (err: any) {
        if (err instanceof ConcurrentWriteConflictError) {
          throw err;
        }
        remoteError = markRemoteDbFailure('supabase', err);
        console.error('[DBMS] Supabase saveSerial conditional RPC error:', remoteError);
      }
    }

    if (!isStrictRemoteRequired() || persistedToRemote) {
      mirrorToLocalFile((local) => {
        local.serials = local.serials || {};
        local.serials[attributedItem.serialNo] = attributedItem;
      });
      scheduleCloudSpaceBackup(`saveSerial:${attributedItem.serialNo}`);
    }
    return { item: attributedItem, persistedToRemote, remoteError };
  });
}

export async function saveSerial(
  item: BatterySerialItem,
  actorLoginId?: string
): Promise<BatterySerialItem> {
  const res = await saveSerialWithStatus(item, actorLoginId);
  return res.item;
}

export async function bulkSaveSerialsWithStatus(
  items: BatterySerialItem[],
  actorLoginId?: string,
  options?: { enforceStockCapacity?: boolean; rejectIfCurrentlyActive?: boolean }
): Promise<{ items: BatterySerialItem[]; persistedToRemote: boolean; remoteError?: string }> {
  if (!Array.isArray(items)) {
    throw createSerialCapacityError('Strict rule: serial items payload must be an array.');
  }
  if (items.length === 0) {
    await assertRemoteDbReadyIfConfigured();
    return { items: [], persistedToRemote: isRemoteDbConfigured() };
  }
  const validItems = items.map((item) => ({
    ...item,
    serialNo: assertStrictRealSerialItem(item, 'battery'),
  }));
  const seenBatch = new Set<string>();
  for (const it of validItems) {
    if (seenBatch.has(it.serialNo)) {
      throw createSerialCapacityError(`Strict rule: duplicate serial number "${it.serialNo}" in batch.`);
    }
    seenBatch.add(it.serialNo);
  }

  return withDbKeyLock('serials:bulk', async () => {
    await assertRemoteDbReadyIfConfigured();

    const existingAll = await getAllSerials();
    const existingByUpper: Record<string, BatterySerialItem> = {};
    Object.entries(existingAll).forEach(([k, v]) => {
      if (v) existingByUpper[(v.serialNo || k).trim().toUpperCase()] = v;
    });
    const attributedItems = validItems.map((item) =>
      applySerialActorAttribution(item, existingByUpper[item.serialNo], actorLoginId)
    );

    assertNoActiveSerialConflictServer('battery', attributedItems, existingAll, options);
    assertValidOutwardSerialsServer('battery', attributedItems, existingAll);
    if (options?.enforceStockCapacity) {
      await assertSerialStockCapacityServer('battery', attributedItems, existingAll);
    }

    let persistedToRemote = false;
    let remoteError: string | undefined;

    if (isPostgresConnected && pgPool) {
      const writeBulkItemsPg = async (client: pg.PoolClient) => {
        for (const item of attributedItems) {
          const prevExact = Object.prototype.hasOwnProperty.call(existingAll, item.serialNo)
            ? existingAll[item.serialNo]
            : undefined;
          const pgRes =
            prevExact !== undefined
              ? await client.query(
                  `UPDATE battery_serials
                   SET data = $2::jsonb, updated_at = NOW()
                   WHERE serial_no = $1 AND data IS NOT DISTINCT FROM $3::jsonb
                   RETURNING serial_no`,
                  [item.serialNo, JSON.stringify(item), JSON.stringify(prevExact)]
                )
              : await client.query(
                  `INSERT INTO battery_serials (serial_no, data, updated_at)
                   VALUES ($1, $2::jsonb, NOW())
                   ON CONFLICT (serial_no) DO NOTHING
                   RETURNING serial_no`,
                  [item.serialNo, JSON.stringify(item)]
                );
          if ((pgRes.rowCount || 0) !== 1) {
            throw new ConcurrentWriteConflictError(
              `battery_serials:${item.serialNo}`,
              prevExact !== undefined
                ? `Stale bulk write rejected for battery serial "${item.serialNo}" because it was modified concurrently. Refresh and retry.`
                : `A competing writer inserted battery serial "${item.serialNo}" concurrently. Refresh and retry.`
            );
          }
        }
      };

      try {
        await runInPgMaintenanceTx('battery_serials:bulk', async (client) => {
          await writeBulkItemsPg(client);
        });
        persistedToRemote = true;
        lastVerifiedAt = new Date().toISOString();
        supabaseLastError = '';
      } catch (err: any) {
        maybeRethrowPgConflictError(err, 'battery_serials:bulk');
        remoteError = markRemoteDbFailure('postgresql', err);
        console.error('[DBMS] PG bulkSaveSerials error:', remoteError);
      }
    } else if (isSupabaseReady && supabaseClient) {
      try {
        const itemsPayload = attributedItems.map((item) => {
          const prevExact = Object.prototype.hasOwnProperty.call(existingAll, item.serialNo)
            ? existingAll[item.serialNo]
            : undefined;
          return {
            serialNo: item.serialNo,
            expectedExists: prevExact !== undefined,
            expectedData: prevExact !== undefined ? deepCloneJson(prevExact) : null,
            data: item,
          };
        });
        if (process.env.NODE_ENV !== 'production' && reconciliationTestAdapters.beforeRestWrite) {
          await reconciliationTestAdapters.beforeRestWrite({
            table: 'battery_serials',
            key: itemsPayload.map((x) => x.serialNo).join(','),
            expectedExists: itemsPayload.some((x) => x.expectedExists),
          });
        }
        await callSupabaseConditionalWriteRpc(
          'rpc_conditional_bulk_write_battery_serials',
          { p_items: itemsPayload },
          `battery_serials:bulk(${itemsPayload.length})`
        );
        persistedToRemote = true;
        lastVerifiedAt = new Date().toISOString();
        supabaseLastError = '';
      } catch (err: any) {
        if (err instanceof ConcurrentWriteConflictError) {
          throw err;
        }
        remoteError = markRemoteDbFailure('supabase', err);
        console.error('[DBMS] Supabase bulkSaveSerials conditional RPC error:', remoteError);
      }
    }

    if (!isStrictRemoteRequired() || persistedToRemote) {
      mirrorToLocalFile((local) => {
        local.serials = local.serials || {};
        attributedItems.forEach((item) => {
          local.serials[item.serialNo] = item;
        });
      });
      scheduleCloudSpaceBackup(`bulkSaveSerials:${attributedItems.length}`);
    }
    return { items: attributedItems, persistedToRemote, remoteError };
  });
}

export async function bulkSaveSerials(
  items: BatterySerialItem[],
  actorLoginId?: string
): Promise<BatterySerialItem[]> {
  const res = await bulkSaveSerialsWithStatus(items, actorLoginId);
  return res.items;
}

export async function deleteSerial(
  serialNo: string,
  branchIdHint?: string
): Promise<{
  success: boolean;
  persistedToRemote: boolean;
  remoteError?: string;
}> {
  if (typeof serialNo !== 'string' || !serialNo.trim()) {
    return { success: false, persistedToRemote: false, remoteError: 'Valid serialNo is required' };
  }
  const cleanRaw = serialNo.trim();
  const normKey = cleanRaw.toUpperCase();

  try {
    return await withDbKeyLock(`serial:${normKey}`, async () => {
      await assertRemoteDbReadyIfConfigured();

      const existingSerial = await getSerial(normKey);
      const targetKey = existingSerial?.serialNo || normKey;
      let resolvedBranch = branchIdHint || existingSerial?.branchId || undefined;

      let tombstoneErrorThrown = false;
      const persistTombstoneInsideTx = async () => {
        try {
          await recordSyncTombstone('serial', normKey, resolvedBranch, 'battery');
        } catch (err: any) {
          if (isStrictRemoteRequired()) {
            tombstoneErrorThrown = true;
            throw new Error(err?.message || 'Tombstone persistence failed');
          }
        }
      };

      const cleanLocalMirror = () => {
        mirrorToLocalFile((local) => {
          if (local.serials) {
            delete local.serials[normKey];
            delete local.serials[cleanRaw];
            delete local.serials[targetKey];
          }
        });
      };

      if (isPostgresConnected && pgPool) {
        try {
          if (existingSerial !== null) {
            const delRes = await pgQueryWithRetry(
              `DELETE FROM battery_serials
               WHERE serial_no = $1 AND data IS NOT DISTINCT FROM $2::jsonb
               RETURNING serial_no`,
              [targetKey, JSON.stringify(existingSerial)]
            );
            if ((delRes.rowCount ?? 0) !== 1) {
              throw new ConcurrentWriteConflictError(
                `battery_serials:${normKey}`,
                `Battery serial "${normKey}" was concurrently modified or deleted before delete. Refresh and retry.`
              );
            }
            await persistTombstoneInsideTx();
          }
          cleanLocalMirror();
          lastVerifiedAt = new Date().toISOString();
          supabaseLastError = '';
          scheduleCloudSpaceBackup(`deleteSerial:${normKey}`);
          return { success: true, persistedToRemote: true };
        } catch (err: any) {
          maybeRethrowPgConflictError(err, `battery_serials:${normKey}`);
          if (isStrictRemoteRequired() && (tombstoneErrorThrown || /tombstone/i.test(String(err?.message || '')))) {
            throw err;
          }
          const remoteError = markRemoteDbFailure('postgresql', err);
          console.error('[DBMS] PG deleteSerial error:', remoteError);
          if (pgTxStorage.getStore()) {
            throw err;
          }
          return { success: false, persistedToRemote: false, remoteError };
        }
      }

      if (isSupabaseReady && supabaseClient) {
        try {
          if (existingSerial !== null) {
            if (process.env.NODE_ENV !== 'production' && reconciliationTestAdapters.beforeRestWrite) {
              await reconciliationTestAdapters.beforeRestWrite({
                table: 'battery_serials',
                key: targetKey,
                expectedExists: true,
              });
            }
            await callSupabaseConditionalWriteRpc(
              'rpc_conditional_delete_battery_serial',
              {
                p_serial_no: targetKey,
                p_expected_data: deepCloneJson(existingSerial),
              },
              `battery_serials:${normKey}`
            );
          }
          await persistTombstoneInsideTx();
          cleanLocalMirror();
          lastVerifiedAt = new Date().toISOString();
          supabaseLastError = '';
          scheduleCloudSpaceBackup(`deleteSerial:${normKey}`);
          return { success: true, persistedToRemote: true };
        } catch (err: any) {
          if (err instanceof ConcurrentWriteConflictError) {
            throw err;
          }
          if (isStrictRemoteRequired() && (tombstoneErrorThrown || /tombstone/i.test(String(err?.message || '')))) {
            return { success: false, persistedToRemote: false, remoteError: err?.message || 'Tombstone persistence failed' };
          }
          const remoteError = markRemoteDbFailure('supabase', err);
          console.error('[DBMS] Supabase deleteSerial conditional RPC exception:', remoteError);
          return { success: false, persistedToRemote: false, remoteError };
        }
      }

      if (isStrictRemoteRequired()) {
        return {
          success: false,
          persistedToRemote: false,
          remoteError: supabaseLastError || 'Supabase database is disconnected.',
        };
      }

      cleanLocalMirror();
      await persistTombstoneInsideTx();
      scheduleCloudSpaceBackup(`deleteSerial:${normKey}`);
      return { success: true, persistedToRemote: false };
    });
  } catch (err: any) {
    if (err instanceof ConcurrentWriteConflictError) {
      throw err;
    }
    return {
      success: false,
      persistedToRemote: false,
      remoteError: err?.message || 'Remote database delete failed',
    };
  }
}

// =========================================================================
// Charger Stock Register Ledger, Columns & Serial Tracker Functions
// =========================================================================

async function readMetadataMap<T>(key: string): Promise<Record<string, T> | null> {
  await assertRemoteDbReadyIfConfigured();

  if (isPostgresConnected && pgPool) {
    try {
      const res = await pgQueryWithRetry('SELECT data FROM battery_metadata WHERE key = $1', [key]);
      lastVerifiedAt = new Date().toISOString();
      recordSupabaseMetaReadSnapshot(key, res.rows.length > 0, res.rows[0]?.data);
      if (res.rows.length > 0 && res.rows[0].data) {
        return typeof res.rows[0].data === 'string'
          ? JSON.parse(res.rows[0].data)
          : res.rows[0].data;
      }
      return {};
    } catch (err: any) {
      markRemoteDbFailure('postgresql', err);
      throw err;
    }
  }
  if (isSupabaseReady && supabaseClient) {
    const { data, error } = await supabaseClient
      .from('battery_metadata')
      .select('data')
      .eq('key', key)
      .maybeSingle();
    if (error) {
      markRemoteDbFailure('supabase', error);
      console.error(`[DBMS] Supabase readMetadataMap(${key}) error:`, error.message);
      throw new Error(error.message || `Supabase readMetadataMap(${key}) failed`);
    }
    lastVerifiedAt = new Date().toISOString();
    recordSupabaseMetaReadSnapshot(key, Boolean(data?.data), data?.data);
    if (!data?.data) return {};
    return typeof data.data === 'string' ? JSON.parse(data.data) : data.data;
  }
  return null;
}

async function writeMetadataValue(
  key: string,
  value: any,
  reason: string,
  options?: { strictErrors?: boolean; deferBackup?: boolean; expected?: SupabaseExpectedSnapshot }
): Promise<{ persistedToRemote: boolean; remoteError?: string }> {
  await assertRemoteDbReadyIfConfigured();

  let persistedToRemote = false;
  let remoteError: string | undefined;

  if (isPostgresConnected && pgPool) {
    try {
      await runInPgMaintenanceTx(`battery_metadata:${key}`, async (client) => {
        const snapStore = supabaseMetaReadSnapshots.getStore();
        const expected =
          options?.expected ??
          snapStore?.get(key) ??
          (await readPgMetadataEntryStrict(client, key));
        const pgRes = expected.exists
          ? await client.query(
              `UPDATE battery_metadata
               SET data = $2::jsonb, updated_at = NOW()
               WHERE key = $1 AND data IS NOT DISTINCT FROM $3::jsonb
               RETURNING key`,
              [key, JSON.stringify(value), JSON.stringify(expected.data)]
            )
          : await client.query(
              `INSERT INTO battery_metadata (key, data, updated_at)
               VALUES ($1, $2::jsonb, NOW())
               ON CONFLICT (key) DO NOTHING
               RETURNING key`,
              [key, JSON.stringify(value)]
            );
        if ((pgRes.rowCount || 0) !== 1) {
          throw new ConcurrentWriteConflictError(
            `battery_metadata:${key}`,
            expected.exists
              ? `Stale write rejected for metadata "${key}" because it was modified concurrently. Refresh and retry.`
              : `A competing writer inserted metadata "${key}" concurrently. Refresh and retry.`
          );
        }
        if (snapStore) {
          snapStore.set(key, { exists: true, data: deepCloneJson(value) });
        }
      });
      persistedToRemote = true;
      lastVerifiedAt = new Date().toISOString();
      supabaseLastError = '';
    } catch (err: any) {
      maybeRethrowPgConflictError(err, `battery_metadata:${key}`);
      remoteError = markRemoteDbFailure('postgresql', err);
      console.error(`[DBMS] PG writeMetadataValue(${key}) error:`, remoteError);
      if (options?.strictErrors) {
        throw err instanceof Error ? err : new Error(remoteError || `PG writeMetadataValue(${key}) failed`);
      }
    }
  } else if (isSupabaseReady && supabaseClient) {
    try {
      const expected =
        options?.expected ??
        supabaseMetaReadSnapshots.getStore()?.get(key) ??
        (await readSupabaseMetadataEntryStrict(key));
      if (process.env.NODE_ENV !== 'production' && reconciliationTestAdapters.beforeRestWrite) {
        await reconciliationTestAdapters.beforeRestWrite({
          table: 'battery_metadata',
          key,
          expectedExists: expected.exists,
        });
      }
      await callSupabaseConditionalWriteRpc(
        'rpc_conditional_write_metadata',
        {
          p_key: key,
          p_expected_exists: expected.exists,
          p_expected_data: expected.data,
          p_data: value,
        },
        `battery_metadata:${key}`
      );
      persistedToRemote = true;
      lastVerifiedAt = new Date().toISOString();
      supabaseLastError = '';
      // Advance snapshot in current scope only after confirmed commit so sequential writes in one lock succeed.
      const snapStore = supabaseMetaReadSnapshots.getStore();
      if (snapStore) {
        snapStore.set(key, { exists: true, data: deepCloneJson(value) });
      }
    } catch (err: any) {
      if (err instanceof ConcurrentWriteConflictError) {
        throw err;
      }
      remoteError = markRemoteDbFailure('supabase', err);
      console.error(`[DBMS] Supabase writeMetadataValue(${key}) conditional RPC error:`, remoteError);
      if (options?.strictErrors) {
        throw err instanceof Error ? err : new Error(remoteError || `Supabase writeMetadataValue(${key}) failed`);
      }
    }
  }

  if (!options?.deferBackup && (!isStrictRemoteRequired() || persistedToRemote)) {
    scheduleCloudSpaceBackup(reason);
  }
  return { persistedToRemote, remoteError };
}

async function writeMetadataBatch(
  entries: Array<{ key: string; value: any; expected?: SupabaseExpectedSnapshot }>,
  reason: string
): Promise<{ persistedToRemote: boolean; remoteError?: string }> {
  await assertRemoteDbReadyIfConfigured();
  if (entries.length === 0) {
    return { persistedToRemote: isRemoteDbConfigured() };
  }

  let persistedToRemote = false;
  let remoteError: string | undefined;

  if (isPostgresConnected && pgPool) {
    try {
      await runInPgMaintenanceTx(`battery_metadata:batch(${reason})`, async (client) => {
        const snapStore = supabaseMetaReadSnapshots.getStore();
        for (const entry of entries) {
          const expected =
            entry.expected ??
            snapStore?.get(entry.key) ??
            (await readPgMetadataEntryStrict(client, entry.key));
          const pgRes = expected.exists
            ? await client.query(
                `UPDATE battery_metadata
                 SET data = $2::jsonb, updated_at = NOW()
                 WHERE key = $1 AND data IS NOT DISTINCT FROM $3::jsonb
                 RETURNING key`,
                [entry.key, JSON.stringify(entry.value), JSON.stringify(expected.data)]
              )
            : await client.query(
                `INSERT INTO battery_metadata (key, data, updated_at)
                 VALUES ($1, $2::jsonb, NOW())
                 ON CONFLICT (key) DO NOTHING
                 RETURNING key`,
                [entry.key, JSON.stringify(entry.value)]
              );
          if ((pgRes.rowCount || 0) !== 1) {
            throw new ConcurrentWriteConflictError(
              `battery_metadata:${entry.key}`,
              expected.exists
                ? `Stale batch write rejected for metadata "${entry.key}" because it was modified concurrently. Refresh and retry.`
                : `A competing writer inserted metadata "${entry.key}" concurrently. Refresh and retry.`
            );
          }
          if (snapStore) {
            snapStore.set(entry.key, { exists: true, data: deepCloneJson(entry.value) });
          }
        }
      });
      persistedToRemote = true;
      lastVerifiedAt = new Date().toISOString();
      supabaseLastError = '';
    } catch (err: any) {
      maybeRethrowPgConflictError(err, `battery_metadata:batch(${reason})`);
      remoteError = markRemoteDbFailure('postgresql', err);
      console.error(`[DBMS] PG writeMetadataBatch(${reason}) error:`, remoteError);
    }
  } else if (isSupabaseReady && supabaseClient) {
    try {
      const snapStore = supabaseMetaReadSnapshots.getStore();
      const itemsPayload = await Promise.all(
        entries.map(async (entry) => {
          const expected =
            entry.expected ??
            snapStore?.get(entry.key) ??
            (await readSupabaseMetadataEntryStrict(entry.key));
          return {
            key: entry.key,
            expectedExists: expected.exists,
            expectedData: expected.data,
            data: entry.value,
          };
        })
      );
      if (process.env.NODE_ENV !== 'production' && reconciliationTestAdapters.beforeRestWrite) {
        await reconciliationTestAdapters.beforeRestWrite({
          table: 'battery_metadata',
          key: itemsPayload.map((x) => x.key).join(','),
          expectedExists: itemsPayload.some((x) => x.expectedExists),
        });
      }
      await callSupabaseConditionalWriteRpc(
        'rpc_conditional_write_metadata_batch',
        { p_items: itemsPayload },
        `battery_metadata:batch(${itemsPayload.map((x) => x.key).join(',')})`
      );
      persistedToRemote = true;
      lastVerifiedAt = new Date().toISOString();
      supabaseLastError = '';
      if (snapStore) {
        entries.forEach((entry) => {
          snapStore.set(entry.key, { exists: true, data: deepCloneJson(entry.value) });
        });
      }
    } catch (err: any) {
      if (err instanceof ConcurrentWriteConflictError) {
        throw err;
      }
      remoteError = markRemoteDbFailure('supabase', err);
      console.error(`[DBMS] Supabase writeMetadataBatch(${reason}) conditional RPC error:`, remoteError);
    }
  }

  if (!isStrictRemoteRequired() || persistedToRemote) {
    scheduleCloudSpaceBackup(reason);
  }
  return { persistedToRemote, remoteError };
}

export async function getChargerColumns(): Promise<BatteryColumn[]> {
  await assertRemoteDbReadyIfConfigured();

  if (isPostgresConnected && pgPool) {
    const res = await pgQueryWithRetry("SELECT data FROM battery_metadata WHERE key = 'charger_columns'");
    recordSupabaseMetaReadSnapshot('charger_columns', res.rows.length > 0, res.rows[0]?.data);
    if (res.rows.length > 0 && res.rows[0].data) {
      const parsed = typeof res.rows[0].data === 'string' ? JSON.parse(res.rows[0].data) : res.rows[0].data;
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
    return DEFAULT_CHARGER_COLUMNS;
  }

  if (isSupabaseReady && supabaseClient) {
    const { data, error } = await supabaseClient
      .from('battery_metadata')
      .select('data')
      .eq('key', 'charger_columns')
      .maybeSingle();
    if (error) {
      console.error('[DBMS] Supabase getChargerColumns error:', error.message);
      throw new Error(error.message || 'Supabase getChargerColumns failed');
    }
    recordSupabaseMetaReadSnapshot('charger_columns', Boolean(data?.data), data?.data);
    if (data?.data) {
      const parsed = typeof data.data === 'string' ? JSON.parse(data.data) : data.data;
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
    return DEFAULT_CHARGER_COLUMNS;
  }

  const local = readLocalFile();
  return Array.isArray(local.chargerColumns) && local.chargerColumns.length > 0
    ? local.chargerColumns
    : DEFAULT_CHARGER_COLUMNS;
}

export async function saveChargerColumnsWithStatus(
  columns: BatteryColumn[]
): Promise<{ columns: BatteryColumn[]; persistedToRemote: boolean; remoteError?: string }> {
  const res = await writeMetadataValue('charger_columns', columns, 'saveChargerColumns');
  if (!isStrictRemoteRequired() || res.persistedToRemote) {
    mirrorToLocalFile((local) => {
      local.chargerColumns = columns;
    });
  }
  return { columns, persistedToRemote: res.persistedToRemote, remoteError: res.remoteError };
}

export async function saveChargerColumns(columns: BatteryColumn[]): Promise<BatteryColumn[]> {
  const res = await saveChargerColumnsWithStatus(columns);
  return res.columns;
}

export async function getAllChargerLedgers(): Promise<Record<string, DayRecord>> {
  const remoteMap = await readMetadataMap<DayRecord>('charger_ledgers');
  if (remoteMap !== null) {
    const normalized: Record<string, DayRecord> = {};
    mergeNormalizedRecordMap(normalized, remoteMap);
    return normalized;
  }

  const local = readLocalFile();
  const normalized: Record<string, DayRecord> = {};
  mergeNormalizedRecordMap(normalized, local.chargerLedgers || {});
  return normalized;
}

export async function getChargerLedger(date: string): Promise<DayRecord | null> {
  if (typeof date !== 'string' || !date.trim()) return null;
  const all = await getAllChargerLedgers();
  return all[date] || null;
}

export async function saveChargerLedgerWithStatus(
  record: DayRecord,
  actorLoginId?: string
): Promise<SaveRecordResult> {
  if (!record || typeof record.date !== 'string' || !record.date.trim()) {
    throw new Error('Valid record date is required');
  }

  const branchId =
    typeof record.branchId === 'string' && record.branchId.trim()
      ? record.branchId.trim()
      : DEFAULT_BRANCH_ID;
  const storageKey = getBatteryRecordKey(branchId, record.date);

  const lockResult: SaveRecordResult = await withDbKeyLock('meta:charger_ledgers', async () => {
    await assertRemoteDbReadyIfConfigured();

    const nowIso = new Date().toISOString();
    const cleanActor = actorLoginId ? String(actorLoginId).trim().toLowerCase() : '';

    const [allLedgers, columns] = await Promise.all([
      getAllChargerLedgers(),
      isStrictRemoteRequired()
        ? getChargerColumns()
        : getChargerColumns().catch(() => DEFAULT_CHARGER_COLUMNS),
    ]);
  const prevRecord = allLedgers[storageKey] || null;

  const prevTxIds = new Set((prevRecord?.transactions || []).map((t) => t.id));
  const incomingTx = Array.isArray(record.transactions) ? record.transactions : [];
  const stampedIncomingTx: StockTransactionEntry[] = incomingTx.map((tx) =>
    prevTxIds.has(tx.id)
      ? tx
      : {
          ...tx,
          category: 'charger',
          branchId: tx.branchId || branchId,
          performedBy: cleanActor || tx.performedBy || 'system',
        }
  );
  const mergedTx = mergeServerTransactions(prevRecord?.transactions || [], stampedIncomingTx);
  const newlyAddedTx = stampedIncomingTx.filter((tx) => !prevTxIds.has(tx.id));

  const trackedModels: Array<{ id: string; name: string }> = [
    ...(columns.length > 0 ? columns : DEFAULT_CHARGER_COLUMNS).map((c) => ({ id: c.id, name: c.name })),
    { id: 'repair', name: 'OLD CHARGER FOR REPAIR' },
    { id: 'service', name: 'SERVICE CHARGER' },
  ];

  const hasNewTxFor = (modelId: string, isOut: boolean) =>
    newlyAddedTx.some(
      (t) =>
        t.modelId === modelId &&
        (isOut ? t.quantity < 0 || t.action === 'out' || t.action === 'repair_out' : t.quantity > 0)
    );

  const syntheticTx: StockTransactionEntry[] = [];
  const effectiveActor = cleanActor || record.lastModifiedBy || prevRecord?.lastModifiedBy || '';

  if (effectiveActor) {
    trackedModels.forEach((m) => {
      const prevIn = Number(prevRecord?.inStock?.[m.id] || 0);
      const nextIn = Number(record.inStock?.[m.id] || 0);
      const deltaIn = nextIn - prevIn;
      const inCause =
        (m.id === 'repair' ? record.repairInCause : record.inCause?.[m.id]) ||
        record.totalInCause ||
        '';

      if (deltaIn !== 0 && !hasNewTxFor(m.id, false)) {
        syntheticTx.push({
          id: `tx_chg_srv_${Date.now()}_${m.id}_in_${Math.random().toString(36).slice(2, 6)}`,
          timestamp: nowIso,
          date: record.date,
          branchId,
          category: 'charger',
          action: m.id === 'repair' ? 'repair_in' : m.id === 'service' ? 'service' : 'in',
          modelId: m.id,
          modelName: m.name,
          quantity: deltaIn,
          cause: inCause || undefined,
          performedBy: effectiveActor,
        });
      } else if (deltaIn === 0 && nextIn > 0 && inCause) {
        const latestIdx = [...mergedTx]
          .reverse()
          .findIndex(
            (t) =>
              t.category === 'charger' &&
              t.modelId === m.id &&
              t.quantity > 0 &&
              t.performedBy === effectiveActor
          );
        if (latestIdx !== -1) {
          const actualIdx = mergedTx.length - 1 - latestIdx;
          mergedTx[actualIdx] = { ...mergedTx[actualIdx], cause: inCause };
        }
      }

      const prevOut = Number(prevRecord?.outStock?.[m.id] || 0);
      const nextOut = Number(record.outStock?.[m.id] || 0);
      const deltaOut = nextOut - prevOut;
      const outCause =
        (m.id === 'repair' ? record.repairOutCause : record.outCause?.[m.id]) ||
        record.totalOutCause ||
        '';

      if (deltaOut !== 0 && !hasNewTxFor(m.id, true)) {
        syntheticTx.push({
          id: `tx_chg_srv_${Date.now()}_${m.id}_out_${Math.random().toString(36).slice(2, 6)}`,
          timestamp: nowIso,
          date: record.date,
          branchId,
          category: 'charger',
          action: m.id === 'repair' ? 'repair_out' : m.id === 'service' ? 'service' : 'out',
          modelId: m.id,
          modelName: m.name,
          quantity: deltaOut,
          cause: outCause || undefined,
          performedBy: effectiveActor,
        });
      } else if (deltaOut === 0 && nextOut !== 0 && outCause) {
        const latestIdx = [...mergedTx]
          .reverse()
          .findIndex(
            (t) =>
              t.category === 'charger' &&
              t.modelId === m.id &&
              t.quantity < 0 &&
              t.performedBy === effectiveActor
          );
        if (latestIdx !== -1) {
          const actualIdx = mergedTx.length - 1 - latestIdx;
          mergedTx[actualIdx] = { ...mergedTx[actualIdx], cause: outCause };
        }
      }
    });
  }

  const finalTransactions = mergeServerTransactions(mergedTx, syntheticTx).slice(-500);

  const hasMovementOrRemarks =
    finalTransactions.length > 0 ||
    Object.values(record.inStock || {}).some((v) => Number(v || 0) !== 0) ||
    Object.values(record.outStock || {}).some((v) => Number(v || 0) !== 0) ||
    Object.values(record.inCause || {}).some((v) => typeof v === 'string' && v.trim() !== '') ||
    Object.values(record.outCause || {}).some((v) => typeof v === 'string' && v.trim() !== '') ||
    Boolean(record.totalInCause?.trim()) ||
    Boolean(record.totalOutCause?.trim()) ||
    Boolean(record.repairInCause?.trim()) ||
    Boolean(record.repairOutCause?.trim()) ||
    Boolean(record.hasManualOpeningOverride);
  const preserveAuto = Boolean(record.isAutoGenerated && !hasMovementOrRemarks);

  const updatedRecord: DayRecord = {
    ...record,
    branchId,
    isAutoGenerated: preserveAuto,
    lastModified: preserveAuto
      ? record.lastModified || prevRecord?.lastModified || nowIso
      : nowIso,
    lastModifiedBy: cleanActor || record.lastModifiedBy || prevRecord?.lastModifiedBy,
    transactions: finalTransactions,
  };

  assertLedgerOutwardNotNegativeServer(
    prevRecord,
    updatedRecord,
    columns.length > 0 ? columns : DEFAULT_CHARGER_COLUMNS,
    'charger'
  );

  const mergedLedgers: Record<string, DayRecord> = {
    ...allLedgers,
    [storageKey]: updatedRecord,
  };

  const writeRes = await writeMetadataValue(
    'charger_ledgers',
    mergedLedgers,
    `saveChargerLedger:${storageKey}`
  );

  if (!isStrictRemoteRequired() || writeRes.persistedToRemote) {
    mirrorToLocalFile((local) => {
      local.chargerLedgers = mergedLedgers;
      local.logs.unshift({
        action: 'SAVE_CHARGER_LEDGER',
        date: storageKey,
        performedBy: updatedRecord.lastModifiedBy || 'system',
        timestamp: updatedRecord.lastModified,
      });
      if (local.logs.length > 200) local.logs = local.logs.slice(0, 200);
    });
    await logAudit('SAVE_CHARGER_LEDGER', {
      key: storageKey,
      date: record.date,
      branchId,
      performedBy: updatedRecord.lastModifiedBy || 'system',
    });
  }

  return {
    record: updatedRecord,
    persistedToRemote: writeRes.persistedToRemote,
    remoteError: writeRes.remoteError,
  };
  });

  if (!isStrictRemoteRequired() || lockResult.persistedToRemote) {
    const recRes = await reconcileZeroStockAndExcessSerialsServer({
      categories: ['charger'],
      branchId,
    }).catch(() => ({ removedCount: 0, removed: [] as Array<{ serialNo: string }> }));
    if (recRes.removed.length > 0) {
      lockResult.reconciledDeletedSerials = recRes.removed.map((r) => r.serialNo);
    }
  }
  return lockResult;
}

export async function deleteChargerLedger(date: string): Promise<{
  success: boolean;
  persistedToRemote: boolean;
  remoteError?: string;
  reconciledDeletedSerials?: string[];
}> {
  if (typeof date !== 'string' || !date.trim()) {
    return { success: false, persistedToRemote: false, remoteError: 'Valid record date is required' };
  }
  const parsedBranch = parseBatteryRecordKey(date).branchId;
  let lockRes: {
    success: boolean;
    persistedToRemote: boolean;
    remoteError?: string;
    reconciledDeletedSerials?: string[];
  };
  try {
    lockRes = await withDbKeyLock('meta:charger_ledgers', async () => {
      const all = await getAllChargerLedgers();
      const existed = Boolean(all[date]);
      if (existed) {
        delete all[date];
      }
      const writeRes = await writeMetadataValue('charger_ledgers', all, `deleteChargerLedger:${date}`);
      const success = isStrictRemoteRequired() ? writeRes.persistedToRemote : true;
      if (success && existed) {
        try {
          await recordSyncTombstone('charger_record', date, parsedBranch, 'charger');
        } catch (err: any) {
          if (isStrictRemoteRequired()) {
            throw new Error(err?.message || 'Tombstone persistence failed');
          }
        }
      }
      if (!isStrictRemoteRequired() || writeRes.persistedToRemote) {
        mirrorToLocalFile((local) => {
          if (local.chargerLedgers && local.chargerLedgers[date]) {
            delete local.chargerLedgers[date];
          }
        });
      }
      return { success, persistedToRemote: writeRes.persistedToRemote, remoteError: writeRes.remoteError };
    });
  } catch (err: any) {
    return {
      success: false,
      persistedToRemote: false,
      remoteError: err?.message || 'Tombstone persistence failed',
    };
  }

  if (lockRes.success) {
    try {
      const recRes = await reconcileZeroStockAndExcessSerialsServer({
        categories: ['charger'],
        branchId: parsedBranch,
      });
      if (recRes.removed.length > 0) {
        return {
          ...lockRes,
          reconciledDeletedSerials: recRes.removed.map((r) => r.serialNo),
        };
      }
    } catch (err: any) {
      if (isStrictRemoteRequired()) {
        return {
          success: false,
          persistedToRemote: false,
          remoteError: err?.message || 'Tombstone persistence failed',
        };
      }
    }
  }
  return lockRes;
}

export async function getAllChargerSerials(): Promise<Record<string, BatterySerialItem>> {
  const remoteMap = await readMetadataMap<BatterySerialItem>('charger_serials');
  if (remoteMap !== null) {
    const cleanRemote: Record<string, BatterySerialItem> = {};
    Object.entries(remoteMap).forEach(([k, item]) => {
      if (item && item.serialNo) cleanRemote[k] = item;
    });
    return cleanRemote;
  }

  const local = readLocalFile();
  return local.chargerSerials || {};
}

export async function getChargerSerial(serialNo: string): Promise<BatterySerialItem | null> {
  if (typeof serialNo !== 'string' || !serialNo.trim()) return null;
  const norm = serialNo.trim().toUpperCase();
  const all = await getAllChargerSerials();
  return all[norm] || all[serialNo.trim()] || all[serialNo] || null;
}

export async function saveChargerSerialWithStatus(
  item: BatterySerialItem,
  actorLoginId?: string,
  options?: { enforceStockCapacity?: boolean; rejectIfCurrentlyActive?: boolean }
): Promise<{ item: BatterySerialItem; persistedToRemote: boolean; remoteError?: string }> {
  const normalizedSerial = assertStrictRealSerialItem(item, 'charger');
  const normalizedItem: BatterySerialItem = { ...item, serialNo: normalizedSerial };

  return withOrderedDbKeyLocks(
    ['atomic:charger_box_store', 'meta:charger_ledgers', 'meta:charger_serials'],
    async () => {
      const existingAll = await getAllChargerSerials();
      const prevItem = existingAll[normalizedSerial] || existingAll[item.serialNo];
      const attributedItem = applySerialActorAttribution(normalizedItem, prevItem, actorLoginId);

      assertNoActiveSerialConflictServer('charger', [attributedItem], existingAll, options);
      assertValidOutwardSerialsServer('charger', [attributedItem], existingAll);
      if (options?.enforceStockCapacity && attributedItem.status !== 'dispatched') {
        await assertSerialStockCapacityServer('charger', [attributedItem], existingAll);
      }

      const merged = {
        ...existingAll,
        [attributedItem.serialNo]: attributedItem,
      };

      const res = await writeMetadataValue(
        'charger_serials',
        merged,
        `saveChargerSerial:${attributedItem.serialNo}`
      );
      let persistedToRemote = res.persistedToRemote;
      let remoteError = res.remoteError;
      let boxSyncResult: {
        persistedToRemote: boolean;
        remoteError?: string;
        updatedBoxes?: Record<string, ChargerBox>;
        updatedTransactions?: ChargerBoxTransaction[];
      } | null = null;

      if (!isStrictRemoteRequired() || res.persistedToRemote) {
        if (attributedItem.status === 'dispatched' && (!prevItem || prevItem.status !== 'dispatched')) {
          boxSyncResult = await syncChargerBoxesForIndividualMovement(
            [attributedItem],
            'individual_outward',
            merged,
            actorLoginId || attributedItem.outwardBy || 'system',
            attributedItem.outwardDate || getIndianTodayDateServer()
          );
          if (!boxSyncResult.persistedToRemote) {
            persistedToRemote = false;
            remoteError = remoteError || boxSyncResult.remoteError;
          }
        }
        if (!isStrictRemoteRequired() || persistedToRemote) {
          mirrorToLocalFile((local) => {
            local.chargerSerials = merged;
            if (boxSyncResult?.updatedBoxes) {
              local.chargerBoxes = boxSyncResult.updatedBoxes;
            }
            if (boxSyncResult?.updatedTransactions) {
              local.chargerBoxTransactions = boxSyncResult.updatedTransactions;
            }
          });
        }
      } else if (isStrictRemoteRequired() && !res.persistedToRemote) {
        const activeTx = pgTxStorage.getStore();
        if (activeTx) {
          activeTx.aborted = true;
        }
      }
      return { item: attributedItem, persistedToRemote, remoteError };
    }
  );
}

export async function saveChargerSerial(
  item: BatterySerialItem,
  actorLoginId?: string
): Promise<BatterySerialItem> {
  const res = await saveChargerSerialWithStatus(item, actorLoginId);
  return res.item;
}

export async function bulkSaveChargerSerialsWithStatus(
  items: BatterySerialItem[],
  actorLoginId?: string,
  options?: { enforceStockCapacity?: boolean; rejectIfCurrentlyActive?: boolean }
): Promise<{ items: BatterySerialItem[]; persistedToRemote: boolean; remoteError?: string }> {
  if (!Array.isArray(items)) {
    throw createSerialCapacityError('Strict rule: charger serial items payload must be an array.');
  }
  if (items.length === 0) {
    await assertRemoteDbReadyIfConfigured();
    return { items: [], persistedToRemote: isRemoteDbConfigured() };
  }
  const validItems = items.map((item) => ({
    ...item,
    serialNo: assertStrictRealSerialItem(item, 'charger'),
  }));
  const seenBatch = new Set<string>();
  for (const it of validItems) {
    if (seenBatch.has(it.serialNo)) {
      throw createSerialCapacityError(`Strict rule: duplicate charger serial number "${it.serialNo}" in batch.`);
    }
    seenBatch.add(it.serialNo);
  }

  return withOrderedDbKeyLocks(
    ['atomic:charger_box_store', 'meta:charger_ledgers', 'meta:charger_serials'],
    async () => {
      const existingAll = await getAllChargerSerials();
      const existingByUpper: Record<string, BatterySerialItem> = {};
      Object.entries(existingAll).forEach(([k, v]) => {
        if (v) existingByUpper[(v.serialNo || k).trim().toUpperCase()] = v;
      });
      const attributedItems = validItems.map((item) =>
        applySerialActorAttribution(item, existingByUpper[item.serialNo], actorLoginId)
      );
      assertNoActiveSerialConflictServer('charger', attributedItems, existingAll, options);
      assertValidOutwardSerialsServer('charger', attributedItems, existingAll);
      if (options?.enforceStockCapacity) {
        await assertSerialStockCapacityServer('charger', attributedItems, existingAll);
      }
      const merged = { ...existingAll };
      attributedItems.forEach((item) => {
        merged[item.serialNo] = item;
      });

      const res = await writeMetadataValue(
        'charger_serials',
        merged,
        `bulkSaveChargerSerials:${attributedItems.length}`
      );
      let persistedToRemote = res.persistedToRemote;
      let remoteError = res.remoteError;
      let boxSyncResult: {
        persistedToRemote: boolean;
        remoteError?: string;
        updatedBoxes?: Record<string, ChargerBox>;
        updatedTransactions?: ChargerBoxTransaction[];
      } | null = null;

      if (!isStrictRemoteRequired() || res.persistedToRemote) {
        const newlyDispatched = attributedItems.filter((it) => {
          const prev = existingByUpper[it.serialNo];
          return it.status === 'dispatched' && (!prev || prev.status !== 'dispatched');
        });
        if (newlyDispatched.length > 0) {
          boxSyncResult = await syncChargerBoxesForIndividualMovement(
            newlyDispatched,
            'individual_outward',
            merged,
            actorLoginId || newlyDispatched[0].outwardBy || 'system',
            newlyDispatched[0].outwardDate || getIndianTodayDateServer()
          );
          if (!boxSyncResult.persistedToRemote) {
            persistedToRemote = false;
            remoteError = remoteError || boxSyncResult.remoteError;
          }
        }
        if (!isStrictRemoteRequired() || persistedToRemote) {
          mirrorToLocalFile((local) => {
            local.chargerSerials = merged;
            if (boxSyncResult?.updatedBoxes) {
              local.chargerBoxes = boxSyncResult.updatedBoxes;
            }
            if (boxSyncResult?.updatedTransactions) {
              local.chargerBoxTransactions = boxSyncResult.updatedTransactions;
            }
          });
        }
      } else if (isStrictRemoteRequired() && !res.persistedToRemote) {
        const activeTx = pgTxStorage.getStore();
        if (activeTx) {
          activeTx.aborted = true;
        }
      }
      return { items: attributedItems, persistedToRemote, remoteError };
    }
  );
}

export async function bulkSaveChargerSerials(
  items: BatterySerialItem[],
  actorLoginId?: string
): Promise<BatterySerialItem[]> {
  const res = await bulkSaveChargerSerialsWithStatus(items, actorLoginId);
  return res.items;
}

function buildBoxRemovedTransaction(
  box: ChargerBox,
  reason: string,
  nowIso: string,
  actorLoginId = 'system',
  date?: string
): ChargerBoxTransaction {
  return {
    id: `btx_rm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    boxId: box.id,
    boxCode: box.boxCode,
    transactionType: 'box_removed',
    sourceBranchId: box.branchId,
    referenceNumber: box.referenceNo,
    partner: box.supplier,
    remarks: reason,
    serialNos: [],
    quantity: 0,
    date: date || getIndianTodayDateServer(),
    performedBy: actorLoginId || 'system',
    status: 'completed',
    createdAt: nowIso,
  };
}

function pruneInactiveLegacyChargerBoxes(
  boxesMap: Record<string, ChargerBox>,
  serialsMap: Record<string, BatterySerialItem>
): { nextBoxes: Record<string, ChargerBox>; prunedBoxes: ChargerBox[]; changed: boolean } {
  const nextBoxes: Record<string, ChargerBox> = {};
  const prunedBoxes: ChargerBox[] = [];
  let changed = false;
  for (const [key, box] of Object.entries(boxesMap || {})) {
    if (!box) {
      changed = true;
      continue;
    }
    if (box.status === 'in_transit' && Boolean(box.activeTransferId)) {
      nextBoxes[key] = box;
      continue;
    }
    const summary = computeChargerBoxSummary(box, serialsMap);
    if (!isChargerBoxActive(summary)) {
      prunedBoxes.push(box);
      changed = true;
      continue;
    }
    nextBoxes[key] = box;
  }
  return { nextBoxes, prunedBoxes, changed };
}

function detachSerialsFromChargerBoxesMap(
  boxesMap: Record<string, ChargerBox>,
  serialNos: string[],
  remainingSerialsMap: Record<string, BatterySerialItem>,
  nowIso: string
): {
  changed: boolean;
  nextBoxes: Record<string, ChargerBox>;
  affectedBoxIds: string[];
  removedBoxes: ChargerBox[];
} {
  const targets = new Set(
    serialNos.map((sn) => normalizeChargerSerial(sn)).filter(Boolean)
  );
  if (targets.size === 0 || !boxesMap || Object.keys(boxesMap).length === 0) {
    return { changed: false, nextBoxes: boxesMap || {}, affectedBoxIds: [], removedBoxes: [] };
  }

  let changed = false;
  const nextBoxes: Record<string, ChargerBox> = { ...boxesMap };
  const affectedBoxIds: string[] = [];
  const removedBoxes: ChargerBox[] = [];

  for (const [key, box] of Object.entries(boxesMap)) {
    if (!box || !Array.isArray(box.serialNos) || box.serialNos.length === 0) {
      if (box && box.status !== 'in_transit') {
        delete nextBoxes[key];
        removedBoxes.push(box);
        changed = true;
      }
      continue;
    }
    const filtered = box.serialNos.filter((sn) => !targets.has(normalizeChargerSerial(sn)));
    if (filtered.length === box.serialNos.length) continue;

    changed = true;
    affectedBoxIds.push(box.id || key);

    const updatedBase: ChargerBox = {
      ...box,
      serialNos: filtered,
      updatedAt: nowIso,
    };

    if (filtered.length === 0) {
      delete nextBoxes[key];
      removedBoxes.push({
        ...updatedBase,
        status: 'empty',
        activeTransferId: undefined,
        destinationBranchId: undefined,
      });
    } else {
      const summary = computeChargerBoxSummary(updatedBase, remainingSerialsMap);
      if (!isChargerBoxActive(summary)) {
        delete nextBoxes[key];
        removedBoxes.push({
          ...updatedBase,
          status: 'empty',
          activeTransferId: undefined,
          destinationBranchId: undefined,
        });
      } else {
        nextBoxes[key] = {
          ...updatedBase,
          status: summary.status,
        };
      }
    }
  }

  return { changed, nextBoxes, affectedBoxIds, removedBoxes };
}

export async function deleteChargerSerial(serialNo: string): Promise<{
  success: boolean;
  persistedToRemote: boolean;
  remoteError?: string;
  updatedChargerBoxes?: Record<string, ChargerBox>;
}> {
  if (typeof serialNo !== 'string' || !serialNo.trim()) {
    return { success: false, persistedToRemote: false, remoteError: 'Valid serialNo is required' };
  }
  const cleanRaw = serialNo.trim();
  const norm = cleanRaw.toUpperCase();
  const nowIso = new Date().toISOString();
  try {
    const out = await withAtomicChargerBoxStore(
      `deleteChargerSerial:${norm}`,
      async (store) => {
        const nextSerials: Record<string, BatterySerialItem> = { ...store.chargerSerials };
        let existingItem: BatterySerialItem | undefined;
        Object.keys(nextSerials).forEach((k) => {
          if (k === serialNo || k === cleanRaw || k.trim().toUpperCase() === norm) {
            existingItem = existingItem || nextSerials[k];
            delete nextSerials[k];
          }
        });

        const detached = detachSerialsFromChargerBoxesMap(
          store.chargerBoxes,
          [norm],
          nextSerials,
          nowIso
        );

        let nextBoxTx: ChargerBoxTransaction[] | undefined;
        if (detached.removedBoxes.length > 0) {
          const removalTxs = detached.removedBoxes.map((b) =>
            buildBoxRemovedTransaction(
              b,
              `Box ${b.boxCode} automatically removed from active inventory after final serial (${norm}) was deleted. Historical transactions preserved.`,
              nowIso,
              'system'
            )
          );
          nextBoxTx = [...removalTxs, ...store.chargerBoxTransactions].slice(0, 1000);
        }

        const updates: Array<{ key: string; value: any }> = [];
        if (existingItem || detached.changed) {
          updates.push({ key: 'charger_serials', value: nextSerials });
        }
        if (detached.changed) {
          updates.push({ key: 'charger_boxes', value: detached.nextBoxes });
        }
        if (nextBoxTx) {
          updates.push({ key: 'charger_box_transactions', value: nextBoxTx });
        }

        return {
          updates,
          value: {
            existingItem,
            detached,
            nextSerials,
            nextBoxTx,
          },
        };
      },
      {
        afterWrites: async (val) => {
          if (val.existingItem) {
            try {
              await recordSyncTombstone('charger_serial', norm, val.existingItem.branchId, 'charger');
            } catch (err: any) {
              if (isStrictRemoteRequired()) {
                throw new Error(err?.message || 'Tombstone persistence failed');
              }
            }
          }
          for (const removedBox of val.detached.removedBoxes) {
            try {
              await recordSyncTombstone('charger_box', removedBox.id, removedBox.branchId, 'charger');
            } catch (err: any) {
              if (isStrictRemoteRequired()) {
                throw new Error(err?.message || 'Tombstone persistence failed');
              }
            }
          }
        },
      }
    );

    const success = isStrictRemoteRequired() ? out.persistedToRemote : true;
    if (!isStrictRemoteRequired() || out.persistedToRemote) {
      mirrorToLocalFile((local) => {
        const chSerials = local.chargerSerials;
        if (chSerials) {
          Object.keys(chSerials).forEach((k) => {
            if (k === serialNo || k === cleanRaw || k.trim().toUpperCase() === norm) {
              delete chSerials[k];
            }
          });
        }
        if (out.value.detached.changed) {
          local.chargerBoxes = out.value.detached.nextBoxes;
        }
        if (out.value.nextBoxTx) {
          local.chargerBoxTransactions = out.value.nextBoxTx;
        }
      });
    }

    return {
      success,
      persistedToRemote: out.persistedToRemote,
      remoteError: out.remoteError,
      ...(out.value.detached.changed ? { updatedChargerBoxes: out.value.detached.nextBoxes } : {}),
    };
  } catch (err: any) {
    return {
      success: false,
      persistedToRemote: false,
      remoteError: err?.message || 'Failed to delete charger serial',
    };
  }
}

export async function getVehicleColumns(): Promise<BatteryColumn[]> {
  await assertRemoteDbReadyIfConfigured();

  if (isPostgresConnected && pgPool) {
    const res = await pgQueryWithRetry("SELECT data FROM battery_metadata WHERE key = 'vehicle_columns'");
    recordSupabaseMetaReadSnapshot('vehicle_columns', res.rows.length > 0, res.rows[0]?.data);
    if (res.rows.length > 0 && res.rows[0].data) {
      const parsed = typeof res.rows[0].data === 'string' ? JSON.parse(res.rows[0].data) : res.rows[0].data;
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
    return DEFAULT_VEHICLE_COLUMNS;
  }

  if (isSupabaseReady && supabaseClient) {
    const { data, error } = await supabaseClient
      .from('battery_metadata')
      .select('data')
      .eq('key', 'vehicle_columns')
      .maybeSingle();
    if (error) {
      console.error('[DBMS] Supabase getVehicleColumns error:', error.message);
      throw new Error(error.message || 'Supabase getVehicleColumns failed');
    }
    recordSupabaseMetaReadSnapshot('vehicle_columns', Boolean(data?.data), data?.data);
    if (data?.data) {
      const parsed = typeof data.data === 'string' ? JSON.parse(data.data) : data.data;
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
    return DEFAULT_VEHICLE_COLUMNS;
  }

  const local = readLocalFile();
  return Array.isArray(local.vehicleColumns) && local.vehicleColumns.length > 0
    ? local.vehicleColumns
    : DEFAULT_VEHICLE_COLUMNS;
}

export async function saveVehicleColumnsWithStatus(
  columns: BatteryColumn[]
): Promise<{ columns: BatteryColumn[]; persistedToRemote: boolean; remoteError?: string }> {
  const res = await writeMetadataValue('vehicle_columns', columns, 'saveVehicleColumns');
  if (!isStrictRemoteRequired() || res.persistedToRemote) {
    mirrorToLocalFile((local) => {
      local.vehicleColumns = columns;
    });
  }
  return { columns, persistedToRemote: res.persistedToRemote, remoteError: res.remoteError };
}

export async function saveVehicleColumns(columns: BatteryColumn[]): Promise<BatteryColumn[]> {
  const res = await saveVehicleColumnsWithStatus(columns);
  return res.columns;
}

export async function getAllVehicleLedgers(): Promise<Record<string, DayRecord>> {
  const remoteMap = await readMetadataMap<DayRecord>('vehicle_ledgers');
  if (remoteMap !== null) {
    const normalized: Record<string, DayRecord> = {};
    mergeNormalizedRecordMap(normalized, remoteMap);
    return normalized;
  }

  const local = readLocalFile();
  const normalized: Record<string, DayRecord> = {};
  mergeNormalizedRecordMap(normalized, local.vehicleLedgers || {});
  return normalized;
}

export async function getVehicleLedger(date: string): Promise<DayRecord | null> {
  if (typeof date !== 'string' || !date.trim()) return null;
  const all = await getAllVehicleLedgers();
  return all[date] || null;
}

export async function saveVehicleLedgerWithStatus(
  record: DayRecord,
  actorLoginId?: string
): Promise<SaveRecordResult> {
  if (!record || typeof record.date !== 'string' || !record.date.trim()) {
    throw new Error('Valid record date is required');
  }

  const branchId =
    typeof record.branchId === 'string' && record.branchId.trim()
      ? record.branchId.trim()
      : DEFAULT_BRANCH_ID;
  const storageKey = getBatteryRecordKey(branchId, record.date);

  const lockResult: SaveRecordResult = await withDbKeyLock('meta:vehicle_ledgers', async () => {
    await assertRemoteDbReadyIfConfigured();

    const nowIso = new Date().toISOString();
    const cleanActor = actorLoginId ? String(actorLoginId).trim().toLowerCase() : '';

    const [allLedgers, columns] = await Promise.all([
      getAllVehicleLedgers(),
      isStrictRemoteRequired()
        ? getVehicleColumns()
        : getVehicleColumns().catch(() => DEFAULT_VEHICLE_COLUMNS),
    ]);
  const prevRecord = allLedgers[storageKey] || null;

  const prevTxIds = new Set((prevRecord?.transactions || []).map((t) => t.id));
  const incomingTx = Array.isArray(record.transactions) ? record.transactions : [];
  const stampedIncomingTx: StockTransactionEntry[] = incomingTx.map((tx) =>
    prevTxIds.has(tx.id)
      ? tx
      : {
          ...tx,
          category: 'vehicle',
          branchId: tx.branchId || branchId,
          performedBy: cleanActor || tx.performedBy || 'system',
        }
  );
  const mergedTx = mergeServerTransactions(prevRecord?.transactions || [], stampedIncomingTx);
  const newlyAddedTx = stampedIncomingTx.filter((tx) => !prevTxIds.has(tx.id));

  const trackedModels: Array<{ id: string; name: string }> = [
    ...(columns.length > 0 ? columns : DEFAULT_VEHICLE_COLUMNS).map((c) => ({ id: c.id, name: c.name })),
    { id: 'repair', name: 'OLD VEHICLE FOR REPAIR' },
    { id: 'service', name: 'SERVICE VEHICLE' },
  ];

  const hasNewTxFor = (modelId: string, isOut: boolean) =>
    newlyAddedTx.some(
      (t) =>
        t.modelId === modelId &&
        (isOut ? t.quantity < 0 || t.action === 'out' || t.action === 'repair_out' : t.quantity > 0)
    );

  const syntheticTx: StockTransactionEntry[] = [];
  const effectiveActor = cleanActor || record.lastModifiedBy || prevRecord?.lastModifiedBy || '';

  if (effectiveActor) {
    trackedModels.forEach((m) => {
      const prevIn = Number(prevRecord?.inStock?.[m.id] || 0);
      const nextIn = Number(record.inStock?.[m.id] || 0);
      const deltaIn = nextIn - prevIn;
      const inCause =
        (m.id === 'repair' ? record.repairInCause : record.inCause?.[m.id]) ||
        record.totalInCause ||
        '';

      if (deltaIn !== 0 && !hasNewTxFor(m.id, false)) {
        syntheticTx.push({
          id: `tx_veh_srv_${Date.now()}_${m.id}_in_${Math.random().toString(36).slice(2, 6)}`,
          timestamp: nowIso,
          date: record.date,
          branchId,
          category: 'vehicle',
          action: m.id === 'repair' ? 'repair_in' : m.id === 'service' ? 'service' : 'in',
          modelId: m.id,
          modelName: m.name,
          quantity: deltaIn,
          cause: inCause || undefined,
          performedBy: effectiveActor,
        });
      } else if (deltaIn === 0 && nextIn > 0 && inCause) {
        const latestIdx = [...mergedTx]
          .reverse()
          .findIndex(
            (t) =>
              t.category === 'vehicle' &&
              t.modelId === m.id &&
              t.quantity > 0 &&
              t.performedBy === effectiveActor
          );
        if (latestIdx !== -1) {
          const actualIdx = mergedTx.length - 1 - latestIdx;
          mergedTx[actualIdx] = { ...mergedTx[actualIdx], cause: inCause };
        }
      }

      const prevOut = Number(prevRecord?.outStock?.[m.id] || 0);
      const nextOut = Number(record.outStock?.[m.id] || 0);
      const deltaOut = nextOut - prevOut;
      const outCause =
        (m.id === 'repair' ? record.repairOutCause : record.outCause?.[m.id]) ||
        record.totalOutCause ||
        '';

      if (deltaOut !== 0 && !hasNewTxFor(m.id, true)) {
        syntheticTx.push({
          id: `tx_veh_srv_${Date.now()}_${m.id}_out_${Math.random().toString(36).slice(2, 6)}`,
          timestamp: nowIso,
          date: record.date,
          branchId,
          category: 'vehicle',
          action: m.id === 'repair' ? 'repair_out' : m.id === 'service' ? 'service' : 'out',
          modelId: m.id,
          modelName: m.name,
          quantity: deltaOut,
          cause: outCause || undefined,
          performedBy: effectiveActor,
        });
      } else if (deltaOut === 0 && nextOut !== 0 && outCause) {
        const latestIdx = [...mergedTx]
          .reverse()
          .findIndex(
            (t) =>
              t.category === 'vehicle' &&
              t.modelId === m.id &&
              t.quantity < 0 &&
              t.performedBy === effectiveActor
          );
        if (latestIdx !== -1) {
          const actualIdx = mergedTx.length - 1 - latestIdx;
          mergedTx[actualIdx] = { ...mergedTx[actualIdx], cause: outCause };
        }
      }
    });
  }

  const finalTransactions = mergeServerTransactions(mergedTx, syntheticTx).slice(-500);

  const hasColourMovements = Object.values(record.colourLedger || {}).some((colourMap) =>
    Object.values(colourMap || {}).some((c) => Number(c?.in || 0) !== 0 || Number(c?.out || 0) !== 0)
  );

  const hasMovementOrRemarks =
    finalTransactions.length > 0 ||
    hasColourMovements ||
    Object.values(record.inStock || {}).some((v) => Number(v || 0) !== 0) ||
    Object.values(record.outStock || {}).some((v) => Number(v || 0) !== 0) ||
    Object.values(record.inCause || {}).some((v) => typeof v === 'string' && v.trim() !== '') ||
    Object.values(record.outCause || {}).some((v) => typeof v === 'string' && v.trim() !== '') ||
    Boolean(record.totalInCause?.trim()) ||
    Boolean(record.totalOutCause?.trim()) ||
    Boolean(record.repairInCause?.trim()) ||
    Boolean(record.repairOutCause?.trim()) ||
    Boolean(record.hasManualOpeningOverride);
  const preserveAuto = Boolean(record.isAutoGenerated && !hasMovementOrRemarks);

  const updatedRecord: DayRecord = {
    ...record,
    branchId,
    isAutoGenerated: preserveAuto,
    lastModified: preserveAuto
      ? record.lastModified || prevRecord?.lastModified || nowIso
      : nowIso,
    lastModifiedBy: cleanActor || record.lastModifiedBy || prevRecord?.lastModifiedBy,
    transactions: finalTransactions,
  };

  assertLedgerOutwardNotNegativeServer(
    prevRecord,
    updatedRecord,
    columns.length > 0 ? columns : DEFAULT_VEHICLE_COLUMNS,
    'vehicle'
  );

  const mergedLedgers: Record<string, DayRecord> = {
    ...allLedgers,
    [storageKey]: updatedRecord,
  };

  const writeRes = await writeMetadataValue(
    'vehicle_ledgers',
    mergedLedgers,
    `saveVehicleLedger:${storageKey}`
  );

  if (!isStrictRemoteRequired() || writeRes.persistedToRemote) {
    mirrorToLocalFile((local) => {
      local.vehicleLedgers = mergedLedgers;
      local.logs.unshift({
        action: 'SAVE_VEHICLE_LEDGER',
        date: storageKey,
        performedBy: updatedRecord.lastModifiedBy || 'system',
        timestamp: updatedRecord.lastModified,
      });
      if (local.logs.length > 200) local.logs = local.logs.slice(0, 200);
    });
    await logAudit('SAVE_VEHICLE_LEDGER', {
      key: storageKey,
      date: record.date,
      branchId,
      performedBy: updatedRecord.lastModifiedBy || 'system',
    });
  }

  return {
    record: updatedRecord,
    persistedToRemote: writeRes.persistedToRemote,
    remoteError: writeRes.remoteError,
  };
  });

  if (!isStrictRemoteRequired() || lockResult.persistedToRemote) {
    const recRes = await reconcileZeroStockAndExcessSerialsServer({
      categories: ['vehicle'],
      branchId,
    }).catch(() => ({ removedCount: 0, removed: [] as Array<{ serialNo: string }> }));
    if (recRes.removed.length > 0) {
      lockResult.reconciledDeletedSerials = recRes.removed.map((r) => r.serialNo);
    }
  }
  return lockResult;
}

export async function deleteVehicleLedger(date: string): Promise<{
  success: boolean;
  persistedToRemote: boolean;
  remoteError?: string;
  reconciledDeletedSerials?: string[];
}> {
  if (typeof date !== 'string' || !date.trim()) {
    return { success: false, persistedToRemote: false, remoteError: 'Valid record date is required' };
  }
  const parsedBranch = parseBatteryRecordKey(date).branchId;
  let lockRes: {
    success: boolean;
    persistedToRemote: boolean;
    remoteError?: string;
    reconciledDeletedSerials?: string[];
  };
  try {
    lockRes = await withDbKeyLock('meta:vehicle_ledgers', async () => {
      const all = await getAllVehicleLedgers();
      const existed = Boolean(all[date]);
      if (existed) {
        delete all[date];
      }
      const writeRes = await writeMetadataValue('vehicle_ledgers', all, `deleteVehicleLedger:${date}`);
      const success = isStrictRemoteRequired() ? writeRes.persistedToRemote : true;
      if (success && existed) {
        try {
          await recordSyncTombstone('vehicle_record', date, parsedBranch, 'vehicle');
        } catch (err: any) {
          if (isStrictRemoteRequired()) {
            throw new Error(err?.message || 'Tombstone persistence failed');
          }
        }
      }
      if (!isStrictRemoteRequired() || writeRes.persistedToRemote) {
        mirrorToLocalFile((local) => {
          if (local.vehicleLedgers && local.vehicleLedgers[date]) {
            delete local.vehicleLedgers[date];
          }
        });
      }
      return { success, persistedToRemote: writeRes.persistedToRemote, remoteError: writeRes.remoteError };
    });
  } catch (err: any) {
    return {
      success: false,
      persistedToRemote: false,
      remoteError: err?.message || 'Tombstone persistence failed',
    };
  }

  if (lockRes.success) {
    try {
      const recRes = await reconcileZeroStockAndExcessSerialsServer({
        categories: ['vehicle'],
        branchId: parsedBranch,
      });
      if (recRes.removed.length > 0) {
        return {
          ...lockRes,
          reconciledDeletedSerials: recRes.removed.map((r) => r.serialNo),
        };
      }
    } catch (err: any) {
      if (isStrictRemoteRequired()) {
        return {
          success: false,
          persistedToRemote: false,
          remoteError: err?.message || 'Tombstone persistence failed',
        };
      }
    }
  }
  return lockRes;
}

export async function getAllVehicleSerials(): Promise<Record<string, BatterySerialItem>> {
  const remoteMap = await readMetadataMap<BatterySerialItem>('vehicle_serials');
  if (remoteMap !== null) {
    const cleanRemote: Record<string, BatterySerialItem> = {};
    Object.entries(remoteMap).forEach(([k, item]) => {
      if (item && item.serialNo) cleanRemote[k] = item;
    });
    return cleanRemote;
  }

  const local = readLocalFile();
  return local.vehicleSerials || {};
}

export async function getVehicleSerial(serialNo: string): Promise<BatterySerialItem | null> {
  if (typeof serialNo !== 'string' || !serialNo.trim()) return null;
  const all = await getAllVehicleSerials();
  const norm = serialNo.trim().toUpperCase();
  if (all[norm]) return all[norm];
  if (all[serialNo]) return all[serialNo];
  return (
    Object.values(all).find(
      (v) =>
        v?.serialNo?.trim().toUpperCase() === norm ||
        v?.chassisNo?.trim().toUpperCase() === norm
    ) || null
  );
}

async function enrichVehicleItemsFromMfgLogs(
  items: BatterySerialItem[]
): Promise<BatterySerialItem[]> {
  const needsLookup = items.some(
    (it) => it && (!it.motorNo || !it.controllerNo || !it.chassisNo || !it.containerLotNo)
  );
  if (!needsLookup) return items;
  let logs: Record<string, ManufacturingRecord> = {};
  try {
    logs = await getAllManufacturingLogs();
  } catch {
    return items;
  }
  const byKey = new Map<string, ManufacturingRecord>();
  Object.values(logs).forEach((m) => {
    if (!m) return;
    if (m.vehicleSerialNo) byKey.set(m.vehicleSerialNo.trim().toUpperCase(), m);
    if (m.chassisNo) byKey.set(m.chassisNo.trim().toUpperCase(), m);
  });
  return items.map((it) => {
    if (!it) return it;
    const snKey = (it.serialNo || '').trim().toUpperCase();
    const chsKey = (it.chassisNo || '').trim().toUpperCase();
    const mfg = byKey.get(snKey) || (chsKey ? byKey.get(chsKey) : undefined);
    if (!mfg) return it;
    return {
      ...it,
      chassisNo: it.chassisNo || mfg.chassisNo || undefined,
      motorNo: it.motorNo || mfg.motorNo || undefined,
      controllerNo: it.controllerNo || mfg.controllerNo || undefined,
      batchNo: it.batchNo || mfg.colour || undefined,
      containerLotNo: it.containerLotNo || mfg.containerLotNo || undefined,
      chassisLotNo: it.chassisLotNo || mfg.chassisLotNo || undefined,
      motorLotNo: it.motorLotNo || mfg.motorLotNo || undefined,
      controllerLotNo: it.controllerLotNo || mfg.controllerLotNo || undefined,
    };
  });
}

export async function saveVehicleSerialWithStatus(
  item: BatterySerialItem,
  actorLoginId?: string,
  options?: { enforceStockCapacity?: boolean; rejectIfCurrentlyActive?: boolean }
): Promise<{ item: BatterySerialItem; persistedToRemote: boolean; remoteError?: string }> {
  const normalizedSerial = assertStrictRealSerialItem(item, 'vehicle');
  const normalizedItem: BatterySerialItem = { ...item, serialNo: normalizedSerial };

  return withDbKeyLock('meta:vehicle_serials', async () => {
    const existingAll = await getAllVehicleSerials();
    const prevItem = existingAll[normalizedSerial] || existingAll[item.serialNo];
    const [enrichedItem] = await enrichVehicleItemsFromMfgLogs([
      applySerialActorAttribution(normalizedItem, prevItem, actorLoginId),
    ]);
    const attributedItem = enrichedItem;

    assertNoActiveSerialConflictServer('vehicle', [attributedItem], existingAll, options);
    assertValidOutwardSerialsServer('vehicle', [attributedItem], existingAll);
    if (options?.enforceStockCapacity && attributedItem.status !== 'dispatched') {
      await assertSerialStockCapacityServer('vehicle', [attributedItem], existingAll);
    }

    const merged = {
      ...existingAll,
      [attributedItem.serialNo]: attributedItem,
    };

    const res = await writeMetadataValue(
      'vehicle_serials',
      merged,
      `saveVehicleSerial:${attributedItem.serialNo}`
    );
    if (!isStrictRemoteRequired() || res.persistedToRemote) {
      mirrorToLocalFile((local) => {
        local.vehicleSerials = merged;
      });
    }
    return { item: attributedItem, persistedToRemote: res.persistedToRemote, remoteError: res.remoteError };
  });
}

export async function saveVehicleSerial(
  item: BatterySerialItem,
  actorLoginId?: string
): Promise<BatterySerialItem> {
  const res = await saveVehicleSerialWithStatus(item, actorLoginId);
  return res.item;
}

export async function bulkSaveVehicleSerialsWithStatus(
  items: BatterySerialItem[],
  actorLoginId?: string,
  options?: { enforceStockCapacity?: boolean; rejectIfCurrentlyActive?: boolean }
): Promise<{ items: BatterySerialItem[]; persistedToRemote: boolean; remoteError?: string }> {
  if (!Array.isArray(items)) {
    throw createSerialCapacityError('Strict rule: vehicle serial items payload must be an array.');
  }
  if (items.length === 0) {
    await assertRemoteDbReadyIfConfigured();
    return { items: [], persistedToRemote: isRemoteDbConfigured() };
  }
  const validItems = items.map((item) => ({
    ...item,
    serialNo: assertStrictRealSerialItem(item, 'vehicle'),
  }));
  const seenBatch = new Set<string>();
  for (const it of validItems) {
    if (seenBatch.has(it.serialNo)) {
      throw createSerialCapacityError(`Strict rule: duplicate vehicle serial number "${it.serialNo}" in batch.`);
    }
    seenBatch.add(it.serialNo);
  }

  return withDbKeyLock('meta:vehicle_serials', async () => {
    const existingAll = await getAllVehicleSerials();
    const attributedItems = await enrichVehicleItemsFromMfgLogs(
      validItems.map((item) =>
        applySerialActorAttribution(
          item,
          existingAll[item.serialNo] ||
            Object.values(existingAll).find(
              (v) => v?.serialNo?.trim().toUpperCase() === item.serialNo
            ),
          actorLoginId
        )
      )
    );
    assertNoActiveSerialConflictServer('vehicle', attributedItems, existingAll, options);
    assertValidOutwardSerialsServer('vehicle', attributedItems, existingAll);
    if (options?.enforceStockCapacity) {
      await assertSerialStockCapacityServer('vehicle', attributedItems, existingAll);
    }
    const merged = { ...existingAll };
    attributedItems.forEach((item) => {
      merged[item.serialNo] = item;
    });

    const res = await writeMetadataValue(
      'vehicle_serials',
      merged,
      `bulkSaveVehicleSerials:${attributedItems.length}`
    );
    if (!isStrictRemoteRequired() || res.persistedToRemote) {
      mirrorToLocalFile((local) => {
        local.vehicleSerials = merged;
      });
    }
    return { items: attributedItems, persistedToRemote: res.persistedToRemote, remoteError: res.remoteError };
  });
}

export async function bulkSaveVehicleSerials(
  items: BatterySerialItem[],
  actorLoginId?: string
): Promise<BatterySerialItem[]> {
  const res = await bulkSaveVehicleSerialsWithStatus(items, actorLoginId);
  return res.items;
}

export async function deleteVehicleSerial(serialNo: string): Promise<{
  success: boolean;
  persistedToRemote: boolean;
  remoteError?: string;
}> {
  if (typeof serialNo !== 'string' || !serialNo.trim()) {
    return { success: false, persistedToRemote: false, remoteError: 'Valid serialNo is required' };
  }
  const norm = serialNo.trim().toUpperCase();
  try {
    return await withDbKeyLock('meta:vehicle_serials', async () => {
      const existingAll = await getAllVehicleSerials();
      let deletedItem: BatterySerialItem | undefined;
      Object.keys(existingAll).forEach((k) => {
        if (k === serialNo || k.trim().toUpperCase() === norm) {
          deletedItem = deletedItem || existingAll[k];
          delete existingAll[k];
        }
      });
      const res = await writeMetadataValue('vehicle_serials', existingAll, `deleteVehicleSerial:${norm}`);
      const success = isStrictRemoteRequired() ? res.persistedToRemote : true;
      if (success && deletedItem) {
        try {
          await recordSyncTombstone('vehicle_serial', norm, deletedItem.branchId, 'vehicle');
        } catch (err: any) {
          if (isStrictRemoteRequired()) {
            throw new Error(err?.message || 'Tombstone persistence failed');
          }
        }
      }
      if (!isStrictRemoteRequired() || res.persistedToRemote) {
        mirrorToLocalFile((local) => {
          const vehSerials = local.vehicleSerials;
          if (vehSerials) {
            Object.keys(vehSerials).forEach((k) => {
              if (k === serialNo || k.trim().toUpperCase() === norm) {
                delete vehSerials[k];
              }
            });
          }
        });
      }
      return { success, persistedToRemote: res.persistedToRemote, remoteError: res.remoteError };
    });
  } catch (err: any) {
    return {
      success: false,
      persistedToRemote: false,
      remoteError: err?.message || 'Tombstone persistence failed',
    };
  }
}

// =========================================================================
// Factory-Only Component Stock Registers (Chassis, Motor, Controller)
// & Unified Vehicle Manufacturing Workflow (Branch 5: vehicle_factory)
// =========================================================================

export type FactoryComponentCategoryId = 'chassis' | 'motor' | 'controller';

const COMPONENT_META_KEYS: Record<
  FactoryComponentCategoryId,
  {
    ledgersKey: string;
    columnsKey: string;
    serialsKey: string;
    defaultColumns: BatteryColumn[];
    localLedgersField: 'chassisLedgers' | 'motorLedgers' | 'controllerLedgers';
    localColumnsField: 'chassisColumns' | 'motorColumns' | 'controllerColumns';
    localSerialsField: 'chassisSerials' | 'motorSerials' | 'controllerSerials';
  }
> = {
  chassis: {
    ledgersKey: 'chassis_ledgers',
    columnsKey: 'chassis_columns',
    serialsKey: 'chassis_serials',
    defaultColumns: DEFAULT_CHASSIS_COLUMNS,
    localLedgersField: 'chassisLedgers',
    localColumnsField: 'chassisColumns',
    localSerialsField: 'chassisSerials',
  },
  motor: {
    ledgersKey: 'motor_ledgers',
    columnsKey: 'motor_columns',
    serialsKey: 'motor_serials',
    defaultColumns: DEFAULT_MOTOR_COLUMNS,
    localLedgersField: 'motorLedgers',
    localColumnsField: 'motorColumns',
    localSerialsField: 'motorSerials',
  },
  controller: {
    ledgersKey: 'controller_ledgers',
    columnsKey: 'controller_columns',
    serialsKey: 'controller_serials',
    defaultColumns: DEFAULT_CONTROLLER_COLUMNS,
    localLedgersField: 'controllerLedgers',
    localColumnsField: 'controllerColumns',
    localSerialsField: 'controllerSerials',
  },
};

export async function getComponentColumns(
  category: FactoryComponentCategoryId
): Promise<BatteryColumn[]> {
  const cfg = COMPONENT_META_KEYS[category];
  await assertRemoteDbReadyIfConfigured();

  if (isPostgresConnected && pgPool) {
    const res = await pgQueryWithRetry(
      `SELECT data FROM battery_metadata WHERE key = $1`,
      [cfg.columnsKey]
    );
    recordSupabaseMetaReadSnapshot(cfg.columnsKey, res.rows.length > 0, res.rows[0]?.data);
    if (res.rows.length > 0 && res.rows[0].data) {
      const parsed =
        typeof res.rows[0].data === 'string' ? JSON.parse(res.rows[0].data) : res.rows[0].data;
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
    return cfg.defaultColumns;
  }

  if (isSupabaseReady && supabaseClient) {
    const { data, error } = await supabaseClient
      .from('battery_metadata')
      .select('data')
      .eq('key', cfg.columnsKey)
      .maybeSingle();
    if (error) {
      throw new Error(error.message || `Supabase get${category}Columns failed`);
    }
    recordSupabaseMetaReadSnapshot(cfg.columnsKey, Boolean(data?.data), data?.data);
    if (data?.data) {
      const parsed = typeof data.data === 'string' ? JSON.parse(data.data) : data.data;
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
    return cfg.defaultColumns;
  }

  const local = readLocalFile();
  const cols = local[cfg.localColumnsField];
  return Array.isArray(cols) && cols.length > 0 ? cols : cfg.defaultColumns;
}

export async function saveComponentColumnsWithStatus(
  category: FactoryComponentCategoryId,
  columns: BatteryColumn[]
): Promise<{ columns: BatteryColumn[]; persistedToRemote: boolean; remoteError?: string }> {
  const cfg = COMPONENT_META_KEYS[category];
  const res = await writeMetadataValue(cfg.columnsKey, columns, `saveComponentColumns:${category}`);
  if (!isStrictRemoteRequired() || res.persistedToRemote) {
    mirrorToLocalFile((local) => {
      local[cfg.localColumnsField] = columns;
    });
  }
  return { columns, persistedToRemote: res.persistedToRemote, remoteError: res.remoteError };
}

export async function getAllComponentLedgers(
  category: FactoryComponentCategoryId
): Promise<Record<string, DayRecord>> {
  const cfg = COMPONENT_META_KEYS[category];
  const remoteMap = await readMetadataMap<DayRecord>(cfg.ledgersKey);
  if (remoteMap !== null) {
    const normalized: Record<string, DayRecord> = {};
    mergeNormalizedRecordMap(normalized, remoteMap);
    return normalized;
  }
  const local = readLocalFile();
  const normalized: Record<string, DayRecord> = {};
  mergeNormalizedRecordMap(normalized, local[cfg.localLedgersField] || {});
  return normalized;
}

export async function getComponentLedger(
  category: FactoryComponentCategoryId,
  dateKey: string
): Promise<DayRecord | null> {
  if (typeof dateKey !== 'string' || !dateKey.trim()) return null;
  const all = await getAllComponentLedgers(category);
  return all[dateKey] || null;
}

export async function saveComponentLedgerWithStatus(
  category: FactoryComponentCategoryId,
  record: DayRecord,
  actorLoginId?: string
): Promise<SaveRecordResult> {
  if (!record || typeof record.date !== 'string' || !record.date.trim()) {
    throw new Error('Valid record date is required');
  }
  const cfg = COMPONENT_META_KEYS[category];
  const branchId = FACTORY_BRANCH_ID;
  const storageKey = getBatteryRecordKey(branchId, record.date);

  const lockResult: SaveRecordResult = await withDbKeyLock(`meta:${cfg.ledgersKey}`, async () => {
    await assertRemoteDbReadyIfConfigured();

    const nowIso = new Date().toISOString();
    const cleanActor = actorLoginId ? String(actorLoginId).trim().toLowerCase() : '';

    const [allLedgers, columns] = await Promise.all([
      getAllComponentLedgers(category),
      isStrictRemoteRequired()
        ? getComponentColumns(category)
        : getComponentColumns(category).catch(() => cfg.defaultColumns),
    ]);
  const prevRecord = allLedgers[storageKey] || null;

  const prevTxIds = new Set((prevRecord?.transactions || []).map((t) => t.id));
  const incomingTx = Array.isArray(record.transactions) ? record.transactions : [];
  const stampedIncomingTx: StockTransactionEntry[] = incomingTx.map((tx) =>
    prevTxIds.has(tx.id)
      ? tx
      : {
          ...tx,
          category,
          branchId,
          performedBy: cleanActor || tx.performedBy || 'system',
        }
  );
  const mergedTx = mergeServerTransactions(prevRecord?.transactions || [], stampedIncomingTx);
  const newlyAddedTx = stampedIncomingTx.filter((tx) => !prevTxIds.has(tx.id));

  const trackedModels: Array<{ id: string; name: string }> = [
    ...(columns.length > 0 ? columns : cfg.defaultColumns).map((c) => ({ id: c.id, name: c.name })),
    { id: 'repair', name: getSpecialModelLabel('repair', category) },
    { id: 'service', name: getSpecialModelLabel('service', category, 'short') },
  ];

  const hasNewTxFor = (modelId: string, isOut: boolean) =>
    newlyAddedTx.some(
      (t) =>
        t.modelId === modelId &&
        (isOut ? t.quantity < 0 || t.action === 'out' || t.action === 'repair_out' : t.quantity > 0)
    );

  const syntheticTx: StockTransactionEntry[] = [];
  const effectiveActor = cleanActor || record.lastModifiedBy || prevRecord?.lastModifiedBy || '';

  if (effectiveActor) {
    trackedModels.forEach((m) => {
      const prevIn = Number(prevRecord?.inStock?.[m.id] || 0);
      const nextIn = Number(record.inStock?.[m.id] || 0);
      const deltaIn = nextIn - prevIn;
      const inCause =
        (m.id === 'repair' ? record.repairInCause : record.inCause?.[m.id]) ||
        record.totalInCause ||
        '';

      if (deltaIn !== 0 && !hasNewTxFor(m.id, false)) {
        syntheticTx.push({
          id: `tx_${category}_srv_${Date.now()}_${m.id}_in_${Math.random().toString(36).slice(2, 6)}`,
          timestamp: nowIso,
          date: record.date,
          branchId,
          category,
          action: m.id === 'repair' ? 'repair_in' : m.id === 'service' ? 'service' : 'in',
          modelId: m.id,
          modelName: m.name,
          quantity: deltaIn,
          cause: inCause || undefined,
          performedBy: effectiveActor,
        });
      }

      const prevOut = Number(prevRecord?.outStock?.[m.id] || 0);
      const nextOut = Number(record.outStock?.[m.id] || 0);
      const deltaOut = nextOut - prevOut;
      const outCause =
        (m.id === 'repair' ? record.repairOutCause : record.outCause?.[m.id]) ||
        record.totalOutCause ||
        '';

      if (deltaOut !== 0 && !hasNewTxFor(m.id, true)) {
        syntheticTx.push({
          id: `tx_${category}_srv_${Date.now()}_${m.id}_out_${Math.random().toString(36).slice(2, 6)}`,
          timestamp: nowIso,
          date: record.date,
          branchId,
          category,
          action: m.id === 'repair' ? 'repair_out' : m.id === 'service' ? 'service' : 'out',
          modelId: m.id,
          modelName: m.name,
          quantity: deltaOut,
          cause: outCause || undefined,
          performedBy: effectiveActor,
        });
      }
    });
  }

  const finalTransactions = mergeServerTransactions(mergedTx, syntheticTx).slice(-500);
  const hasMovementOrRemarks =
    finalTransactions.length > 0 ||
    Object.values(record.inStock || {}).some((v) => Number(v || 0) !== 0) ||
    Object.values(record.outStock || {}).some((v) => Number(v || 0) !== 0) ||
    Object.values(record.inCause || {}).some((v) => typeof v === 'string' && v.trim() !== '') ||
    Object.values(record.outCause || {}).some((v) => typeof v === 'string' && v.trim() !== '') ||
    Boolean(record.totalInCause?.trim()) ||
    Boolean(record.totalOutCause?.trim()) ||
    Boolean(record.repairInCause?.trim()) ||
    Boolean(record.repairOutCause?.trim()) ||
    Boolean(record.hasManualOpeningOverride);
  const preserveAuto = Boolean(record.isAutoGenerated && !hasMovementOrRemarks);

  const updatedRecord: DayRecord = {
    ...record,
    branchId,
    isAutoGenerated: preserveAuto,
    lastModified: preserveAuto
      ? record.lastModified || prevRecord?.lastModified || nowIso
      : nowIso,
    lastModifiedBy: cleanActor || record.lastModifiedBy || prevRecord?.lastModifiedBy,
    transactions: finalTransactions,
  };

  assertLedgerOutwardNotNegativeServer(
    prevRecord,
    updatedRecord,
    columns.length > 0 ? columns : cfg.defaultColumns,
    category
  );

  const mergedLedgers: Record<string, DayRecord> = {
    ...allLedgers,
    [storageKey]: updatedRecord,
  };

  const writeRes = await writeMetadataValue(
    cfg.ledgersKey,
    mergedLedgers,
    `saveComponentLedger:${category}:${storageKey}`
  );

  if (!isStrictRemoteRequired() || writeRes.persistedToRemote) {
    mirrorToLocalFile((local) => {
      local[cfg.localLedgersField] = mergedLedgers;
    });
    await logAudit(`SAVE_${category.toUpperCase()}_LEDGER`, {
      key: storageKey,
      date: record.date,
      branchId,
      performedBy: updatedRecord.lastModifiedBy || 'system',
    });
  }

  return {
    record: updatedRecord,
    persistedToRemote: writeRes.persistedToRemote,
    remoteError: writeRes.remoteError,
  };
  });

  if (!isStrictRemoteRequired() || lockResult.persistedToRemote) {
    const recRes = await reconcileZeroStockAndExcessSerialsServer({
      categories: [category],
      branchId,
    }).catch(() => ({ removedCount: 0, removed: [] as Array<{ serialNo: string }> }));
    if (recRes.removed.length > 0) {
      lockResult.reconciledDeletedSerials = recRes.removed.map((r) => r.serialNo);
    }
  }
  return lockResult;
}

export async function deleteComponentLedger(
  category: FactoryComponentCategoryId,
  dateKey: string
): Promise<{
  success: boolean;
  persistedToRemote: boolean;
  remoteError?: string;
  reconciledDeletedSerials?: string[];
}> {
  if (typeof dateKey !== 'string' || !dateKey.trim()) {
    return { success: false, persistedToRemote: false, remoteError: 'Valid record date is required' };
  }
  const cfg = COMPONENT_META_KEYS[category];
  let lockRes: {
    success: boolean;
    persistedToRemote: boolean;
    remoteError?: string;
    reconciledDeletedSerials?: string[];
  };
  try {
    lockRes = await withDbKeyLock(`meta:${cfg.ledgersKey}`, async () => {
      const all = await getAllComponentLedgers(category);
      const existed = Boolean(all[dateKey]);
      if (existed) {
        delete all[dateKey];
      }
      const writeRes = await writeMetadataValue(
        cfg.ledgersKey,
        all,
        `deleteComponentLedger:${category}:${dateKey}`
      );
      const success = isStrictRemoteRequired() ? writeRes.persistedToRemote : true;
      if (success && existed) {
        try {
          await recordSyncTombstone(
            `${category}_record` as SyncTombstoneEntry['entityType'],
            dateKey,
            FACTORY_BRANCH_ID,
            category
          );
        } catch (err: any) {
          if (isStrictRemoteRequired()) {
            throw new Error(err?.message || 'Tombstone persistence failed');
          }
        }
      }
      if (!isStrictRemoteRequired() || writeRes.persistedToRemote) {
        mirrorToLocalFile((local) => {
          const map = local[cfg.localLedgersField];
          if (map && map[dateKey]) delete map[dateKey];
        });
      }
      return { success, persistedToRemote: writeRes.persistedToRemote, remoteError: writeRes.remoteError };
    });
  } catch (err: any) {
    return {
      success: false,
      persistedToRemote: false,
      remoteError: err?.message || 'Tombstone persistence failed',
    };
  }

  if (lockRes.success) {
    try {
      const recRes = await reconcileZeroStockAndExcessSerialsServer({
        categories: [category],
        branchId: FACTORY_BRANCH_ID,
      });
      if (recRes.removed.length > 0) {
        return {
          ...lockRes,
          reconciledDeletedSerials: recRes.removed.map((r) => r.serialNo),
        };
      }
    } catch (err: any) {
      if (isStrictRemoteRequired()) {
        return {
          success: false,
          persistedToRemote: false,
          remoteError: err?.message || 'Tombstone persistence failed',
        };
      }
    }
  }
  return lockRes;
}

export async function getAllComponentSerials(
  category: FactoryComponentCategoryId
): Promise<Record<string, BatterySerialItem>> {
  const cfg = COMPONENT_META_KEYS[category];
  const remoteMap = await readMetadataMap<BatterySerialItem>(cfg.serialsKey);
  if (remoteMap !== null) {
    const cleanRemote: Record<string, BatterySerialItem> = {};
    Object.entries(remoteMap).forEach(([k, item]) => {
      if (item && item.serialNo) cleanRemote[k] = item;
    });
    return cleanRemote;
  }
  const local = readLocalFile();
  return local[cfg.localSerialsField] || {};
}

export async function getComponentSerial(
  category: FactoryComponentCategoryId,
  serialNo: string
): Promise<BatterySerialItem | null> {
  if (typeof serialNo !== 'string' || !serialNo.trim()) return null;
  const all = await getAllComponentSerials(category);
  return all[serialNo.trim().toUpperCase()] || all[serialNo] || null;
}

export async function saveComponentSerialWithStatus(
  category: FactoryComponentCategoryId,
  item: BatterySerialItem,
  actorLoginId?: string,
  options?: { enforceStockCapacity?: boolean; rejectIfCurrentlyActive?: boolean }
): Promise<{ item: BatterySerialItem; persistedToRemote: boolean; remoteError?: string }> {
  const cfg = COMPONENT_META_KEYS[category];
  const normalizedSerial = assertStrictRealSerialItem(item, category);
  const normalizedItem: BatterySerialItem = {
    ...item,
    serialNo: normalizedSerial,
    branchId: FACTORY_BRANCH_ID,
  };

  return withDbKeyLock(`meta:${cfg.serialsKey}`, async () => {
    const existingAll = await getAllComponentSerials(category);
    const prevItem = existingAll[normalizedSerial];
    const attributedItem = applySerialActorAttribution(normalizedItem, prevItem, actorLoginId);

    assertNoActiveSerialConflictServer(category, [attributedItem], existingAll, options);
    assertValidOutwardSerialsServer(category, [attributedItem], existingAll);
    if (options?.enforceStockCapacity && attributedItem.status !== 'dispatched') {
      await assertSerialStockCapacityServer(category, [attributedItem], existingAll);
    }

    const merged = {
      ...existingAll,
      [attributedItem.serialNo]: attributedItem,
    };

    const res = await writeMetadataValue(
      cfg.serialsKey,
      merged,
      `saveComponentSerial:${category}:${attributedItem.serialNo}`
    );
    if (!isStrictRemoteRequired() || res.persistedToRemote) {
      mirrorToLocalFile((local) => {
        local[cfg.localSerialsField] = merged;
      });
    }
    return { item: attributedItem, persistedToRemote: res.persistedToRemote, remoteError: res.remoteError };
  });
}

export async function bulkSaveComponentSerialsWithStatus(
  category: FactoryComponentCategoryId,
  items: BatterySerialItem[],
  actorLoginId?: string,
  options?: { enforceStockCapacity?: boolean; rejectIfCurrentlyActive?: boolean }
): Promise<{ items: BatterySerialItem[]; persistedToRemote: boolean; remoteError?: string }> {
  const cfg = COMPONENT_META_KEYS[category];
  if (!Array.isArray(items)) {
    throw createSerialCapacityError(`Strict rule: ${category} serial items payload must be an array.`);
  }
  if (items.length === 0) {
    await assertRemoteDbReadyIfConfigured();
    return { items: [], persistedToRemote: isRemoteDbConfigured() };
  }
  const validItems = items.map((item) => ({
    ...item,
    serialNo: assertStrictRealSerialItem(item, category),
    branchId: FACTORY_BRANCH_ID,
  }));
  const seenBatch = new Set<string>();
  for (const it of validItems) {
    if (seenBatch.has(it.serialNo)) {
      throw createSerialCapacityError(`Strict rule: duplicate ${category} serial number "${it.serialNo}" in batch.`);
    }
    seenBatch.add(it.serialNo);
  }

  return withDbKeyLock(`meta:${cfg.serialsKey}`, async () => {
    const existingAll = await getAllComponentSerials(category);
    const attributedItems = validItems.map((item) =>
      applySerialActorAttribution(item, existingAll[item.serialNo], actorLoginId)
    );
    assertNoActiveSerialConflictServer(category, attributedItems, existingAll, options);
    assertValidOutwardSerialsServer(category, attributedItems, existingAll);
    if (options?.enforceStockCapacity) {
      await assertSerialStockCapacityServer(category, attributedItems, existingAll);
    }
    const merged = { ...existingAll };
    attributedItems.forEach((item) => {
      merged[item.serialNo] = item;
    });

    const res = await writeMetadataValue(
      cfg.serialsKey,
      merged,
      `bulkSaveComponentSerials:${category}:${attributedItems.length}`
    );
    if (!isStrictRemoteRequired() || res.persistedToRemote) {
      mirrorToLocalFile((local) => {
        local[cfg.localSerialsField] = merged;
      });
    }
    return { items: attributedItems, persistedToRemote: res.persistedToRemote, remoteError: res.remoteError };
  });
}

export async function deleteComponentSerial(
  category: FactoryComponentCategoryId,
  serialNo: string
): Promise<{
  success: boolean;
  persistedToRemote: boolean;
  remoteError?: string;
}> {
  if (typeof serialNo !== 'string' || !serialNo.trim()) {
    return { success: false, persistedToRemote: false, remoteError: 'Valid serialNo is required' };
  }
  const cfg = COMPONENT_META_KEYS[category];
  try {
    return await withDbKeyLock(`meta:${cfg.serialsKey}`, async () => {
      const existingAll = await getAllComponentSerials(category);
      const norm = serialNo.trim().toUpperCase();
      let deletedItem: BatterySerialItem | undefined;
      Object.keys(existingAll).forEach((k) => {
        if (k === serialNo || k.trim().toUpperCase() === norm) {
          deletedItem = deletedItem || existingAll[k];
          delete existingAll[k];
        }
      });

      const res = await writeMetadataValue(
        cfg.serialsKey,
        existingAll,
        `deleteComponentSerial:${category}:${norm}`
      );
      const success = isStrictRemoteRequired() ? res.persistedToRemote : true;
      if (success && deletedItem) {
        try {
          await recordSyncTombstone(
            `${category}_serial` as SyncTombstoneEntry['entityType'],
            norm,
            deletedItem.branchId || FACTORY_BRANCH_ID,
            category
          );
        } catch (err: any) {
          if (isStrictRemoteRequired()) {
            throw new Error(err?.message || 'Tombstone persistence failed');
          }
        }
      }
      if (!isStrictRemoteRequired() || res.persistedToRemote) {
        mirrorToLocalFile((local) => {
          const map = local[cfg.localSerialsField];
          if (map) {
            Object.keys(map).forEach((k) => {
              if (k === serialNo || k.trim().toUpperCase() === norm) {
                delete map[k];
              }
            });
          }
        });
      }
      return { success, persistedToRemote: res.persistedToRemote, remoteError: res.remoteError };
    });
  } catch (err: any) {
    return {
      success: false,
      persistedToRemote: false,
      remoteError: err?.message || 'Tombstone persistence failed',
    };
  }
}

export async function getAllManufacturingLogs(): Promise<Record<string, ManufacturingRecord>> {
  const remoteMap = await readMetadataMap<ManufacturingRecord>('manufacturing_logs');
  if (remoteMap !== null) {
    return remoteMap;
  }
  const local = readLocalFile();
  return local.manufacturingLogs || {};
}

function resolveMatchingColumnForFactory(
  columns: BatteryColumn[],
  requestedModelId: string,
  requestedModelName: string
): { id: string; name: string } {
  const cleanId = String(requestedModelId || '').trim();
  const cleanName = String(requestedModelName || '').trim();
  const byId = columns.find((c) => c.id === cleanId);
  if (byId) return { id: byId.id, name: byId.name };
  const lowerId = cleanId.toLowerCase();
  const lowerName = cleanName.toLowerCase();
  const byLower = columns.find(
    (c) =>
      c.id.toLowerCase() === lowerId ||
      c.name.toLowerCase() === lowerName ||
      c.name.toLowerCase() === lowerId
  );
  if (byLower) return { id: byLower.id, name: byLower.name };
  return { id: cleanId || 'vista', name: cleanName || cleanId || 'Vista' };
}

function getOrSeedFactoryLedgerForDate(
  ledgersMap: Record<string, DayRecord>,
  date: string,
  columns: BatteryColumn[],
  nowIso: string
): DayRecord {
  const targetKey = getBatteryRecordKey(FACTORY_BRANCH_ID, date);
  const existing = ledgersMap[targetKey];
  if (existing) {
    return {
      ...existing,
      branchId: FACTORY_BRANCH_ID,
      stock: { ...(existing.stock || {}) },
      inStock: { ...(existing.inStock || {}) },
      inCause: { ...(existing.inCause || {}) },
      outStock: { ...(existing.outStock || {}) },
      outCause: { ...(existing.outCause || {}) },
      transactions: Array.isArray(existing.transactions) ? [...existing.transactions] : [],
      colourLedger: existing.colourLedger
        ? JSON.parse(JSON.stringify(existing.colourLedger))
        : undefined,
    };
  }

  const targetIso = toIsoDateServer(date);
  const factoryRecs = Object.entries(ledgersMap)
    .filter(([k, r]) => {
      const bId = r?.branchId || parseBatteryRecordKey(k).branchId;
      return bId === FACTORY_BRANCH_ID && r?.date && toIsoDateServer(r.date) < targetIso;
    })
    .map(([, r]) => r)
    .sort((a, b) => toIsoDateServer(b.date).localeCompare(toIsoDateServer(a.date)));

  const prev = factoryRecs[0];
  const base = buildEmptyServerDayRecord(date, FACTORY_BRANCH_ID, columns, nowIso, false);
  if (!prev) return base;

  const nextStock: Record<string, number> = { ...base.stock };
  columns.forEach((c) => {
    nextStock[c.id] =
      Number(prev.stock?.[c.id] || 0) +
      Number(prev.inStock?.[c.id] || 0) +
      Number(prev.outStock?.[c.id] || 0);
  });
  nextStock['repair'] =
    Number(prev.stock?.['repair'] || 0) +
    Number(prev.inStock?.['repair'] || 0) +
    Number(prev.outStock?.['repair'] || 0);
  nextStock['service'] =
    Number(prev.stock?.['service'] || 0) +
    Number(prev.inStock?.['service'] || 0) +
    Number(prev.outStock?.['service'] || 0);

  let nextColourLedger: DayRecord['colourLedger'] | undefined;
  if (prev.colourLedger) {
    nextColourLedger = {};
    Object.entries(prev.colourLedger).forEach(([mId, colourMap]) => {
      if (!colourMap) return;
      nextColourLedger![mId] = {};
      Object.entries(colourMap).forEach(([cKey, vals]) => {
        const closing =
          Number(vals?.opening || 0) + Number(vals?.in || 0) + Number(vals?.out || 0);
        nextColourLedger![mId][cKey] = { opening: closing, in: 0, out: 0 };
      });
    });
  }

  return {
    ...base,
    stock: nextStock,
    colourLedger: nextColourLedger,
  };
}

function cascadeFactoryLedgerForward(
  ledgersMap: Record<string, DayRecord>,
  fromDate: string,
  columns: BatteryColumn[],
  carryColourLedger = false
): DayRecord[] {
  const fromIso = toIsoDateServer(fromDate);
  const allCols = [
    ...columns.map((c) => c.id),
    'repair',
    'service',
  ];

  const factoryEntries = Object.entries(ledgersMap)
    .filter(([k, rec]) => {
      const bId = rec?.branchId || parseBatteryRecordKey(k).branchId;
      return bId === FACTORY_BRANCH_ID && rec?.date;
    })
    .sort(([, a], [, b]) => toIsoDateServer(a.date).localeCompare(toIsoDateServer(b.date)));

  const startIdx = factoryEntries.findIndex(([, r]) => toIsoDateServer(r.date) === fromIso);
  if (startIdx === -1) return [];

  const updatedList: DayRecord[] = [];
  for (let i = startIdx + 1; i < factoryEntries.length; i++) {
    const [key, curr] = factoryEntries[i];
    if (curr.hasManualOpeningOverride) break;
    const prev = factoryEntries[i - 1][1];
    const nextStock = { ...(curr.stock || {}) };
    allCols.forEach((colId) => {
      nextStock[colId] =
        Number(prev.stock?.[colId] || 0) +
        Number(prev.inStock?.[colId] || 0) +
        Number(prev.outStock?.[colId] || 0);
    });

    let nextColourLedger = curr.colourLedger;
    if (carryColourLedger && prev.colourLedger) {
      nextColourLedger = curr.colourLedger ? JSON.parse(JSON.stringify(curr.colourLedger)) : {};
      Object.entries(prev.colourLedger).forEach(([mId, prevColours]) => {
        if (!prevColours) return;
        if (!nextColourLedger![mId]) nextColourLedger![mId] = {};
        Object.entries(prevColours).forEach(([cKey, pVals]) => {
          const prevClosing =
            Number(pVals?.opening || 0) + Number(pVals?.in || 0) + Number(pVals?.out || 0);
          const curMatchKey =
            Object.keys(nextColourLedger![mId]).find(
              (k) => normalizeVehicleColourName(k) === normalizeVehicleColourName(cKey)
            ) || cKey;
          const existingCell = nextColourLedger![mId][curMatchKey] || { opening: 0, in: 0, out: 0 };
          nextColourLedger![mId][curMatchKey] = {
            opening: prevClosing,
            in: Number(existingCell.in || 0),
            out: Number(existingCell.out || 0),
          };
        });
      });
    }

    const cascaded: DayRecord = {
      ...curr,
      branchId: FACTORY_BRANCH_ID,
      stock: nextStock,
      ...(nextColourLedger ? { colourLedger: nextColourLedger } : {}),
    };
    ledgersMap[key] = cascaded;
    factoryEntries[i] = [key, cascaded];
    updatedList.push(cascaded);
  }
  return updatedList;
}

export interface ManufacturingUnitInput {
  modelId: string;
  modelName?: string;
  colour: string;
  chassisNo: string;
  motorNo: string;
  controllerNo: string;
  containerLotNo?: string;
  chassisLotNo?: string;
  motorLotNo?: string;
  controllerLotNo?: string;
}

export async function executeVehicleManufacturing(
  input: {
    date?: string;
    modelId?: string;
    modelName?: string;
    colour?: string;
    chassisNo?: string;
    motorNo?: string;
    controllerNo?: string;
    containerLotNo?: string;
    notes?: string;
    items?: ManufacturingUnitInput[];
  },
  actorLoginId?: string
): Promise<{
  manufacturingRecord: ManufacturingRecord;
  manufacturingRecords: ManufacturingRecord[];
  vehicleRecord: DayRecord;
  vehicleCascadedRecords: DayRecord[];
  vehicleSerial: BatterySerialItem;
  vehicleSerials: BatterySerialItem[];
  chassisRecord: DayRecord;
  chassisCascadedRecords: DayRecord[];
  chassisSerial: BatterySerialItem;
  chassisSerials: BatterySerialItem[];
  motorRecord: DayRecord;
  motorCascadedRecords: DayRecord[];
  motorSerial: BatterySerialItem;
  motorSerials: BatterySerialItem[];
  controllerRecord: DayRecord;
  controllerCascadedRecords: DayRecord[];
  controllerSerial: BatterySerialItem;
  controllerSerials: BatterySerialItem[];
  reconciledDeletedSerialsByCategory?: Partial<Record<StockCategoryId, string[]>>;
  persistedToRemote: boolean;
  remoteError?: string;
}> {
  const todayIST = getIndianTodayDateServer();
  const date = String(input.date || todayIST).trim();
  if (!/^\d{2}-\d{2}-\d{4}$/.test(date)) {
    throw new Error('Valid manufacturing date in DD-MM-YYYY format is required');
  }
  if (toIsoDateServer(date) > toIsoDateServer(todayIST)) {
    throw new Error(`Cannot record manufacturing for future date ${date}`);
  }

  const rawUnits: ManufacturingUnitInput[] =
    Array.isArray(input.items) && input.items.length > 0
      ? input.items
      : [
          {
            modelId: String(input.modelId || ''),
            modelName: input.modelName,
            colour: String(input.colour || ''),
            chassisNo: String(input.chassisNo || ''),
            motorNo: String(input.motorNo || ''),
            controllerNo: String(input.controllerNo || ''),
            ...(input.containerLotNo ? { containerLotNo: String(input.containerLotNo) } : {}),
          },
        ];

  if (rawUnits.length > 50) {
    throw new Error('Cannot manufacture more than 50 vehicles in a single batch');
  }

  const mfgResult: {
    manufacturingRecord: ManufacturingRecord;
    manufacturingRecords: ManufacturingRecord[];
    vehicleRecord: DayRecord;
    vehicleCascadedRecords: DayRecord[];
    vehicleSerial: BatterySerialItem;
    vehicleSerials: BatterySerialItem[];
    chassisRecord: DayRecord;
    chassisCascadedRecords: DayRecord[];
    chassisSerial: BatterySerialItem;
    chassisSerials: BatterySerialItem[];
    motorRecord: DayRecord;
    motorCascadedRecords: DayRecord[];
    motorSerial: BatterySerialItem;
    motorSerials: BatterySerialItem[];
    controllerRecord: DayRecord;
    controllerCascadedRecords: DayRecord[];
    controllerSerial: BatterySerialItem;
    controllerSerials: BatterySerialItem[];
    reconciledDeletedSerialsByCategory?: Partial<Record<StockCategoryId, string[]>>;
    persistedToRemote: boolean;
    remoteError?: string;
  } = await withDbKeyLock('factory:manufacturing', async () => {
    await assertRemoteDbReadyIfConfigured();

    const cleanNotes = String(input.notes || '').trim();
    const cleanActor = actorLoginId ? String(actorLoginId).trim().toLowerCase() : 'v';

    const normalizedUnits = rawUnits.map((unit, idx) => {
      const unitLabel = rawUnits.length > 1 ? ` (Vehicle #${idx + 1})` : '';
      const chassisNo = String(unit.chassisNo || '').trim().toUpperCase();
      const motorNo = String(unit.motorNo || '').trim().toUpperCase();
      const controllerNo = String(unit.controllerNo || '').trim().toUpperCase();
      const colour = String(unit.colour || '').trim();
      const unitModelId = String(unit.modelId || '').trim();
      const unitModelName = String(unit.modelName || unitModelId).trim();

      if (!chassisNo || chassisNo.length < 3) {
        throw new Error(`Valid Chassis No. is required${unitLabel}`);
      }
      if (!motorNo || motorNo.length < 3) {
        throw new Error(`Valid Motor No. is required${unitLabel}`);
      }
      if (!controllerNo || controllerNo.length < 3) {
        throw new Error(`Valid Controller No. is required${unitLabel}`);
      }
      if (!unitModelId) {
        throw new Error(`Vehicle Model Name is required${unitLabel}`);
      }
      if (!colour) {
        throw new Error(`Vehicle Colour is required${unitLabel}`);
      }
      if (chassisNo === motorNo || chassisNo === controllerNo || motorNo === controllerNo) {
        throw new Error(
          `Chassis, Motor, and Controller numbers must be distinct${unitLabel}`
        );
      }

      const cleanLot = (val?: string | null) => {
        const s = String(val || '')
          .trim()
          .toUpperCase()
          .replace(/\s+/g, ' ');
        return s || undefined;
      };

      return {
        modelId: unitModelId,
        modelName: unitModelName,
        colour,
        chassisNo,
        motorNo,
        controllerNo,
        containerLotNo: cleanLot(unit.containerLotNo),
        chassisLotNo: cleanLot(unit.chassisLotNo),
        motorLotNo: cleanLot(unit.motorLotNo),
        controllerLotNo: cleanLot(unit.controllerLotNo),
      };
    });

    // Reject duplicates within the batch itself
    const seenBatchChassis = new Set<string>();
    const seenBatchMotors = new Set<string>();
    const seenBatchControllers = new Set<string>();
    normalizedUnits.forEach((u, idx) => {
      if (seenBatchChassis.has(u.chassisNo)) {
        throw new Error(`Duplicate Chassis No. ${u.chassisNo} in this manufacturing entry (Vehicle #${idx + 1})`);
      }
      if (seenBatchMotors.has(u.motorNo)) {
        throw new Error(`Duplicate Motor No. ${u.motorNo} in this manufacturing entry (Vehicle #${idx + 1})`);
      }
      if (seenBatchControllers.has(u.controllerNo)) {
        throw new Error(`Duplicate Controller No. ${u.controllerNo} in this manufacturing entry (Vehicle #${idx + 1})`);
      }
      seenBatchChassis.add(u.chassisNo);
      seenBatchMotors.add(u.motorNo);
      seenBatchControllers.add(u.controllerNo);
    });

    const strictRemote = isStrictRemoteRequired();
    const [
      vehicleColumns,
      chassisColumns,
      motorColumns,
      controllerColumns,
      vehicleLedgers,
      chassisLedgers,
      motorLedgers,
      controllerLedgers,
      vehicleSerials,
      chassisSerials,
      motorSerials,
      controllerSerials,
      manufacturingLogs,
    ] = await Promise.all([
      strictRemote ? getVehicleColumns() : getVehicleColumns().catch(() => DEFAULT_VEHICLE_COLUMNS),
      strictRemote
        ? getComponentColumns('chassis')
        : getComponentColumns('chassis').catch(() => DEFAULT_CHASSIS_COLUMNS),
      strictRemote
        ? getComponentColumns('motor')
        : getComponentColumns('motor').catch(() => DEFAULT_MOTOR_COLUMNS),
      strictRemote
        ? getComponentColumns('controller')
        : getComponentColumns('controller').catch(() => DEFAULT_CONTROLLER_COLUMNS),
      getAllVehicleLedgers(),
      getAllComponentLedgers('chassis'),
      getAllComponentLedgers('motor'),
      getAllComponentLedgers('controller'),
      getAllVehicleSerials(),
      getAllComponentSerials('chassis'),
      getAllComponentSerials('motor'),
      getAllComponentSerials('controller'),
      getAllManufacturingLogs(),
    ]);

    // Reject duplicates only against currently active (non-dispatched) vehicles in any branch
    for (const u of normalizedUnits) {
      const existingVehConflict = Object.values(vehicleSerials).find(
        (v) =>
          v &&
          v.status !== 'dispatched' &&
          (v.serialNo?.toUpperCase() === u.chassisNo ||
            v.chassisNo?.toUpperCase() === u.chassisNo ||
            v.motorNo?.toUpperCase() === u.motorNo ||
            v.controllerNo?.toUpperCase() === u.controllerNo)
      );
      if (existingVehConflict) {
        const conflictBranch = existingVehConflict.branchId || 'another branch';
        throw new Error(
          `One of Chassis (${u.chassisNo}), Motor (${u.motorNo}), or Controller (${u.controllerNo}) is currently in stock on vehicle ${existingVehConflict.serialNo} (${conflictBranch})`
        );
      }

      if (chassisSerials[u.chassisNo]?.status === 'dispatched') {
        throw new Error(
          `Chassis No. ${u.chassisNo} is out of stock — please inward it first via Chassis + IN before manufacturing`
        );
      }
      if (motorSerials[u.motorNo]?.status === 'dispatched') {
        throw new Error(
          `Motor No. ${u.motorNo} is out of stock — please inward it first via Motor + IN before manufacturing`
        );
      }
      if (controllerSerials[u.controllerNo]?.status === 'dispatched') {
        throw new Error(
          `Controller No. ${u.controllerNo} is out of stock — please inward it first via Controller + IN before manufacturing`
        );
      }
    }

    const nowIso = new Date().toISOString();
    const effVehCols = vehicleColumns.length > 0 ? vehicleColumns : DEFAULT_VEHICLE_COLUMNS;
    const effChsCols = chassisColumns.length > 0 ? chassisColumns : DEFAULT_CHASSIS_COLUMNS;
    const effMtrCols = motorColumns.length > 0 ? motorColumns : DEFAULT_MOTOR_COLUMNS;
    const effCtlCols = controllerColumns.length > 0 ? controllerColumns : DEFAULT_CONTROLLER_COLUMNS;

    const nextVehicleLedgers = { ...vehicleLedgers };
    const nextVehicleSerials = { ...vehicleSerials };
    const nextChassisLedgers = { ...chassisLedgers };
    const nextChassisSerials = { ...chassisSerials };
    const nextMotorLedgers = { ...motorLedgers };
    const nextMotorSerials = { ...motorSerials };
    const nextControllerLedgers = { ...controllerLedgers };
    const nextControllerSerials = { ...controllerSerials };
    const nextMfgLogs: Record<string, ManufacturingRecord> = { ...manufacturingLogs };

    const createdMfgRecords: ManufacturingRecord[] = [];
    const createdVehicleSerials: BatterySerialItem[] = [];
    const updatedChassisSerials: BatterySerialItem[] = [];
    const updatedMotorSerials: BatterySerialItem[] = [];
    const updatedControllerSerials: BatterySerialItem[] = [];
    let lastVehicleRec: DayRecord | null = null;
    let lastChassisRec: DayRecord | null = null;
    let lastMotorRec: DayRecord | null = null;
    let lastControllerRec: DayRecord | null = null;

    const deductComponentInPlace = (
      cat: FactoryComponentCategoryId,
      ledgersMap: Record<string, DayRecord>,
      serialsMap: Record<string, BatterySerialItem>,
      cols: BatteryColumn[],
      targetCol: { id: string; name: string },
      compSerialNo: string,
      vehCol: { id: string; name: string },
      matchedColourKey: string,
      unit: (typeof normalizedUnits)[number],
      compLotNo?: string,
      vehLotNo?: string
    ) => {
      const rec = getOrSeedFactoryLedgerForDate(ledgersMap, date, cols, nowIso);
      rec.outStock[targetCol.id] = Number(rec.outStock[targetCol.id] || 0) - 1;
      const resolvedLot = compLotNo || serialsMap[compSerialNo]?.containerLotNo || vehLotNo;
      const lotText = resolvedLot ? ` · Lot: ${resolvedLot}` : '';
      const outRemark = `Fitted into manufactured ${vehCol.name} (${matchedColourKey}) · Veh/Chs: ${unit.chassisNo} [${compSerialNo}]${lotText}`;
      rec.outCause[targetCol.id] = rec.outCause[targetCol.id]
        ? `${rec.outCause[targetCol.id]}\n${outRemark}`
        : outRemark;
      const compTx: StockTransactionEntry = {
        id: `tx_mfg_${cat}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        timestamp: nowIso,
        date,
        branchId: FACTORY_BRANCH_ID,
        category: cat,
        action: 'out',
        modelId: targetCol.id,
        modelName: targetCol.name,
        quantity: -1,
        cause: outRemark,
        partner: `${vehCol.name} (${matchedColourKey}) · ${unit.chassisNo}`,
        serialNos: [compSerialNo],
        chassisNo: unit.chassisNo,
        motorNo: unit.motorNo,
        controllerNo: unit.controllerNo,
        colour: matchedColourKey,
        ...(resolvedLot ? { containerLotNo: resolvedLot } : {}),
        performedBy: cleanActor,
      };
      rec.transactions = [...(rec.transactions || []), compTx].slice(-500);
      rec.lastModified = nowIso;
      rec.lastModifiedBy = cleanActor;
      rec.isAutoGenerated = false;
      ledgersMap[getBatteryRecordKey(FACTORY_BRANCH_ID, date)] = rec;

      const prevSerial = serialsMap[compSerialNo];
      const fitEvent: BatteryMovementEvent = {
        id: `evt_mfg_fit_${cat}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        timestamp: nowIso,
        date,
        type: 'out',
        cause: outRemark,
        partner: `${vehCol.name} (${matchedColourKey}) · ${unit.chassisNo}`,
        vehicleOrLocation: `Vehicle: ${unit.chassisNo}`,
        branchId: FACTORY_BRANCH_ID,
        notes: cleanNotes || undefined,
        performedBy: cleanActor,
      };

      const nextSerial: BatterySerialItem = prevSerial
        ? {
            ...prevSerial,
            branchId: FACTORY_BRANCH_ID,
            status: 'dispatched',
            outwardDate: date,
            outwardPartner: `${vehCol.name} (${matchedColourKey}) · ${unit.chassisNo}`,
            outwardCause: outRemark,
            outwardBy: cleanActor,
            lastUpdatedBy: cleanActor,
            chassisNo: unit.chassisNo,
            motorNo: unit.motorNo,
            controllerNo: unit.controllerNo,
            ...(resolvedLot ? { containerLotNo: prevSerial.containerLotNo || resolvedLot } : {}),
            history: [...(prevSerial.history || []), fitEvent],
          }
        : {
            serialNo: compSerialNo,
            batchNo: matchedColourKey,
            modelId: targetCol.id,
            modelName: targetCol.name,
            branchId: FACTORY_BRANCH_ID,
            status: 'dispatched',
            inwardDate: date,
            inwardPartner: 'Factory Assembly Stock',
            inwardCause: `Registered & fitted into manufactured ${vehCol.name}`,
            inwardBy: cleanActor,
            outwardDate: date,
            outwardPartner: `${vehCol.name} (${matchedColourKey}) · ${unit.chassisNo}`,
            outwardCause: outRemark,
            outwardBy: cleanActor,
            lastUpdatedBy: cleanActor,
            chassisNo: unit.chassisNo,
            motorNo: unit.motorNo,
            controllerNo: unit.controllerNo,
            ...(resolvedLot ? { containerLotNo: resolvedLot } : {}),
            history: [
              {
                id: `evt_mfg_in_${cat}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                timestamp: nowIso,
                date,
                type: 'in',
                cause: `Registered at factory for ${vehCol.name} assembly`,
                partner: 'Factory Component Stock',
                branchId: FACTORY_BRANCH_ID,
                performedBy: cleanActor,
              },
              fitEvent,
            ],
          };

      serialsMap[compSerialNo] = nextSerial;
      return { rec, nextSerial };
    };

    for (const unit of normalizedUnits) {
      const vehCol = resolveMatchingColumnForFactory(effVehCols, unit.modelId, unit.modelName);
      const chsCol = resolveMatchingColumnForFactory(effChsCols, vehCol.id, vehCol.name);
      const mtrCol = resolveMatchingColumnForFactory(effMtrCols, vehCol.id, vehCol.name);
      const ctlCol = resolveMatchingColumnForFactory(effCtlCols, vehCol.id, vehCol.name);

      const normalizeLot = (val?: string | null) => {
        const clean = String(val || '')
          .trim()
          .toUpperCase()
          .replace(/\s+/g, ' ');
        return clean || undefined;
      };
      const chsLot =
        normalizeLot(chassisSerials[unit.chassisNo]?.containerLotNo) ||
        unit.chassisLotNo ||
        unit.containerLotNo;
      const mtrLot =
        normalizeLot(motorSerials[unit.motorNo]?.containerLotNo) ||
        unit.motorLotNo ||
        unit.containerLotNo;
      const ctlLot =
        normalizeLot(controllerSerials[unit.controllerNo]?.containerLotNo) ||
        unit.controllerLotNo ||
        unit.containerLotNo;
      const uniqueLots = Array.from(
        new Set([chsLot, mtrLot, ctlLot].filter((l): l is string => Boolean(l)))
      );
      const derivedContainerLotNo =
        unit.containerLotNo ||
        (uniqueLots.length === 1
          ? uniqueLots[0]
          : uniqueLots.length > 1
          ? uniqueLots.join(' / ')
          : undefined);

      // 1. Inward +1 Vehicle into vehicle_factory ledger
      const vehRec = getOrSeedFactoryLedgerForDate(nextVehicleLedgers, date, effVehCols, nowIso);
      vehRec.inStock[vehCol.id] = Number(vehRec.inStock[vehCol.id] || 0) + 1;
      const vehLotSuffix = derivedContainerLotNo ? ` · Lot:${derivedContainerLotNo}` : '';
      const vehRemark = `Manufactured ${vehCol.name} (${unit.colour}) · Chs:${unit.chassisNo} · Mtr:${unit.motorNo} · Ctl:${unit.controllerNo}${vehLotSuffix}`;
      vehRec.inCause[vehCol.id] = vehRec.inCause[vehCol.id]
        ? `${vehRec.inCause[vehCol.id]}\n${vehRemark}`
        : vehRemark;

      // Update vehicle colourLedger (+1 IN)
      const nextColourLedger = vehRec.colourLedger ? { ...vehRec.colourLedger } : {};
      const modelColourMap = { ...(nextColourLedger[vehCol.id] || {}) };
      const matchedColourKey =
        Object.keys(modelColourMap).find(
          (k) => normalizeVehicleColourName(k) === normalizeVehicleColourName(unit.colour)
        ) || unit.colour;
      const prevColourEntry = modelColourMap[matchedColourKey] || { opening: 0, in: 0, out: 0 };
      modelColourMap[matchedColourKey] = {
        opening: Number(prevColourEntry.opening || 0),
        in: Number(prevColourEntry.in || 0) + 1,
        out: Number(prevColourEntry.out || 0),
      };
      nextColourLedger[vehCol.id] = modelColourMap;
      vehRec.colourLedger = nextColourLedger;

      const vehTx: StockTransactionEntry = {
        id: `tx_mfg_veh_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        timestamp: nowIso,
        date,
        branchId: FACTORY_BRANCH_ID,
        category: 'vehicle',
        action: 'in',
        modelId: vehCol.id,
        modelName: vehCol.name,
        quantity: 1,
        cause: vehRemark,
        partner: 'Vehicle Manufacturing Line',
        serialNos: [unit.chassisNo],
        chassisNo: unit.chassisNo,
        motorNo: unit.motorNo,
        controllerNo: unit.controllerNo,
        colour: matchedColourKey,
        ...(derivedContainerLotNo ? { containerLotNo: derivedContainerLotNo } : {}),
        ...(chsLot ? { chassisLotNo: chsLot } : {}),
        ...(mtrLot ? { motorLotNo: mtrLot } : {}),
        ...(ctlLot ? { controllerLotNo: ctlLot } : {}),
        performedBy: cleanActor,
      };
      vehRec.transactions = [...(vehRec.transactions || []), vehTx].slice(-500);
      vehRec.lastModified = nowIso;
      vehRec.lastModifiedBy = cleanActor;
      vehRec.isAutoGenerated = false;
      nextVehicleLedgers[getBatteryRecordKey(FACTORY_BRANCH_ID, date)] = vehRec;
      lastVehicleRec = vehRec;

      // 2. Unified Vehicle Serial Identity
      const prevDispatchedVehicle = nextVehicleSerials[unit.chassisNo];
      const priorVehHistory = Array.isArray(prevDispatchedVehicle?.history)
        ? prevDispatchedVehicle.history
        : [];
      const vehicleSerial: BatterySerialItem = {
        serialNo: unit.chassisNo,
        chassisNo: unit.chassisNo,
        motorNo: unit.motorNo,
        controllerNo: unit.controllerNo,
        batchNo: matchedColourKey,
        ...(derivedContainerLotNo ? { containerLotNo: derivedContainerLotNo } : {}),
        ...(chsLot ? { chassisLotNo: chsLot } : {}),
        ...(mtrLot ? { motorLotNo: mtrLot } : {}),
        ...(ctlLot ? { controllerLotNo: ctlLot } : {}),
        modelId: vehCol.id,
        modelName: vehCol.name,
        branchId: FACTORY_BRANCH_ID,
        status: 'in_stock',
        inwardDate: date,
        inwardCause: vehRemark + (cleanNotes ? ` | ${cleanNotes}` : ''),
        inwardPartner: 'Vehicle Manufacturing Factory',
        inwardBy: cleanActor,
        lastUpdatedBy: cleanActor,
        history: [
          ...priorVehHistory,
          {
            id: `evt_mfg_veh_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            timestamp: nowIso,
            date,
            type: 'in',
            cause: vehRemark,
            partner: 'Vehicle Manufacturing Assembly',
            vehicleOrLocation: 'Vehicle Manufacturing Factory',
            branchId: FACTORY_BRANCH_ID,
            notes: cleanNotes || undefined,
            performedBy: cleanActor,
          },
        ],
      };
      nextVehicleSerials[unit.chassisNo] = vehicleSerial;
      createdVehicleSerials.push(vehicleSerial);

      // 3. Deduct -1 each from Chassis, Motor, Controller
      const chsRes = deductComponentInPlace(
        'chassis',
        nextChassisLedgers,
        nextChassisSerials,
        effChsCols,
        chsCol,
        unit.chassisNo,
        vehCol,
        matchedColourKey,
        unit,
        chsLot,
        derivedContainerLotNo
      );
      lastChassisRec = chsRes.rec;
      updatedChassisSerials.push(chsRes.nextSerial);

      const mtrRes = deductComponentInPlace(
        'motor',
        nextMotorLedgers,
        nextMotorSerials,
        effMtrCols,
        mtrCol,
        unit.motorNo,
        vehCol,
        matchedColourKey,
        unit,
        mtrLot,
        derivedContainerLotNo
      );
      lastMotorRec = mtrRes.rec;
      updatedMotorSerials.push(mtrRes.nextSerial);

      const ctlRes = deductComponentInPlace(
        'controller',
        nextControllerLedgers,
        nextControllerSerials,
        effCtlCols,
        ctlCol,
        unit.controllerNo,
        vehCol,
        matchedColourKey,
        unit,
        ctlLot,
        derivedContainerLotNo
      );
      lastControllerRec = ctlRes.rec;
      updatedControllerSerials.push(ctlRes.nextSerial);

      const manufacturingRecord: ManufacturingRecord = {
        id: `mfg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        date,
        timestamp: nowIso,
        branchId: FACTORY_BRANCH_ID,
        modelId: vehCol.id,
        modelName: vehCol.name,
        colour: matchedColourKey,
        vehicleSerialNo: unit.chassisNo,
        chassisNo: unit.chassisNo,
        motorNo: unit.motorNo,
        controllerNo: unit.controllerNo,
        ...(derivedContainerLotNo ? { containerLotNo: derivedContainerLotNo } : {}),
        ...(chsLot ? { chassisLotNo: chsLot } : {}),
        ...(mtrLot ? { motorLotNo: mtrLot } : {}),
        ...(ctlLot ? { controllerLotNo: ctlLot } : {}),
        performedBy: cleanActor,
        notes: cleanNotes || undefined,
      };
      nextMfgLogs[manufacturingRecord.id] = manufacturingRecord;
      createdMfgRecords.push(manufacturingRecord);
    }

    const vehicleCascadedRecords = cascadeFactoryLedgerForward(nextVehicleLedgers, date, effVehCols, true);
    if (toIsoDateServer(date) < toIsoDateServer(todayIST)) {
      const todayKey = getBatteryRecordKey(FACTORY_BRANCH_ID, todayIST);
      if (!nextVehicleLedgers[todayKey]) {
        const seededToday = getOrSeedFactoryLedgerForDate(nextVehicleLedgers, todayIST, effVehCols, nowIso);
        nextVehicleLedgers[todayKey] = seededToday;
        vehicleCascadedRecords.push(seededToday);
      }
    }
    const chassisCascadedRecords = cascadeFactoryLedgerForward(nextChassisLedgers, date, effChsCols, false);
    const motorCascadedRecords = cascadeFactoryLedgerForward(nextMotorLedgers, date, effMtrCols, false);
    const controllerCascadedRecords = cascadeFactoryLedgerForward(nextControllerLedgers, date, effCtlCols, false);

    const firstMfg = createdMfgRecords[0];
    const batchTag =
      createdMfgRecords.length > 1
        ? `mfg_batch:${firstMfg.id}:${createdMfgRecords.length}`
        : `mfg:${firstMfg.id}:${firstMfg.chassisNo}`;

    const batchRes = await writeMetadataBatch(
      [
        { key: 'vehicle_ledgers', value: nextVehicleLedgers },
        { key: 'vehicle_serials', value: nextVehicleSerials },
        { key: 'chassis_ledgers', value: nextChassisLedgers },
        { key: 'chassis_serials', value: nextChassisSerials },
        { key: 'motor_ledgers', value: nextMotorLedgers },
        { key: 'motor_serials', value: nextMotorSerials },
        { key: 'controller_ledgers', value: nextControllerLedgers },
        { key: 'controller_serials', value: nextControllerSerials },
        { key: 'manufacturing_logs', value: nextMfgLogs },
      ],
      batchTag
    );

    const persistedToRemote = isStrictRemoteRequired()
      ? batchRes.persistedToRemote
      : batchRes.persistedToRemote;

    if (!isStrictRemoteRequired() || persistedToRemote) {
      mirrorToLocalFile((local) => {
        local.vehicleLedgers = nextVehicleLedgers;
        local.vehicleSerials = nextVehicleSerials;
        local.chassisLedgers = nextChassisLedgers;
        local.chassisSerials = nextChassisSerials;
        local.motorLedgers = nextMotorLedgers;
        local.motorSerials = nextMotorSerials;
        local.controllerLedgers = nextControllerLedgers;
        local.controllerSerials = nextControllerSerials;
        local.manufacturingLogs = nextMfgLogs;
        createdMfgRecords.forEach((rec) => {
          local.logs.unshift({
            action: 'MANUFACTURE_VEHICLE',
            date,
            performedBy: cleanActor,
            details: `${rec.modelName} (${rec.colour}) Chs:${rec.chassisNo} Mtr:${rec.motorNo} Ctl:${rec.controllerNo}${rec.containerLotNo ? ` Lot:${rec.containerLotNo}` : ''}`,
            timestamp: nowIso,
          });
        });
        if (local.logs.length > 200) local.logs = local.logs.slice(0, 200);
      });

      for (const rec of createdMfgRecords) {
        await logAudit('MANUFACTURE_VEHICLE', {
          id: rec.id,
          date,
          modelId: rec.modelId,
          modelName: rec.modelName,
          colour: rec.colour,
          chassisNo: rec.chassisNo,
          motorNo: rec.motorNo,
          controllerNo: rec.controllerNo,
          containerLotNo: rec.containerLotNo,
          performedBy: cleanActor,
        });
      }
    }

    return {
      manufacturingRecord: firstMfg,
      manufacturingRecords: createdMfgRecords,
      vehicleRecord: lastVehicleRec!,
      vehicleCascadedRecords,
      vehicleSerial: createdVehicleSerials[0],
      vehicleSerials: createdVehicleSerials,
      chassisRecord: lastChassisRec!,
      chassisCascadedRecords,
      chassisSerial: updatedChassisSerials[0],
      chassisSerials: updatedChassisSerials,
      motorRecord: lastMotorRec!,
      motorCascadedRecords,
      motorSerial: updatedMotorSerials[0],
      motorSerials: updatedMotorSerials,
      controllerRecord: lastControllerRec!,
      controllerCascadedRecords,
      controllerSerial: updatedControllerSerials[0],
      controllerSerials: updatedControllerSerials,
      persistedToRemote,
      remoteError: batchRes.remoteError,
    };
  });

  if (!isStrictRemoteRequired() || mfgResult.persistedToRemote) {
    const recRes = await reconcileZeroStockAndExcessSerialsServer({
      categories: ['vehicle', 'chassis', 'motor', 'controller'],
      branchId: FACTORY_BRANCH_ID,
    }).catch(() => ({
      removedCount: 0,
      removed: [] as Array<{ category: StockCategoryId; serialNo: string }>,
    }));
    if (recRes.removed.length > 0) {
      const byCat: Partial<Record<StockCategoryId, string[]>> = {};
      recRes.removed.forEach((r) => {
        if (!byCat[r.category]) byCat[r.category] = [];
        byCat[r.category]!.push(r.serialNo);
      });
      mfgResult.reconciledDeletedSerialsByCategory = byCat;
    }
  }
  return mfgResult;
}

const MFG_45_FACTORY_STOCK_FLAG_KEY = 'mfg_45_factory_stock_v1';

export async function syncManufacturedVehiclesToFactoryStockServer(options?: {
  includeDispatched?: boolean;
  actorLoginId?: string;
  date?: string;
}): Promise<{
  transferredCount: number;
  totalManufacturedUnique: number;
  inFactoryCountAfter: number;
  factoryClosingTotal: number;
  transferredSerials: string[];
  updatedVehicleRecords: DayRecord[];
  updatedVehicleSerials: BatterySerialItem[];
  persistedToRemote: boolean;
  remoteError?: string;
}> {
  const includeDispatched = options?.includeDispatched !== false;
  const cleanActor = options?.actorLoginId
    ? String(options.actorLoginId).trim().toLowerCase()
    : 'system';
  const todayIST = getIndianTodayDateServer();
  const requestedDate =
    options?.date &&
    /^\d{2}-\d{2}-\d{4}$/.test(options.date.trim()) &&
    toIsoDateServer(options.date.trim()) <= toIsoDateServer(todayIST)
      ? options.date.trim()
      : todayIST;

  const syncResult = await withDbKeyLock('factory:manufacturing', async () => {
    await assertRemoteDbReadyIfConfigured();

    const strictRemote = isStrictRemoteRequired();
    const [
      vehicleColumns,
      vehicleLedgers,
      vehicleSerials,
      manufacturingLogs,
      branchTransfers,
    ] = await Promise.all([
      strictRemote ? getVehicleColumns() : getVehicleColumns().catch(() => DEFAULT_VEHICLE_COLUMNS),
      getAllVehicleLedgers(),
      getAllVehicleSerials(),
      getAllManufacturingLogs(),
      readRawBranchTransfers(),
    ]);

    const effVehCols = vehicleColumns.length > 0 ? vehicleColumns : DEFAULT_VEHICLE_COLUMNS;

    const sortedMfgLogs = Object.values(manufacturingLogs || {})
      .filter((m): m is ManufacturingRecord => Boolean(m && (m.vehicleSerialNo || m.chassisNo)))
      .sort((a, b) => {
        const dCmp = toIsoDateServer(b.date).localeCompare(toIsoDateServer(a.date));
        if (dCmp !== 0) return dCmp;
        return parseTs(b.timestamp) - parseTs(a.timestamp);
      });

    const latestMfgBySerial = new Map<string, ManufacturingRecord>();
    sortedMfgLogs.forEach((mfg) => {
      const sn = (mfg.vehicleSerialNo || mfg.chassisNo || '').trim().toUpperCase();
      if (sn && !latestMfgBySerial.has(sn)) {
        latestMfgBySerial.set(sn, mfg);
      }
    });

    const serialLookup = new Map<string, { key: string; item: BatterySerialItem }>();
    Object.entries(vehicleSerials || {}).forEach(([k, item]) => {
      if (!item) return;
      const sn = (item.serialNo || k || '').trim().toUpperCase();
      const chs = (item.chassisNo || '').trim().toUpperCase();
      if (sn && !serialLookup.has(sn)) serialLookup.set(sn, { key: k, item });
      if (chs && !serialLookup.has(chs)) serialLookup.set(chs, { key: k, item });
    });

    const unitsToTransfer: Array<{
      cleanSerial: string;
      mfg: ManufacturingRecord;
      existingKey?: string;
      existingVeh?: BatterySerialItem;
    }> = [];

    latestMfgBySerial.forEach((mfg, cleanSerial) => {
      const found = serialLookup.get(cleanSerial);
      const existingVeh = found?.item;
      const curBranch = (existingVeh?.branchId || DEFAULT_BRANCH_ID).trim();
      const alreadyInFactory = Boolean(
        existingVeh && existingVeh.status === 'in_stock' && curBranch === FACTORY_BRANCH_ID
      );
      if (alreadyInFactory) return;
      if (!includeDispatched && existingVeh) {
        return;
      }
      unitsToTransfer.push({
        cleanSerial,
        mfg,
        existingKey: found?.key,
        existingVeh,
      });
    });

    const closingByBranch = computeLatestClosingStockByBranchServer(
      vehicleLedgers,
      effVehCols,
      false
    );

    const computeFactorySummary = (
      ledgers: Record<string, DayRecord>,
      serialsMap: Record<string, BatterySerialItem>
    ) => {
      const factoryClosingMap = computeLatestClosingStockByBranchServer(
        ledgers,
        effVehCols,
        false
      ).get(FACTORY_BRANCH_ID) || {};
      const factoryClosingTotal = Object.values(factoryClosingMap).reduce(
        (sum, val) => sum + Math.max(0, Number(val || 0)),
        0
      );
      let inFactoryCountAfter = 0;
      latestMfgBySerial.forEach((_, sn) => {
        const cur =
          serialsMap[sn] ||
          Object.values(serialsMap).find(
            (v) =>
              v &&
              (v.serialNo?.trim().toUpperCase() === sn ||
                v.chassisNo?.trim().toUpperCase() === sn)
          );
        if (cur && cur.status === 'in_stock' && (cur.branchId || DEFAULT_BRANCH_ID).trim() === FACTORY_BRANCH_ID) {
          inFactoryCountAfter += 1;
        }
      });
      return { factoryClosingTotal, inFactoryCountAfter };
    };

    if (unitsToTransfer.length === 0) {
      const summary = computeFactorySummary(vehicleLedgers, vehicleSerials);
      return {
        transferredCount: 0,
        totalManufacturedUnique: latestMfgBySerial.size,
        inFactoryCountAfter: summary.inFactoryCountAfter,
        factoryClosingTotal: summary.factoryClosingTotal,
        transferredSerials: [] as string[],
        updatedVehicleRecords: [] as DayRecord[],
        updatedVehicleSerials: [] as BatterySerialItem[],
        persistedToRemote: isRemoteDbConfigured(),
      };
    }

    const nowIso = new Date().toISOString();
    const nextVehicleLedgers: Record<string, DayRecord> = { ...vehicleLedgers };
    const nextVehicleSerials: Record<string, BatterySerialItem> = { ...vehicleSerials };
    const touchedRecordMap = new Map<string, DayRecord>();
    const updatedSerialsList: BatterySerialItem[] = [];
    const transferredSerialsSet = new Set<string>();

    // Determine factory target ledger date (todayIST or latest factory date if later)
    const factoryDates = Object.entries(nextVehicleLedgers)
      .filter(([k, r]) => (r?.branchId || parseBatteryRecordKey(k).branchId) === FACTORY_BRANCH_ID && r?.date)
      .map(([, r]) => r.date)
      .sort((a, b) => toIsoDateServer(a).localeCompare(toIsoDateServer(b)));
    const latestFactoryDate = factoryDates[factoryDates.length - 1];
    const targetDate =
      latestFactoryDate && toIsoDateServer(latestFactoryDate) > toIsoDateServer(requestedDate)
        ? latestFactoryDate
        : requestedDate;

    const factoryVehRec = getOrSeedFactoryLedgerForDate(
      nextVehicleLedgers,
      targetDate,
      effVehCols,
      nowIso
    );

    const groupedFactoryIn = new Map<
      string,
      { modelId: string; modelName: string; colour: string; chassisList: string[] }
    >();
    const otherBranchesTouched = new Map<string, string>();

    for (const unit of unitsToTransfer) {
      const { cleanSerial, mfg, existingKey, existingVeh } = unit;
      const vehCol = resolveMatchingColumnForFactory(
        effVehCols,
        existingVeh?.modelId || mfg.modelId,
        existingVeh?.modelName || mfg.modelName
      );
      const rawColour = (existingVeh?.batchNo || mfg.colour || 'Black').trim() || 'Black';

      // If vehicle is currently marked in_stock at a non-factory branch with positive closing stock, deduct it cleanly
      const oldBranchId = (existingVeh?.branchId || '').trim();
      if (
        existingVeh &&
        existingVeh.status === 'in_stock' &&
        oldBranchId &&
        oldBranchId !== FACTORY_BRANCH_ID
      ) {
        const oldColId = resolveMatchingColumnForFactory(
          effVehCols,
          existingVeh.modelId || mfg.modelId,
          existingVeh.modelName || mfg.modelName
        ).id;
        const oldBranchClosing = Number(closingByBranch.get(oldBranchId)?.[oldColId] || 0);
        if (oldBranchClosing > 0) {
          const oldDates = Object.entries(nextVehicleLedgers)
            .filter(
              ([k, r]) =>
                (r?.branchId || parseBatteryRecordKey(k).branchId || DEFAULT_BRANCH_ID) ===
                  oldBranchId && r?.date
            )
            .map(([, r]) => r.date)
            .sort((a, b) => toIsoDateServer(a).localeCompare(toIsoDateServer(b)));
          const oldRecDate = oldDates[oldDates.length - 1] || targetDate;
          const oldRecKey = getBatteryRecordKey(oldBranchId, oldRecDate);
          const curOldRec = nextVehicleLedgers[oldRecKey];
          if (curOldRec) {
            const clonedOld: DayRecord = {
              ...curOldRec,
              branchId: oldBranchId,
              stock: { ...(curOldRec.stock || {}) },
              inStock: { ...(curOldRec.inStock || {}) },
              inCause: { ...(curOldRec.inCause || {}) },
              outStock: { ...(curOldRec.outStock || {}) },
              outCause: { ...(curOldRec.outCause || {}) },
              transactions: Array.isArray(curOldRec.transactions)
                ? [...curOldRec.transactions]
                : [],
              colourLedger: curOldRec.colourLedger
                ? JSON.parse(JSON.stringify(curOldRec.colourLedger))
                : undefined,
            };
            clonedOld.outStock[oldColId] = Number(clonedOld.outStock[oldColId] || 0) - 1;
            const outNote = `Transferred ${vehCol.name} (${rawColour}) Chs:${cleanSerial} → 5 - Vehicle Manufacturing Factory`;
            clonedOld.outCause[oldColId] = clonedOld.outCause[oldColId]
              ? `${clonedOld.outCause[oldColId]}\n${outNote}`
              : outNote;
            if (clonedOld.colourLedger?.[oldColId]) {
              const oldClrKey =
                Object.keys(clonedOld.colourLedger[oldColId]).find(
                  (k) => normalizeVehicleColourName(k) === normalizeVehicleColourName(rawColour)
                ) || rawColour;
              const prevCell = clonedOld.colourLedger[oldColId][oldClrKey] || {
                opening: 0,
                in: 0,
                out: 0,
              };
              clonedOld.colourLedger[oldColId][oldClrKey] = {
                opening: Number(prevCell.opening || 0),
                in: Number(prevCell.in || 0),
                out: Number(prevCell.out || 0) - 1,
              };
            }
            clonedOld.lastModified = nowIso;
            clonedOld.lastModifiedBy = cleanActor;
            clonedOld.isAutoGenerated = false;
            nextVehicleLedgers[oldRecKey] = clonedOld;
            touchedRecordMap.set(oldRecKey, clonedOld);
            otherBranchesTouched.set(oldBranchId, oldRecDate);
            const curAvail = Number(closingByBranch.get(oldBranchId)?.[oldColId] || 0);
            if (closingByBranch.get(oldBranchId)) {
              closingByBranch.get(oldBranchId)![oldColId] = Math.max(0, curAvail - 1);
            }
          }
        }
      }

      // Inward +1 into Vehicle Manufacturing Factory ledger & colourLedger
      factoryVehRec.inStock[vehCol.id] = Number(factoryVehRec.inStock[vehCol.id] || 0) + 1;
      const nextColourLedger = factoryVehRec.colourLedger ? { ...factoryVehRec.colourLedger } : {};
      const modelColourMap = { ...(nextColourLedger[vehCol.id] || {}) };
      const matchedColourKey =
        Object.keys(modelColourMap).find(
          (k) => normalizeVehicleColourName(k) === normalizeVehicleColourName(rawColour)
        ) || rawColour;
      const prevColourEntry = modelColourMap[matchedColourKey] || { opening: 0, in: 0, out: 0 };
      modelColourMap[matchedColourKey] = {
        opening: Number(prevColourEntry.opening || 0),
        in: Number(prevColourEntry.in || 0) + 1,
        out: Number(prevColourEntry.out || 0),
      };
      nextColourLedger[vehCol.id] = modelColourMap;
      factoryVehRec.colourLedger = nextColourLedger;

      const grpKey = `${vehCol.id}::${normalizeVehicleColourName(matchedColourKey)}`;
      const existingGrp = groupedFactoryIn.get(grpKey);
      if (existingGrp) {
        existingGrp.chassisList.push(cleanSerial);
      } else {
        groupedFactoryIn.set(grpKey, {
          modelId: vehCol.id,
          modelName: vehCol.name,
          colour: matchedColourKey,
          chassisList: [cleanSerial],
        });
      }

      // Remove stale key if stored under non-canonical casing
      if (existingKey && existingKey !== cleanSerial) {
        delete nextVehicleSerials[existingKey];
      }

      const prevHistory = Array.isArray(existingVeh?.history) ? [...existingVeh.history] : [];
      const motorNo = (existingVeh?.motorNo || mfg.motorNo || '').trim().toUpperCase();
      const controllerNo = (existingVeh?.controllerNo || mfg.controllerNo || '')
        .trim()
        .toUpperCase();
      const containerLotNo = existingVeh?.containerLotNo || mfg.containerLotNo;
      const chassisLotNo = existingVeh?.chassisLotNo || mfg.chassisLotNo;
      const motorLotNo = existingVeh?.motorLotNo || mfg.motorLotNo;
      const controllerLotNo = existingVeh?.controllerLotNo || mfg.controllerLotNo;
      const inwardCauseText =
        existingVeh?.inwardCause ||
        `Manufactured ${vehCol.name} (${matchedColourKey}) · Chs:${cleanSerial}${
          motorNo ? ` · Mtr:${motorNo}` : ''
        }${controllerNo ? ` · Ctl:${controllerNo}` : ''}${
          containerLotNo ? ` · Lot:${containerLotNo}` : ''
        }`;

      const restoredSerial: BatterySerialItem = {
        serialNo: cleanSerial,
        chassisNo: cleanSerial,
        ...(motorNo ? { motorNo } : {}),
        ...(controllerNo ? { controllerNo } : {}),
        ...(containerLotNo ? { containerLotNo } : {}),
        ...(chassisLotNo ? { chassisLotNo } : {}),
        ...(motorLotNo ? { motorLotNo } : {}),
        ...(controllerLotNo ? { controllerLotNo } : {}),
        batchNo: matchedColourKey,
        modelId: vehCol.id,
        modelName: vehCol.name,
        branchId: FACTORY_BRANCH_ID,
        status: 'in_stock',
        inwardDate: existingVeh?.inwardDate || mfg.date || targetDate,
        inwardCause: inwardCauseText,
        inwardPartner: existingVeh?.inwardPartner || 'Vehicle Manufacturing Factory',
        inwardBy: existingVeh?.inwardBy || mfg.performedBy || cleanActor,
        lastUpdatedBy: cleanActor,
        history: [
          ...prevHistory,
          {
            id: `evt_mfg_sync_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            timestamp: nowIso,
            date: targetDate,
            type: 'in',
            cause: `Transferred manufactured ${vehCol.name} (${matchedColourKey}) into Vehicle Manufacturing Factory stock`,
            partner: 'Manufacturing Factory Stock Sync',
            vehicleOrLocation: 'Vehicle Manufacturing Factory',
            branchId: FACTORY_BRANCH_ID,
            performedBy: cleanActor,
          },
        ],
      };

      nextVehicleSerials[cleanSerial] = restoredSerial;
      updatedSerialsList.push(restoredSerial);
      transferredSerialsSet.add(cleanSerial);
    }

    const factoryNewTxs: StockTransactionEntry[] = [];
    const totalInSummaryLines: string[] = [];
    groupedFactoryIn.forEach((grp) => {
      const preview = grp.chassisList.slice(0, 5).join(', ');
      const suffix =
        grp.chassisList.length > 5 ? ` (+${grp.chassisList.length - 5} more)` : '';
      const remark = `Manufactured ${grp.modelName} (${grp.colour}) ×${grp.chassisList.length} transferred into Factory Stock · Chs: ${preview}${suffix}`;
      factoryVehRec.inCause[grp.modelId] = factoryVehRec.inCause[grp.modelId]
        ? `${factoryVehRec.inCause[grp.modelId]}\n${remark}`
        : remark;
      totalInSummaryLines.push(remark);
      factoryNewTxs.push({
        id: `tx_mfg_sync_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        timestamp: nowIso,
        date: targetDate,
        branchId: FACTORY_BRANCH_ID,
        category: 'vehicle',
        action: 'in',
        modelId: grp.modelId,
        modelName: grp.modelName,
        quantity: grp.chassisList.length,
        cause: remark,
        partner: 'Vehicle Manufacturing Factory Stock',
        serialNos: grp.chassisList,
        colour: grp.colour,
        performedBy: cleanActor,
      });
    });

    if (totalInSummaryLines.length > 0) {
      const totalLine = totalInSummaryLines.join(' | ');
      factoryVehRec.totalInCause = factoryVehRec.totalInCause
        ? `${factoryVehRec.totalInCause}\n${totalLine}`
        : totalLine;
    }
    factoryVehRec.transactions = [...(factoryVehRec.transactions || []), ...factoryNewTxs].slice(
      -500
    );
    factoryVehRec.lastModified = nowIso;
    factoryVehRec.lastModifiedBy = cleanActor;
    factoryVehRec.isAutoGenerated = false;

    const factoryTargetKey = getBatteryRecordKey(FACTORY_BRANCH_ID, targetDate);
    nextVehicleLedgers[factoryTargetKey] = factoryVehRec;
    touchedRecordMap.set(factoryTargetKey, factoryVehRec);

    const factoryCascaded = cascadeFactoryLedgerForward(
      nextVehicleLedgers,
      targetDate,
      effVehCols,
      true
    );
    factoryCascaded.forEach((r) => {
      touchedRecordMap.set(getBatteryRecordKey(FACTORY_BRANCH_ID, r.date), r);
    });

    otherBranchesTouched.forEach((fromDate, bId) => {
      const cascaded = cascadeBranchLedgerForwardServer(
        nextVehicleLedgers,
        bId,
        fromDate,
        effVehCols,
        true,
        nowIso
      );
      cascaded.forEach((r) => {
        touchedRecordMap.set(getBatteryRecordKey(bId, r.date), r);
      });
    });

    // Clean any unreceived pending vehicle transfer entries referencing transferred serials
    let transfersModified = false;
    const nextTransfers: BranchTransfer[] = (branchTransfers || []).map((trf) => {
      if (!trf || !Array.isArray(trf.items) || trf.category !== 'vehicle' || trf.status !== 'pending') {
        return trf;
      }
      let trfTouched = false;
      const updatedItems = trf.items
        .map((it) => {
          if (!it || it.received || it.discarded) return it;
          const origSerials = Array.isArray(it.serialNos) ? it.serialNos : [];
          const origDetails = Array.isArray(it.serialDetails) ? it.serialDetails : [];
          const filteredSerials = origSerials.filter(
            (s) => !transferredSerialsSet.has(String(s || '').trim().toUpperCase())
          );
          const filteredDetails = origDetails.filter(
            (d) => !transferredSerialsSet.has(String(d?.serialNo || '').trim().toUpperCase())
          );
          if (
            filteredSerials.length === origSerials.length &&
            filteredDetails.length === origDetails.length
          ) {
            return it;
          }
          trfTouched = true;
          const remainingCount = Math.max(filteredSerials.length, filteredDetails.length);
          if (remainingCount <= 0) {
            return null;
          }
          return {
            ...it,
            quantity: remainingCount,
            serialNos: filteredSerials,
            serialDetails: filteredDetails,
          };
        })
        .filter((it): it is BranchTransferItem => Boolean(it));

      if (!trfTouched) return trf;
      transfersModified = true;
      if (updatedItems.length === 0) {
        return {
          ...trf,
          status: 'discarded' as BranchTransfer['status'],
          items: [],
        };
      }
      return {
        ...trf,
        items: updatedItems,
      };
    });

    const batchEntries: Array<{ key: string; value: any }> = [
      { key: 'vehicle_ledgers', value: nextVehicleLedgers },
      { key: 'vehicle_serials', value: nextVehicleSerials },
    ];
    if (transfersModified) {
      batchEntries.push({ key: 'branch_transfers', value: nextTransfers });
    }

    const batchRes = await writeMetadataBatch(
      batchEntries,
      `sync_mfg_factory_stock:${updatedSerialsList.length}`
    );

    const persistedToRemote = batchRes.persistedToRemote;
    if (!isStrictRemoteRequired() || persistedToRemote) {
      mirrorToLocalFile((local) => {
        local.vehicleLedgers = nextVehicleLedgers;
        local.vehicleSerials = nextVehicleSerials;
        if (transfersModified) {
          local.branchTransfers = nextTransfers;
        }
        local.logs.unshift({
          action: 'SYNC_MANUFACTURED_FACTORY_STOCK',
          date: targetDate,
          performedBy: cleanActor,
          details: `Transferred ${updatedSerialsList.length} manufactured vehicle(s) into Vehicle Manufacturing Factory stock`,
          timestamp: nowIso,
        });
        if (local.logs.length > 200) local.logs = local.logs.slice(0, 200);
      });

      await logAudit('SYNC_MANUFACTURED_FACTORY_STOCK', {
        transferredCount: updatedSerialsList.length,
        serials: Array.from(transferredSerialsSet).slice(0, 100),
        targetDate,
        performedBy: cleanActor,
      }).catch(() => {});
    }

    const summary = computeFactorySummary(nextVehicleLedgers, nextVehicleSerials);
    console.log(
      `[DBMS] Transferred ${updatedSerialsList.length} manufactured vehicle(s) into Vehicle Manufacturing Factory stock (total factory closing: ${summary.factoryClosingTotal}).`
    );

    return {
      transferredCount: updatedSerialsList.length,
      totalManufacturedUnique: latestMfgBySerial.size,
      inFactoryCountAfter: summary.inFactoryCountAfter,
      factoryClosingTotal: summary.factoryClosingTotal,
      transferredSerials: Array.from(transferredSerialsSet),
      updatedVehicleRecords: Array.from(touchedRecordMap.values()),
      updatedVehicleSerials: updatedSerialsList,
      persistedToRemote,
      remoteError: batchRes.remoteError,
    };
  });

  if (syncResult.transferredCount > 0 && (!isStrictRemoteRequired() || syncResult.persistedToRemote)) {
    await reconcileZeroStockAndExcessSerialsServer({
      categories: ['vehicle'],
      branchId: FACTORY_BRANCH_ID,
      silentAudit: true,
    }).catch(() => {});
  }

  return syncResult;
}

async function ensureManufactured45TransferredOnceServer(): Promise<void> {
  if (isRemoteDbConfigured()) {
    const marker = await readMetadataMap<any>(MFG_45_FACTORY_STOCK_FLAG_KEY).catch(() => null);
    if (marker && marker.completed === true) {
      return;
    }
    const res = await syncManufacturedVehiclesToFactoryStockServer({
      includeDispatched: true,
      actorLoginId: 'system',
    });
    if (!isStrictRemoteRequired() || res.persistedToRemote) {
      await writeMetadataValue(
        MFG_45_FACTORY_STOCK_FLAG_KEY,
        {
          completed: true,
          completedAt: new Date().toISOString(),
          transferredCount: res.transferredCount,
          totalManufacturedUnique: res.totalManufacturedUnique,
          inFactoryCountAfter: res.inFactoryCountAfter,
          factoryClosingTotal: res.factoryClosingTotal,
        },
        `flag:${MFG_45_FACTORY_STOCK_FLAG_KEY}`
      ).catch((e) =>
        console.warn('[DBMS] Failed to save mfg_45_factory_stock_v1 marker:', e?.message || e)
      );
    }
    return;
  }

  if (!isStrictRemoteRequired()) {
    const local = readLocalFile();
    if (local.logs?.some((l) => l.action === 'MIGRATE_MFG_45_FACTORY_STOCK_V1')) {
      return;
    }
    const res = await syncManufacturedVehiclesToFactoryStockServer({
      includeDispatched: true,
      actorLoginId: 'system',
    });
    mirrorToLocalFile((draft) => {
      draft.logs.unshift({
        action: 'MIGRATE_MFG_45_FACTORY_STOCK_V1',
        timestamp: new Date().toISOString(),
        details: `Migrated ${res.transferredCount} manufactured vehicle(s) to factory stock`,
      });
      if (draft.logs.length > 200) draft.logs = draft.logs.slice(0, 200);
    });
  }
}

const CLEANUP_NEG_BATTERY_FLAG_KEY = 'cleanup_neg_battery_v1';

async function cleanupNegativeStockBatteryRecordsServer(): Promise<{
  cleanedEntries: Array<{ branchId: string; modelId: string; date: string; removedOut: number }>;
  deletedSerials: string[];
  updatedRecordCount: number;
  persistedToRemote: boolean;
}> {
  const [recordsMap, columns, serialsMap] = await Promise.all([
    getAllRecords(),
    getColumns(),
    getAllSerials(),
  ]);

  const baseColIds = Array.from(
    new Set([
      ...columns.map((c) => c.id),
      LEAD_ACID_BATTERY_COL_ID,
      'repair',
      'service',
    ])
  );

  const byBranch = new Map<string, Array<[string, DayRecord]>>();
  Object.entries(recordsMap || {}).forEach(([k, rec]) => {
    if (!rec || !rec.date) return;
    const bId = (rec.branchId || parseBatteryRecordKey(k).branchId || DEFAULT_BRANCH_ID).trim();
    const list = byBranch.get(bId) || [];
    list.push([k, rec]);
    byBranch.set(bId, list);
  });

  const changedMap = new Map<string, DayRecord>();
  const serialsToDelete = new Set<string>();
  const cleanedEntries: Array<{ branchId: string; modelId: string; date: string; removedOut: number }> = [];
  const nowIso = new Date().toISOString();

  byBranch.forEach((rawBranchList, branchId) => {
    const branchList = rawBranchList
      .map(([k, r]): [string, DayRecord] => [
        k,
        {
          ...r,
          stock: { ...(r.stock || {}) },
          inStock: { ...(r.inStock || {}) },
          inCause: { ...(r.inCause || {}) },
          outStock: { ...(r.outStock || {}) },
          outCause: { ...(r.outCause || {}) },
          transactions: Array.isArray(r.transactions) ? [...r.transactions] : [],
        },
      ])
      .sort(([kA, a], [kB, b]) => {
        const cmp = toIsoDateServer(a.date).localeCompare(toIsoDateServer(b.date));
        if (cmp !== 0) return cmp;
        return kA.localeCompare(kB);
      });

    if (branchList.length === 0) return;

    const latestRec = branchList[branchList.length - 1][1];
    const allCols = Array.from(
      new Set([
        ...baseColIds,
        ...Object.keys(latestRec.stock || {}),
        ...Object.keys(latestRec.inStock || {}),
        ...Object.keys(latestRec.outStock || {}),
      ])
    );

    const negativeCols = allCols.filter((colId) => {
      const closing =
        Number(latestRec.stock?.[colId] || 0) +
        Number(latestRec.inStock?.[colId] || 0) +
        Number(latestRec.outStock?.[colId] || 0);
      return closing < 0;
    });

    if (negativeCols.length === 0) return;

    for (const colId of negativeCols) {
      let branchModified = false;
      const removedDates: string[] = [];
      let totalRemovedOut = 0;

      // Walk chronologically: eliminate outward quantities that drove closing < 0
      let prevClosing = Number(branchList[0][1].stock?.[colId] || 0);
      for (let i = 0; i < branchList.length; i++) {
        const [recKey, rec] = branchList[i];
        const open = i === 0 ? Number(rec.stock?.[colId] || 0) : rec.hasManualOpeningOverride ? Number(rec.stock?.[colId] || 0) : prevClosing;
        if (!rec.hasManualOpeningOverride && i > 0 && Number(rec.stock?.[colId] || 0) !== open) {
          rec.stock[colId] = open;
          changedMap.set(recKey, rec);
        }
        const inQty = Number(rec.inStock?.[colId] || 0);
        const outMag = Math.abs(Number(rec.outStock?.[colId] || 0));
        let closing = open + inQty - outMag;

        if (closing < 0 && outMag > 0) {
          const removeMag = Math.min(outMag, Math.abs(closing));
          const newOutMag = outMag - removeMag;
          rec.outStock[colId] = newOutMag > 0 ? -newOutMag : 0;
          if (newOutMag === 0) {
            if (colId === 'repair') rec.repairOutCause = '';
            else delete rec.outCause[colId];
            const anyOtherOut = Object.entries(rec.outStock || {}).some(
              ([k, v]) => k !== colId && Number(v || 0) !== 0
            );
            if (!anyOtherOut) {
              rec.totalOutCause = '';
            }
          }

          // Remove matching outward transactions for this negative dispatch and gather serials
          let txRem = removeMag;
          const nextTx: StockTransactionEntry[] = [];
          const reversedTx = [...(rec.transactions || [])].reverse();
          for (const tx of reversedTx) {
            const isMatchingOut =
              tx &&
              tx.modelId === colId &&
              (tx.quantity < 0 || tx.action === 'out' || tx.action === 'repair_out');
            if (isMatchingOut && txRem > 0) {
              const txQty = Math.max(1, Math.abs(Number(tx.quantity || 1)));
              if (txQty <= txRem) {
                txRem -= txQty;
                (tx.serialNos || []).forEach((sn) => {
                  const cleanSn = String(sn || '').trim().toUpperCase();
                  if (cleanSn) serialsToDelete.add(cleanSn);
                });
                continue;
              }
            }
            nextTx.push(tx);
          }
          rec.transactions = nextTx.reverse();

          closing = open + inQty - newOutMag;
          branchModified = true;
          totalRemovedOut += removeMag;
          removedDates.push(rec.date);
          cleanedEntries.push({ branchId, modelId: colId, date: rec.date, removedOut: removeMag });
          changedMap.set(recKey, rec);
        } else if (closing < 0 && Number(rec.stock?.[colId] || 0) < 0) {
          rec.stock[colId] = 0;
          closing = inQty - outMag;
          branchModified = true;
          changedMap.set(recKey, rec);
        }

        prevClosing = closing;
      }

      if (branchModified && totalRemovedOut > 0) {
        // Also locate matching serial(s) dispatched on removedDates at this branch if not in tx.serialNos
        const matchedSerialKeys: string[] = [];
        Object.entries(serialsMap || {}).forEach(([k, item]) => {
          if (!item) return;
          const sn = (item.serialNo || k || '').trim().toUpperCase();
          if (serialsToDelete.has(sn)) {
            matchedSerialKeys.push(k);
            return;
          }
          const sBranch = resolveSerialBranchIdServer(item, 'battery');
          if (sBranch !== branchId) return;
          const sCol = resolveSerialModelColumnForCapacity(item, columns, 'battery');
          if (sCol !== colId) return;
          const hasMatchingOutDate =
            (item.outwardDate && removedDates.includes(item.outwardDate)) ||
            (Array.isArray(item.history) &&
              item.history.some(
                (e) =>
                  e &&
                  (e.type === 'out' || e.type === 'repair_out') &&
                  removedDates.includes(e.date)
              ));
          if (hasMatchingOutDate && item.status === 'dispatched') {
            matchedSerialKeys.push(k);
          }
        });

        matchedSerialKeys.slice(0, totalRemovedOut).forEach((k) => {
          const item = serialsMap[k];
          serialsToDelete.add((item?.serialNo || k).trim().toUpperCase());
        });

        // Clean any orphaned +1 inward transaction on an earlier day whose inStock was already 0
        branchList.forEach(([recKey, rec]) => {
          if (Number(rec.inStock?.[colId] || 0) !== 0) return;
          const origLen = (rec.transactions || []).length;
          if (origLen === 0) return;
          const filtered = (rec.transactions || []).filter((tx) => {
            if (!tx || tx.modelId !== colId || tx.quantity <= 0) return true;
            const txSerials = (tx.serialNos || []).map((s) => String(s || '').trim().toUpperCase());
            if (txSerials.some((sn) => serialsToDelete.has(sn))) return false;
            return true;
          });
          if (filtered.length !== origLen) {
            rec.transactions = filtered;
            changedMap.set(recKey, rec);
          }
        });
      }
    }
  });

  if (changedMap.size === 0 && serialsToDelete.size === 0) {
    return {
      cleanedEntries: [],
      deletedSerials: [],
      updatedRecordCount: 0,
      persistedToRemote: true,
    };
  }

  let persistedToRemote = !isRemoteDbConfigured();
  const deletedSerialList = Array.from(serialsToDelete);

  if (isRemoteDbConfigured() && (isPostgresConnected && pgPool || (isSupabaseReady && supabaseClient))) {
    const stockRecordUpserts = Array.from(changedMap.entries()).map(([date, data]) => ({
      date,
      expectedExists: Boolean(recordsMap[date]),
      expectedData: recordsMap[date] ? deepCloneJson(recordsMap[date]) : null,
      data: { ...data, lastModified: nowIso },
    }));
    const batterySerialDeletes = deletedSerialList
      .map((sn) => {
        const matched = Object.entries(serialsMap || {}).find(
          ([k, item]) => (item?.serialNo || k || '').trim().toUpperCase() === sn
        );
        if (!matched) return null;
        return {
          serialNo: matched[0],
          expectedData: deepCloneJson(matched[1]),
        };
      })
      .filter((entry): entry is { serialNo: string; expectedData: any } => Boolean(entry));
    try {
      await callRemoteRpc('rpc_cleanup_negative_stock_battery', {
        stockRecordUpserts,
        batterySerialDeletes,
        auditDetails: {
          cleanedEntries,
          deletedSerials: deletedSerialList,
          updatedRecordCount: changedMap.size,
          timestamp: nowIso,
        },
      });
      persistedToRemote = true;
    } catch (err: any) {
      persistedToRemote = false;
      throw err;
    }
  } else {
    if (isRemoteDbConfigured()) {
      throw new RemoteDbUnavailableError(
        'Remote database client became unavailable during negative battery cleanup.'
      );
    }
    if (changedMap.size > 0) {
      const writeList = Array.from(changedMap.entries()).map(([key, record]) => ({
        key,
        record: { ...record, lastModified: nowIso },
      }));
      const saveRes = await overwriteBatteryRecordsExact(
        writeList,
        `cleanupNegBattery:ledgers:${writeList.length}`
      );
      persistedToRemote = saveRes.persistedToRemote;
    }

    if (deletedSerialList.length > 0) {
      const keysInMap = Object.entries(serialsMap || {})
        .filter(([k, item]) => {
          const sn = (item?.serialNo || k || '').trim().toUpperCase();
          return serialsToDelete.has(sn);
        })
        .map(([k]) => k);
      const allDelKeys = Array.from(new Set([...deletedSerialList, ...keysInMap]));

      mirrorToLocalFile((local) => {
        if (!local.serials) return;
        allDelKeys.forEach((k) => delete local.serials[k]);
      });
    }
  }

  if (!isStrictRemoteRequired() || persistedToRemote) {
    await logAudit('CLEANUP_NEGATIVE_STOCK_BATTERY_V1', {
      cleanedEntries,
      deletedSerials: deletedSerialList,
      updatedRecordCount: changedMap.size,
      timestamp: nowIso,
    }).catch(() => {});
  }

  console.log(
    `[DBMS] Negative battery stock cleanup complete — updatedLedgers=${changedMap.size}, deletedSerials=${deletedSerialList.join(', ') || 'none'}`
  );

  return {
    cleanedEntries,
    deletedSerials: deletedSerialList,
    updatedRecordCount: changedMap.size,
    persistedToRemote,
  };
}

async function ensureNegativeStockBatteryCleanedOnceServer(): Promise<void> {
  if (isRemoteDbConfigured()) {
    const marker = await readMetadataMap<any>(CLEANUP_NEG_BATTERY_FLAG_KEY).catch(() => null);
    if (marker && marker.completed === true) {
      return;
    }
    const res = await cleanupNegativeStockBatteryRecordsServer();
    if (!isStrictRemoteRequired() || res.persistedToRemote) {
      await writeMetadataValue(
        CLEANUP_NEG_BATTERY_FLAG_KEY,
        {
          completed: true,
          completedAt: new Date().toISOString(),
          cleanedEntries: res.cleanedEntries,
          deletedSerials: res.deletedSerials,
          updatedRecordCount: res.updatedRecordCount,
        },
        `flag:${CLEANUP_NEG_BATTERY_FLAG_KEY}`
      ).catch((e) =>
        console.warn('[DBMS] Failed to save cleanup_neg_battery_v1 marker:', e?.message || e)
      );
    }
    return;
  }

  if (!isStrictRemoteRequired()) {
    const local = readLocalFile();
    if (local.logs?.some((l) => l.action === 'CLEANUP_NEGATIVE_STOCK_BATTERY_V1')) {
      return;
    }
    const res = await cleanupNegativeStockBatteryRecordsServer();
    mirrorToLocalFile((draft) => {
      draft.logs.unshift({
        action: 'CLEANUP_NEGATIVE_STOCK_BATTERY_V1',
        timestamp: new Date().toISOString(),
        details: `Cleaned ${res.cleanedEntries.length} negative entry(s); deleted serial(s): ${res.deletedSerials.join(', ') || 'none'}`,
      });
      if (draft.logs.length > 200) draft.logs = draft.logs.slice(0, 200);
    });
  }
}

export async function getChargerRecords(): Promise<Record<string, any>> {
  const remoteMap = await readMetadataMap<any>('charger_records');
  if (remoteMap !== null) {
    return remoteMap;
  }

  const local = readLocalFile();
  return local.chargerRecords || {};
}

function buildSecondaryCategoryTransactions(
  category: 'charger' | 'vehicle',
  branchId: string,
  date: string,
  prevEntry: any,
  nextItems: Record<string, any>,
  actorLoginId: string,
  nowIso: string
): StockTransactionEntry[] {
  const prevTx: StockTransactionEntry[] = Array.isArray(prevEntry?.transactions)
    ? [...prevEntry.transactions]
    : [];
  if (!actorLoginId) return prevTx;

  const prevItems = prevEntry?.items || {};
  const catalog = category === 'charger' ? DEFAULT_CHARGER_COLUMNS : DEFAULT_VEHICLE_COLUMNS;
  const allModelIds = new Set([...Object.keys(prevItems), ...Object.keys(nextItems || {})]);

  allModelIds.forEach((modelId) => {
    const prevRow = prevItems[modelId] || {};
    const nextRow = nextItems?.[modelId] || {};
    const modelName =
      catalog.find((c) => c.id === modelId)?.name || nextRow.modelName || prevRow.modelName || modelId;

    const prevIn = Number(prevRow.inward ?? prevRow.in ?? 0);
    const nextIn = Number(nextRow.inward ?? nextRow.in ?? 0);
    const deltaIn = nextIn - prevIn;
    const inCause = typeof nextRow.inCause === 'string' ? nextRow.inCause.trim() : '';

    if (deltaIn !== 0) {
      prevTx.push({
        id: `tx_${category}_${Date.now()}_${modelId}_in_${Math.random().toString(36).slice(2, 6)}`,
        timestamp: nowIso,
        date,
        branchId,
        category,
        action: 'in',
        modelId,
        modelName,
        quantity: deltaIn,
        cause: inCause || undefined,
        performedBy: actorLoginId,
      });
    } else if (nextIn > 0 && inCause && inCause !== String(prevRow.inCause || '').trim()) {
      const revIdx = [...prevTx]
        .reverse()
        .findIndex(
          (t) =>
            t.category === category &&
            t.modelId === modelId &&
            t.quantity > 0 &&
            t.performedBy === actorLoginId
        );
      if (revIdx !== -1) {
        const idx = prevTx.length - 1 - revIdx;
        prevTx[idx] = { ...prevTx[idx], cause: inCause };
      }
    }

    const prevOut = Number(prevRow.outward ?? prevRow.out ?? 0);
    const nextOut = Number(nextRow.outward ?? nextRow.out ?? 0);
    const deltaOut = nextOut - prevOut;
    const outCause = typeof nextRow.outCause === 'string' ? nextRow.outCause.trim() : '';

    if (deltaOut !== 0) {
      const signedDelta = nextOut <= 0 && prevOut <= 0 ? deltaOut : -deltaOut;
      prevTx.push({
        id: `tx_${category}_${Date.now()}_${modelId}_out_${Math.random().toString(36).slice(2, 6)}`,
        timestamp: nowIso,
        date,
        branchId,
        category,
        action: 'out',
        modelId,
        modelName,
        quantity: signedDelta,
        cause: outCause || undefined,
        performedBy: actorLoginId,
      });
    } else if (nextOut !== 0 && outCause && outCause !== String(prevRow.outCause || '').trim()) {
      const revIdx = [...prevTx]
        .reverse()
        .findIndex(
          (t) =>
            t.category === category &&
            t.modelId === modelId &&
            t.quantity < 0 &&
            t.performedBy === actorLoginId
        );
      if (revIdx !== -1) {
        const idx = prevTx.length - 1 - revIdx;
        prevTx[idx] = { ...prevTx[idx], cause: outCause };
      }
    }
  });

  return prevTx.slice(-500);
}

export async function saveChargerRecord(
  branchId: string,
  date: string,
  record: Record<string, any>,
  actorLoginId?: string
): Promise<{
  key: string;
  branchId: string;
  date: string;
  record: Record<string, any>;
  updatedBy?: string;
  transactions?: StockTransactionEntry[];
  updatedAt: string;
  persistedToRemote: boolean;
  remoteError?: string;
}> {
  if (typeof branchId !== 'string' || !branchId.trim() || typeof date !== 'string' || !date.trim()) {
    throw new Error('Valid branchId and date are required');
  }

  return withDbKeyLock('meta:charger_records', async () => {
    const compositeKey = `${branchId}::${date}`;
    const updatedAt = new Date().toISOString();
    const cleanActor = actorLoginId ? String(actorLoginId).trim().toLowerCase() : '';
    const existing = await getChargerRecords();
    const prevEntry = existing[compositeKey];
    const updatedBy = cleanActor || prevEntry?.updatedBy || undefined;
    const transactions = buildSecondaryCategoryTransactions(
      'charger',
      branchId,
      date,
      prevEntry,
      record,
      cleanActor || prevEntry?.updatedBy || '',
      updatedAt
    );

    const merged = {
      ...existing,
      [compositeKey]: {
        branchId,
        date,
        items: record,
        updatedBy,
        transactions,
        updatedAt,
      },
    };

    const writeRes = await writeMetadataValue('charger_records', merged, `saveCharger:${compositeKey}`);
    if (!isStrictRemoteRequired() || writeRes.persistedToRemote) {
      mirrorToLocalFile((local) => {
        local.chargerRecords = merged;
      });
      await logAudit('SAVE_CHARGER_RECORD', {
        key: compositeKey,
        branchId,
        date,
        performedBy: updatedBy || 'system',
        timestamp: updatedAt,
      });
    }

    return {
      key: compositeKey,
      branchId,
      date,
      record,
      updatedBy,
      transactions,
      updatedAt,
      persistedToRemote: writeRes.persistedToRemote,
      remoteError: writeRes.remoteError,
    };
  });
}

export async function getVehicleRecords(): Promise<Record<string, any>> {
  const remoteMap = await readMetadataMap<any>('vehicle_records');
  if (remoteMap !== null) {
    return remoteMap;
  }

  const local = readLocalFile();
  return local.vehicleRecords || {};
}

export async function saveVehicleRecord(
  branchId: string,
  date: string,
  record: Record<string, any>,
  actorLoginId?: string
): Promise<{
  key: string;
  branchId: string;
  date: string;
  record: Record<string, any>;
  updatedBy?: string;
  transactions?: StockTransactionEntry[];
  updatedAt: string;
  persistedToRemote: boolean;
  remoteError?: string;
}> {
  if (typeof branchId !== 'string' || !branchId.trim() || typeof date !== 'string' || !date.trim()) {
    throw new Error('Valid branchId and date are required');
  }

  return withDbKeyLock('meta:vehicle_records', async () => {
    const compositeKey = `${branchId}::${date}`;
    const updatedAt = new Date().toISOString();
    const cleanActor = actorLoginId ? String(actorLoginId).trim().toLowerCase() : '';
    const existing = await getVehicleRecords();
    const prevEntry = existing[compositeKey];
    const updatedBy = cleanActor || prevEntry?.updatedBy || undefined;
    const transactions = buildSecondaryCategoryTransactions(
      'vehicle',
      branchId,
      date,
      prevEntry,
      record,
      cleanActor || prevEntry?.updatedBy || '',
      updatedAt
    );

    const merged = {
      ...existing,
      [compositeKey]: {
        branchId,
        date,
        items: record,
        updatedBy,
        transactions,
        updatedAt,
      },
    };

    const writeRes = await writeMetadataValue('vehicle_records', merged, `saveVehicle:${compositeKey}`);
    if (!isStrictRemoteRequired() || writeRes.persistedToRemote) {
      mirrorToLocalFile((local) => {
        local.vehicleRecords = merged;
      });
      await logAudit('SAVE_VEHICLE_RECORD', {
        key: compositeKey,
        branchId,
        date,
        performedBy: updatedBy || 'system',
        timestamp: updatedAt,
      });
    }

    return {
      key: compositeKey,
      branchId,
      date,
      record,
      updatedBy,
      transactions,
      updatedAt,
      persistedToRemote: writeRes.persistedToRemote,
      remoteError: writeRes.remoteError,
    };
  });
}

export async function exportFullDatabaseSnapshot(reason = 'manual') {
  const [
    records,
    columns,
    teamMembers,
    serials,
    chargerLedgers,
    chargerColumns,
    chargerSerials,
    vehicleLedgers,
    vehicleColumns,
    vehicleSerials,
    chargerRecords,
    vehicleRecords,
    branchTransfers,
    chassisLedgers,
    chassisColumns,
    chassisSerials,
    motorLedgers,
    motorColumns,
    motorSerials,
    controllerLedgers,
    controllerColumns,
    controllerSerials,
    manufacturingLogs,
    chargerBoxes,
    chargerBoxTransactions,
  ] = await Promise.all([
    getAllRecords(),
    getColumns(),
    getTeamMembers(),
    getAllSerials(),
    getAllChargerLedgers(),
    getChargerColumns(),
    getAllChargerSerials(),
    getAllVehicleLedgers(),
    getVehicleColumns(),
    getAllVehicleSerials(),
    getChargerRecords(),
    getVehicleRecords(),
    getBranchTransfers(),
    getAllComponentLedgers('chassis'),
    getComponentColumns('chassis'),
    getAllComponentSerials('chassis'),
    getAllComponentLedgers('motor'),
    getComponentColumns('motor'),
    getAllComponentSerials('motor'),
    getAllComponentLedgers('controller'),
    getComponentColumns('controller'),
    getAllComponentSerials('controller'),
    getAllManufacturingLogs(),
    getChargerBoxes(),
    getChargerBoxTransactions(),
  ]);

  return {
    version: 1,
    app: 'battery-stock-register',
    reason,
    exportedAt: new Date().toISOString(),
    stats: {
      records: Object.keys(records).length,
      serials: Object.keys(serials).length,
      chargerLedgers: Object.keys(chargerLedgers).length,
      chargerSerials: Object.keys(chargerSerials).length,
      chargerBoxes: Object.keys(chargerBoxes).length,
      chargerBoxTransactions: chargerBoxTransactions.length,
      vehicleLedgers: Object.keys(vehicleLedgers).length,
      vehicleSerials: Object.keys(vehicleSerials).length,
      chassisLedgers: Object.keys(chassisLedgers).length,
      motorLedgers: Object.keys(motorLedgers).length,
      controllerLedgers: Object.keys(controllerLedgers).length,
      manufacturingLogs: Object.keys(manufacturingLogs).length,
      chargers: Object.keys(chargerRecords).length,
      vehicles: Object.keys(vehicleRecords).length,
      transfers: branchTransfers.length,
    },
    state: {
      records,
      columns,
      teamMembers,
      serials,
      chargerLedgers,
      chargerColumns,
      chargerSerials,
      chargerBoxes,
      chargerBoxTransactions,
      vehicleLedgers,
      vehicleColumns,
      vehicleSerials,
      chassisLedgers,
      chassisColumns,
      chassisSerials,
      motorLedgers,
      motorColumns,
      motorSerials,
      controllerLedgers,
      controllerColumns,
      controllerSerials,
      manufacturingLogs,
      chargerRecords,
      vehicleRecords,
      branchTransfers,
    },
  };
}

export async function exportFullDatabaseExcelBuffer(): Promise<Buffer> {
  const snapshot = await exportFullDatabaseSnapshot('excel_export');
  return buildStockDatabaseExcelBuffer(snapshot.state);
}

export async function exportFullSerialHistoryExcelBuffer(): Promise<Buffer> {
  const snapshot = await exportFullDatabaseSnapshot('serial_excel_export');
  return buildSerialHistoryExcelBuffer(snapshot.state);
}

export async function triggerCloudSpaceBackupNow(
  records?: Record<string, DayRecord>,
  serials?: Record<string, BatterySerialItem>,
  reason = 'manual',
  options?: { archiveVersioned?: boolean; backupKind?: 'auto' | 'manual'; lockAlreadyHeld?: boolean }
): Promise<
  CloudinaryBackupResult & {
    recordCount: number;
    serialCount: number;
    timestampPersisted?: boolean;
  }
> {
  const mustAcquireLock = !options?.lockAlreadyHeld;
  if (mustAcquireLock) {
    const acquired = await acquireMonthlyBackupLock();
    if (!acquired) {
      return {
        success: false,
        cloudinaryConfigured: getCloudinaryConfig().configured,
        uploadedToCloudinary: false,
        uploadedExcelToCloudinary: false,
        uploadedSerialExcelToCloudinary: false,
        localBackupPath: '',
        timestamp: new Date().toISOString(),
        recordCount: 0,
        serialCount: 0,
        timestampPersisted: false,
        error: 'Another backup is currently running across this or another server instance. Please try again in a minute.',
      };
    }
  }

  // Renew distributed lease periodically while large backups run
  const renewTimer = setInterval(() => {
    void renewMonthlyBackupLock();
  }, Math.floor(BACKUP_LOCK_LEASE_MS / 3));
  if (typeof renewTimer.unref === 'function') renewTimer.unref();

  try {
    if ((records && Object.keys(records).length > 0) || (serials && Object.keys(serials).length > 0)) {
      await backupPermanentCodebase(records, serials);
    }
    const kind: 'auto' | 'manual' = options?.backupKind === 'auto' ? 'auto' : 'manual';
    const snapshot = await exportFullDatabaseSnapshot(reason);
    const excelBuffer = buildStockDatabaseExcelBuffer(snapshot.state);
    const serialExcelBuffer = buildSerialHistoryExcelBuffer(snapshot.state);
    const cloudRes = await uploadSnapshotToCloudSpace(snapshot, excelBuffer, {
      archiveVersioned: options?.archiveVersioned ?? true,
      serialExcelBuffer,
      backupKind: kind,
    });

    // Only advance the persistent last-backup timestamp when ALL required files uploaded & verified
    const cfg = getCloudinaryConfig();
    const fullySucceeded = cfg.configured
      ? Boolean(cloudRes.success && cloudRes.uploadedToCloudinary)
      : Boolean(cloudRes.success);

    let timestampPersisted = false;
    if (fullySucceeded) {
      const meta = await readBackupScheduleMeta();
      const nowIso = cloudRes.timestamp || new Date().toISOString();
      const nextMeta: BackupScheduleMeta = {
        ...meta,
        lastFullBackupAt: nowIso,
        lastAutoBackupAt: kind === 'auto' ? nowIso : meta.lastAutoBackupAt,
        lastManualBackupAt: kind === 'manual' ? nowIso : meta.lastManualBackupAt,
        lastBackupSource: cloudRes.uploadedToCloudinary ? 'cloudinary' : 'local_disk',
        lastBackupError: null,
        lastBackupRecordCount: snapshot.stats.records,
        lastBackupSerialCount: snapshot.stats.serials,
      };
      // Retry durable metadata write up to 2 times and fail loudly if it cannot be persisted
      let lastPersistErr: any = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await writeBackupScheduleMeta(nextMeta, { throwOnError: true });
          timestampPersisted = true;
          lastPersistErr = null;
          break;
        } catch (err: any) {
          lastPersistErr = err;
          await new Promise((r) => setTimeout(r, 300));
        }
      }
      if (!timestampPersisted) {
        return {
          ...cloudRes,
          success: false,
          recordCount: snapshot.stats.records,
          serialCount: snapshot.stats.serials,
          timestampPersisted: false,
          error: `Backup uploaded, but failed to durably persist schedule metadata: ${lastPersistErr?.message || lastPersistErr}`,
        };
      }
    } else if (cloudRes.error) {
      const meta = await readBackupScheduleMeta();
      await writeBackupScheduleMeta({
        ...meta,
        lastBackupError: cloudRes.error,
      }).catch(() => {});
    }

    return {
      ...cloudRes,
      recordCount: snapshot.stats.records,
      serialCount: snapshot.stats.serials,
      timestampPersisted,
    };
  } finally {
    clearInterval(renewTimer);
    if (mustAcquireLock) {
      await releaseMonthlyBackupLock();
    }
  }
}

const MAX_RESTORE_SNAPSHOT_BYTES = 50 * 1024 * 1024; // 50 MB hard cap

const EXCLUDED_RESTORE_METADATA_KEYS = new Set<string>([
  'branch_credentials',
  'admin_credentials',
  'session_secrets',
  'session_signing_secrets',
  'backup_meta',
  'backup_schedule_meta',
  'reset_epoch',
  'reset_date_ist',
]);

interface RestoreSnapshotMetaSpec {
  stateField: keyof DatabaseState;
  metaKey: string;
  kind: 'map' | 'array';
  idField?: string;
}

const RESTORE_METADATA_SPECS: readonly RestoreSnapshotMetaSpec[] = [
  { stateField: 'columns', metaKey: 'columns', kind: 'array', idField: 'id' },
  { stateField: 'teamMembers', metaKey: 'team_members', kind: 'array', idField: 'id' },
  { stateField: 'chargerLedgers', metaKey: 'charger_ledgers', kind: 'map' },
  { stateField: 'chargerColumns', metaKey: 'charger_columns', kind: 'array', idField: 'id' },
  { stateField: 'chargerSerials', metaKey: 'charger_serials', kind: 'map' },
  { stateField: 'chargerBoxes', metaKey: 'charger_boxes', kind: 'map', idField: 'id' },
  { stateField: 'chargerBoxTransactions', metaKey: 'charger_box_transactions', kind: 'array', idField: 'id' },
  { stateField: 'vehicleLedgers', metaKey: 'vehicle_ledgers', kind: 'map' },
  { stateField: 'vehicleColumns', metaKey: 'vehicle_columns', kind: 'array', idField: 'id' },
  { stateField: 'vehicleSerials', metaKey: 'vehicle_serials', kind: 'map' },
  { stateField: 'chassisLedgers', metaKey: 'chassis_ledgers', kind: 'map' },
  { stateField: 'chassisColumns', metaKey: 'chassis_columns', kind: 'array', idField: 'id' },
  { stateField: 'chassisSerials', metaKey: 'chassis_serials', kind: 'map' },
  { stateField: 'motorLedgers', metaKey: 'motor_ledgers', kind: 'map' },
  { stateField: 'motorColumns', metaKey: 'motor_columns', kind: 'array', idField: 'id' },
  { stateField: 'motorSerials', metaKey: 'motor_serials', kind: 'map' },
  { stateField: 'controllerLedgers', metaKey: 'controller_ledgers', kind: 'map' },
  { stateField: 'controllerColumns', metaKey: 'controller_columns', kind: 'array', idField: 'id' },
  { stateField: 'controllerSerials', metaKey: 'controller_serials', kind: 'map' },
  { stateField: 'manufacturingLogs', metaKey: 'manufacturing_logs', kind: 'map' },
  { stateField: 'chargerRecords', metaKey: 'charger_records', kind: 'map' },
  { stateField: 'vehicleRecords', metaKey: 'vehicle_records', kind: 'map' },
  { stateField: 'branchTransfers', metaKey: 'branch_transfers', kind: 'array', idField: 'id' },
];

export interface RestoreVerifiedCounts {
  records: number;
  serials: number;
  chargerLedgers: number;
  chargerSerials: number;
  chargerBoxes: number;
  chargerBoxTransactions: number;
  vehicleLedgers: number;
  vehicleSerials: number;
  chassisLedgers: number;
  chassisSerials: number;
  motorLedgers: number;
  motorSerials: number;
  controllerLedgers: number;
  controllerSerials: number;
  manufacturingLogs: number;
  chargerRecords: number;
  vehicleRecords: number;
  transfers: number;
}

interface RestoreTestAdapters {
  exportPreRestoreSnapshot?: () => Promise<any>;
  uploadSafetyBackup?: typeof uploadSnapshotToCloudSpace;
  verifySafetyBackup?: (
    backupResult: CloudinaryBackupResult,
    expectedPayload: any,
    expectedSha256: string
  ) => Promise<BackupIntegrityVerificationResult>;
  beforeCommitHook?: () => Promise<void>;
  postRestoreVerifyHook?: () => Promise<void>;
  atomicFsOps?: Partial<AtomicFileFsOps>;
}

let restoreTestAdapters: RestoreTestAdapters = {};

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parsePgJsonData(raw: any): any {
  if (typeof raw === 'string') {
    return JSON.parse(raw);
  }
  return raw;
}

function mergeArrayById(existing: any[] | undefined, incoming: any[], idField = 'id'): any[] {
  const existingArr = Array.isArray(existing) ? existing : [];
  const merged: any[] = [];
  const indexById = new Map<string, number>();

  for (const item of existingArr) {
    if (isPlainObject(item) && typeof item[idField] === 'string' && item[idField].trim()) {
      indexById.set(item[idField].trim(), merged.length);
    }
    merged.push(item);
  }

  for (const item of incoming) {
    if (isPlainObject(item) && typeof item[idField] === 'string' && item[idField].trim()) {
      const id = item[idField].trim();
      const idx = indexById.get(id);
      if (idx !== undefined) {
        merged[idx] = item;
      } else {
        indexById.set(id, merged.length);
        merged.push(item);
      }
    } else {
      merged.push(item);
    }
  }

  return merged;
}

function validateMapEntries(
  mapObj: unknown,
  label: string,
  options?: { requireIdField?: string; checkDuplicateIdField?: string; checkNonEmptyDate?: boolean; checkSerialNo?: boolean }
): Record<string, any> {
  if (!isPlainObject(mapObj)) {
    throw createHttpError(`Invalid snapshot payload: ${label} must be an object map`, 400);
  }
  const seenIds = new Set<string>();
  for (const [key, entry] of Object.entries(mapObj)) {
    if (!key || !key.trim()) {
      throw createHttpError(`Invalid snapshot payload: ${label} contains an empty key`, 400);
    }
    if (!isPlainObject(entry)) {
      throw createHttpError(`Invalid snapshot payload: ${label}[${key}] must be an object`, 400);
    }
    if (options?.checkNonEmptyDate && entry.date !== undefined) {
      if (typeof entry.date !== 'string' || !entry.date.trim()) {
        throw createHttpError(`Invalid snapshot payload: ${label}[${key}] has invalid date`, 400);
      }
    }
    if (options?.checkSerialNo) {
      if (typeof entry.serialNo !== 'string' || !entry.serialNo.trim()) {
        throw createHttpError(
          `Invalid snapshot payload: ${label}[${key}] is missing a valid non-empty serialNo`,
          400
        );
      }
      const normSn = entry.serialNo.trim().toUpperCase();
      if (isSyntheticSerialToken(normSn) || isAutoGeneratedSerialItem(entry as BatterySerialItem)) {
        throw createHttpError(
          `Invalid snapshot payload: ${label}[${key}] contains forbidden synthetic/placeholder serial "${normSn}"`,
          400
        );
      }
      if (seenIds.has(normSn)) {
        throw createHttpError(
          `Invalid snapshot payload: duplicate serialNo "${normSn}" in ${label}`,
          400
        );
      }
      seenIds.add(normSn);
    }
    if (options?.requireIdField) {
      const idVal = entry[options.requireIdField];
      if (typeof idVal !== 'string' || !idVal.trim()) {
        throw createHttpError(
          `Invalid snapshot payload: ${label}[${key}] is missing valid ${options.requireIdField}`,
          400
        );
      }
    }
    if (options?.checkDuplicateIdField) {
      const idVal = entry[options.checkDuplicateIdField];
      if (typeof idVal === 'string' && idVal.trim()) {
        const normalized = idVal.trim();
        if (seenIds.has(normalized)) {
          throw createHttpError(
            `Invalid snapshot payload: duplicate ${options.checkDuplicateIdField} "${normalized}" in ${label}`,
            400
          );
        }
        seenIds.add(normalized);
      }
    }
  }
  return mapObj;
}

function validateArrayEntries(
  arrVal: unknown,
  label: string,
  options?: { requireIdField?: string; checkDuplicateIdField?: string }
): any[] {
  if (!Array.isArray(arrVal)) {
    throw createHttpError(`Invalid snapshot payload: ${label} must be an array`, 400);
  }
  const seenIds = new Set<string>();
  for (let i = 0; i < arrVal.length; i++) {
    const entry = arrVal[i];
    if (!isPlainObject(entry)) {
      throw createHttpError(`Invalid snapshot payload: ${label}[${i}] must be an object`, 400);
    }
    if (options?.requireIdField) {
      const idVal = entry[options.requireIdField];
      if (typeof idVal !== 'string' || !idVal.trim()) {
        throw createHttpError(
          `Invalid snapshot payload: ${label}[${i}] is missing valid ${options.requireIdField}`,
          400
        );
      }
    }
    if (options?.checkDuplicateIdField) {
      const idVal = entry[options.checkDuplicateIdField];
      if (typeof idVal === 'string' && idVal.trim()) {
        const normalized = idVal.trim();
        if (seenIds.has(normalized)) {
          throw createHttpError(
            `Invalid snapshot payload: duplicate ${options.checkDuplicateIdField} "${normalized}" in ${label}`,
            400
          );
        }
        seenIds.add(normalized);
      }
    }
  }
  return arrVal;
}

function validateRestoreSnapshot(rawSnapshot: any): {
  records: Record<string, DayRecord>;
  serials: Record<string, BatterySerialItem>;
  hasSerials: boolean;
  presentMeta: Map<string, { spec: RestoreSnapshotMetaSpec; value: any }>;
  preview: {
    records: number;
    serials: number;
    chargerLedgers: number;
    chargerSerials: number;
    chargerBoxes: number;
    chargerBoxTransactions: number;
    vehicleLedgers: number;
    vehicleSerials: number;
    chassisLedgers: number;
    chassisSerials: number;
    motorLedgers: number;
    motorSerials: number;
    controllerLedgers: number;
    controllerSerials: number;
    manufacturingLogs: number;
    chargerRecords: number;
    vehicleRecords: number;
    transfers: number;
    hasCredentialsIncluded: boolean;
  };
} {
  if (!isPlainObject(rawSnapshot)) {
    throw createHttpError('Invalid snapshot payload: root must be an object', 400);
  }

  let serializedBytes = 0;
  try {
    serializedBytes = Buffer.byteLength(JSON.stringify(rawSnapshot), 'utf-8');
  } catch {
    throw createHttpError('Invalid snapshot payload: payload is not JSON-serializable', 400);
  }
  if (serializedBytes > MAX_RESTORE_SNAPSHOT_BYTES) {
    throw createHttpError(
      `Invalid snapshot payload: exceeds maximum allowed size (${MAX_RESTORE_SNAPSHOT_BYTES} bytes)`,
      400
    );
  }

  if (rawSnapshot.version !== undefined && rawSnapshot.version !== 1) {
    throw createHttpError(`Unsupported snapshot version: ${String(rawSnapshot.version)}`, 400);
  }
  if (rawSnapshot.app !== undefined && rawSnapshot.app !== 'battery-stock-register') {
    throw createHttpError(`Invalid snapshot app identifier: ${String(rawSnapshot.app)}`, 400);
  }

  const state = rawSnapshot.state !== undefined ? rawSnapshot.state : rawSnapshot;
  if (!isPlainObject(state)) {
    throw createHttpError('Invalid snapshot payload: state must be an object', 400);
  }
  if (!('records' in state) || !isPlainObject(state.records)) {
    throw createHttpError('Invalid snapshot payload: missing records map', 400);
  }

  const records = validateMapEntries(state.records, 'records', {
    checkNonEmptyDate: true,
  }) as Record<string, DayRecord>;

  const hasSerials = state.serials !== undefined;
  const serials = (
    hasSerials
      ? validateMapEntries(state.serials, 'serials', { checkSerialNo: true })
      : {}
  ) as Record<string, BatterySerialItem>;

  const presentMeta = new Map<string, { spec: RestoreSnapshotMetaSpec; value: any }>();
  for (const spec of RESTORE_METADATA_SPECS) {
    const rawVal = state[spec.stateField];
    if (rawVal === undefined) continue;

    if (spec.kind === 'array') {
      const requireId =
        spec.stateField === 'branchTransfers' || spec.stateField === 'chargerBoxTransactions'
          ? 'id'
          : undefined;
      const validatedArr = validateArrayEntries(rawVal, String(spec.stateField), {
        requireIdField: requireId,
        checkDuplicateIdField: spec.idField,
      });
      presentMeta.set(spec.metaKey, { spec, value: validatedArr });
    } else {
      const requireId = spec.stateField === 'chargerBoxes' ? 'id' : undefined;
      const isSerialMap =
        spec.metaKey === 'charger_serials' ||
        spec.metaKey === 'vehicle_serials' ||
        spec.metaKey === 'chassis_serials' ||
        spec.metaKey === 'motor_serials' ||
        spec.metaKey === 'controller_serials';
      const validatedMap = validateMapEntries(rawVal, String(spec.stateField), {
        requireIdField: requireId,
        checkDuplicateIdField: spec.idField,
        checkSerialNo: isSerialMap,
      });
      presentMeta.set(spec.metaKey, { spec, value: validatedMap });
    }
  }

  const countMap = (key: string) => {
    const entry = presentMeta.get(key);
    return entry ? Object.keys(entry.value).length : 0;
  };
  const countArr = (key: string) => {
    const entry = presentMeta.get(key);
    return entry && Array.isArray(entry.value) ? entry.value.length : 0;
  };

  return {
    records,
    serials,
    hasSerials,
    presentMeta,
    preview: {
      records: Object.keys(records).length,
      serials: Object.keys(serials).length,
      chargerLedgers: countMap('charger_ledgers'),
      chargerSerials: countMap('charger_serials'),
      chargerBoxes: countMap('charger_boxes'),
      chargerBoxTransactions: countArr('charger_box_transactions'),
      vehicleLedgers: countMap('vehicle_ledgers'),
      vehicleSerials: countMap('vehicle_serials'),
      chassisLedgers: countMap('chassis_ledgers'),
      chassisSerials: countMap('chassis_serials'),
      motorLedgers: countMap('motor_ledgers'),
      motorSerials: countMap('motor_serials'),
      controllerLedgers: countMap('controller_ledgers'),
      controllerSerials: countMap('controller_serials'),
      manufacturingLogs: countMap('manufacturing_logs'),
      chargerRecords: countMap('charger_records'),
      vehicleRecords: countMap('vehicle_records'),
      transfers: countArr('branch_transfers'),
      // Credentials are intentionally excluded from snapshots for security
      hasCredentialsIncluded: Boolean(state.branchCredentials || state.adminCredentials),
    },
  };
}

function assertMapKeysAndCount(
  label: string,
  expected: Record<string, any>,
  actual: Record<string, any>
): void {
  const expectedKeys = Object.keys(expected);
  const actualKeys = Object.keys(actual);
  if (actualKeys.length !== expectedKeys.length) {
    throw createHttpError(
      `Post-restore verification failed for ${label}: expected ${expectedKeys.length} entries, found ${actualKeys.length}`,
      500
    );
  }
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(actual, key)) {
      throw createHttpError(
        `Post-restore verification failed for ${label}: missing expected key "${key}"`,
        500
      );
    }
  }
}

function assertArrayIdsAndCount(
  label: string,
  expected: any[],
  actual: any[],
  idField = 'id'
): void {
  if (!Array.isArray(actual) || actual.length !== expected.length) {
    throw createHttpError(
      `Post-restore verification failed for ${label}: expected ${expected.length} entries, found ${Array.isArray(actual) ? actual.length : 'non-array'}`,
      500
    );
  }
  const actualIds = new Set<string>();
  for (const item of actual) {
    if (isPlainObject(item) && typeof item[idField] === 'string' && item[idField].trim()) {
      actualIds.add(item[idField].trim());
    }
  }
  for (const item of expected) {
    if (isPlainObject(item) && typeof item[idField] === 'string' && item[idField].trim()) {
      const id = item[idField].trim();
      if (!actualIds.has(id)) {
        throw createHttpError(
          `Post-restore verification failed for ${label}: missing expected ${idField} "${id}"`,
          500
        );
      }
    }
  }
}

function assertChargerBoxOwnership(
  expectedBoxes: Record<string, any>,
  actualBoxes: Record<string, any>
): void {
  assertMapKeysAndCount('chargerBoxes', expectedBoxes, actualBoxes);
  for (const [key, expBox] of Object.entries(expectedBoxes)) {
    const actBox = actualBoxes[key];
    if (!isPlainObject(actBox)) {
      throw createHttpError(`Post-restore verification failed for chargerBoxes[${key}]: invalid entry`, 500);
    }
    if (actBox.id !== expBox.id || actBox.status !== expBox.status || actBox.activeTransferId !== expBox.activeTransferId) {
      throw createHttpError(
        `Post-restore verification failed for chargerBoxes[${key}]: ownership or status mismatch`,
        500
      );
    }
  }
}

function assertBranchTransferOwnership(expected: any[], actual: any[]): void {
  assertArrayIdsAndCount('branchTransfers', expected, actual, 'id');
  const actualById = new Map<string, any>();
  for (const tr of actual) {
    if (isPlainObject(tr) && typeof tr.id === 'string') {
      actualById.set(tr.id.trim(), tr);
    }
  }
  for (const exp of expected) {
    if (isPlainObject(exp) && typeof exp.id === 'string') {
      const act = actualById.get(exp.id.trim());
      if (!act || act.status !== exp.status || act.fromBranchId !== exp.fromBranchId || act.toBranchId !== exp.toBranchId) {
        throw createHttpError(
          `Post-restore verification failed for branchTransfers[${exp.id}]: status or branch ownership mismatch`,
          500
        );
      }
    }
  }
}

export async function restoreFullDatabaseSnapshot(
  rawSnapshot: any,
  options?: { dryRun?: boolean; mode?: 'merge' | 'replace' }
): Promise<{
  success: boolean;
  dryRun: boolean;
  mode: 'merge' | 'replace';
  atomicity?: 'postgresql_transaction' | 'best_effort_non_transactional';
  restoredRecords: number;
  restoredSerials: number;
  safetyBackupCreated?: boolean;
  safetyBackupVerified?: boolean;
  safetyBackupPath?: string;
  safetyBackupSha256?: string;
  preview?: {
    records: number;
    serials: number;
    chargerLedgers: number;
    chargerSerials: number;
    chargerBoxes: number;
    chargerBoxTransactions: number;
    vehicleLedgers: number;
    vehicleSerials: number;
    chassisLedgers: number;
    chassisSerials: number;
    motorLedgers: number;
    motorSerials: number;
    controllerLedgers: number;
    controllerSerials: number;
    manufacturingLogs: number;
    chargerRecords: number;
    vehicleRecords: number;
    transfers: number;
    hasCredentialsIncluded: boolean;
  };
  verifiedCounts?: RestoreVerifiedCounts;
  timestamp: string;
}> {
  await assertRemoteDbReadyIfConfigured();

  // 1. Validate snapshot completely BEFORE acquiring locks, creating safety backups, or mutating data.
  const mode: 'merge' | 'replace' = options?.mode === 'replace' ? 'replace' : 'merge';
  const validated = validateRestoreSnapshot(rawSnapshot);

  if (options?.dryRun) {
    return {
      success: true,
      dryRun: true,
      mode,
      restoredRecords: validated.preview.records,
      restoredSerials: validated.preview.serials,
      preview: validated.preview,
      timestamp: new Date().toISOString(),
    };
  }

  let postCommitMirrorFn: (() => void) | null = null;

  const result = await withOrderedDbKeyLocks([...FULL_RESTORE_LOCK_KEYS], async () => {
    const activeTx = pgTxStorage.getStore();
    const usePgTx = Boolean(isPostgresConnected && pgPool && activeTx);

    let releaseNonPgBarrier: (() => void) | null = null;
    if (!usePgTx) {
      nonPgRestoreBarrier = new Promise<void>((resolve) => {
        releaseNonPgBarrier = resolve;
      });
    }

    try {
      // Acquire table-level write barrier in PostgreSQL so even single-key record/serial writes
      // cannot race with the safety backup snapshot, restore writes, or post-restore verification.
      if (usePgTx && activeTx) {
        try {
          if (!activeTx.heldLocks.has(SYSTEM_MAINTENANCE_LOCK_KEY)) {
            await activeTx.client.query(
              'SELECT pg_advisory_xact_lock($1::bigint)',
              [SYSTEM_MAINTENANCE_LOCK_ID]
            );
            activeTx.heldLocks.add(SYSTEM_MAINTENANCE_LOCK_KEY);
            activeTx.heldLocks.add(SYSTEM_MAINTENANCE_SHARED_TRACK_KEY);
          }
          await activeTx.client.query(
            'LOCK TABLE stock_records, battery_serials, battery_metadata IN SHARE ROW EXCLUSIVE MODE'
          );
        } catch (lockErr: any) {
          activeTx.aborted = true;
          throw lockErr;
        }
      }

      // 1B. STRICT LOCAL DATABASE PREFLIGHT (inside restore-wide lock, BEFORE safety export/upload).
      // Prevents exportFullDatabaseSnapshot() -> getters -> readLocalFile() from silently overwriting
      // a corrupted local database file with a fresh empty database.
      const isLocalJsonMode = !usePgTx && (!isSupabaseReady || !supabaseClient);
      const localFsOps: AtomicFileFsOps = {
        ...DEFAULT_ATOMIC_FS_OPS,
        ...(restoreTestAdapters.atomicFsOps || {}),
      };
      let preflightLocal: {
        targetPath: string;
        sourceFile: string | null;
        isLegacy: boolean;
        previousRawBytes: Buffer | null;
        previousLocal: DatabaseState;
      } | null = null;

      const validateLocalDatabaseState = (parsed: any, label: string): DatabaseState => {
        if (!isPlainObject(parsed)) {
          throw createHttpError(`Local database file "${label}" root must be a plain JSON object`, 503);
        }
        if (!('records' in parsed) || !isPlainObject(parsed.records)) {
          throw createHttpError(`Local database file "${label}" is missing a valid records object map`, 503);
        }
        for (const [key, val] of Object.entries(parsed.records)) {
          if (!isPlainObject(val)) {
            throw createHttpError(
              `Local database file "${label}" contains invalid record entry at "${key}"`,
              503
            );
          }
        }
        if (parsed.serials !== undefined && !isPlainObject(parsed.serials)) {
          throw createHttpError(`Local database file "${label}" has invalid serials field (expected object map)`, 503);
        }
        if (isPlainObject(parsed.serials)) {
          for (const [key, val] of Object.entries(parsed.serials)) {
            if (!isPlainObject(val)) {
              throw createHttpError(
                `Local database file "${label}" contains invalid serial entry at "${key}"`,
                503
              );
            }
          }
        }
        for (const spec of RESTORE_METADATA_SPECS) {
          const val = parsed[spec.stateField];
          if (val === undefined) continue;
          if (spec.kind === 'array' && !Array.isArray(val)) {
            throw createHttpError(
              `Local database file "${label}" has invalid ${String(spec.stateField)} field (expected array)`,
              503
            );
          }
          if (spec.kind === 'map' && !isPlainObject(val)) {
            throw createHttpError(
              `Local database file "${label}" has invalid ${String(spec.stateField)} field (expected object map)`,
              503
            );
          }
        }
        if (parsed.logs !== undefined && !Array.isArray(parsed.logs)) {
          throw createHttpError(`Local database file "${label}" has invalid logs field (expected array)`, 503);
        }
        return parsed as DatabaseState;
      };

      const buildDatabaseSnapshotFromLocalState = (localState: DatabaseState, reason: string) => {
        const records = isPlainObject(localState.records) ? localState.records : {};
        const serials = isPlainObject(localState.serials) ? localState.serials : {};
        const chargerLedgers = isPlainObject(localState.chargerLedgers) ? localState.chargerLedgers : {};
        const chargerSerials = isPlainObject(localState.chargerSerials) ? localState.chargerSerials : {};
        const chargerBoxes = isPlainObject(localState.chargerBoxes) ? localState.chargerBoxes : {};
        const chargerBoxTransactions = Array.isArray(localState.chargerBoxTransactions)
          ? localState.chargerBoxTransactions
          : [];
        const vehicleLedgers = isPlainObject(localState.vehicleLedgers) ? localState.vehicleLedgers : {};
        const vehicleSerials = isPlainObject(localState.vehicleSerials) ? localState.vehicleSerials : {};
        const chassisLedgers = isPlainObject(localState.chassisLedgers) ? localState.chassisLedgers : {};
        const chassisSerials = isPlainObject(localState.chassisSerials) ? localState.chassisSerials : {};
        const motorLedgers = isPlainObject(localState.motorLedgers) ? localState.motorLedgers : {};
        const motorSerials = isPlainObject(localState.motorSerials) ? localState.motorSerials : {};
        const controllerLedgers = isPlainObject(localState.controllerLedgers) ? localState.controllerLedgers : {};
        const controllerSerials = isPlainObject(localState.controllerSerials) ? localState.controllerSerials : {};
        const manufacturingLogs = isPlainObject(localState.manufacturingLogs) ? localState.manufacturingLogs : {};
        const chargerRecords = isPlainObject(localState.chargerRecords) ? localState.chargerRecords : {};
        const vehicleRecords = isPlainObject(localState.vehicleRecords) ? localState.vehicleRecords : {};
        const branchTransfers = Array.isArray(localState.branchTransfers) ? localState.branchTransfers : [];

        return {
          version: 1,
          app: 'battery-stock-register',
          reason,
          exportedAt: new Date().toISOString(),
          stats: {
            records: Object.keys(records).length,
            serials: Object.keys(serials).length,
            chargerLedgers: Object.keys(chargerLedgers).length,
            chargerSerials: Object.keys(chargerSerials).length,
            chargerBoxes: Object.keys(chargerBoxes).length,
            chargerBoxTransactions: chargerBoxTransactions.length,
            vehicleLedgers: Object.keys(vehicleLedgers).length,
            vehicleSerials: Object.keys(vehicleSerials).length,
            chassisLedgers: Object.keys(chassisLedgers).length,
            motorLedgers: Object.keys(motorLedgers).length,
            controllerLedgers: Object.keys(controllerLedgers).length,
            manufacturingLogs: Object.keys(manufacturingLogs).length,
            chargers: Object.keys(chargerRecords).length,
            vehicles: Object.keys(vehicleRecords).length,
            transfers: branchTransfers.length,
          },
          state: {
            records,
            columns: Array.isArray(localState.columns) ? localState.columns : DEFAULT_BATTERY_COLUMNS,
            teamMembers: Array.isArray(localState.teamMembers) ? localState.teamMembers : DEFAULT_TEAM_MEMBERS,
            serials,
            chargerLedgers,
            chargerColumns: Array.isArray(localState.chargerColumns)
              ? localState.chargerColumns
              : DEFAULT_CHARGER_COLUMNS,
            chargerSerials,
            chargerBoxes,
            chargerBoxTransactions,
            vehicleLedgers,
            vehicleColumns: Array.isArray(localState.vehicleColumns)
              ? localState.vehicleColumns
              : DEFAULT_VEHICLE_COLUMNS,
            vehicleSerials,
            chassisLedgers,
            chassisColumns: Array.isArray(localState.chassisColumns)
              ? localState.chassisColumns
              : DEFAULT_CHASSIS_COLUMNS,
            chassisSerials,
            motorLedgers,
            motorColumns: Array.isArray(localState.motorColumns)
              ? localState.motorColumns
              : DEFAULT_MOTOR_COLUMNS,
            motorSerials,
            controllerLedgers,
            controllerColumns: Array.isArray(localState.controllerColumns)
              ? localState.controllerColumns
              : DEFAULT_CONTROLLER_COLUMNS,
            controllerSerials,
            manufacturingLogs,
            chargerRecords,
            vehicleRecords,
            branchTransfers,
          },
        };
      };

      if (isLocalJsonMode) {
        if (isStrictRemoteRequired()) {
          throw createHttpError(
            'Local JSON restore is disabled when strict remote database mode is required',
            503
          );
        }

        const { activeFile, sourceFile, isLegacy } = resolveLocalDataSourceFile(localFsOps);
        if (sourceFile !== null) {
          try {
            const loaded = readLocalFileStrict(sourceFile, localFsOps);
            const validatedLocal = validateLocalDatabaseState(
              loaded.parsed,
              isLegacy ? 'legacy local database' : 'active local database'
            );
            preflightLocal = {
              targetPath: activeFile,
              sourceFile,
              isLegacy,
              // Never overwrite legacy file on rollback; only restore active file bytes when active file existed.
              previousRawBytes: isLegacy ? null : loaded.rawBytes,
              previousLocal: validatedLocal,
            };
          } catch (preflightErr: any) {
            throw createHttpError(
              `Restore aborted: existing local database failed preflight validation (${preflightErr?.message || preflightErr})`,
              503
            );
          }
        } else {
          // Case E: Neither active nor legacy file exists — build fresh state in memory ONLY (do not write yet).
          preflightLocal = {
            targetPath: activeFile,
            sourceFile: null,
            isLegacy: false,
            previousRawBytes: null,
            previousLocal: buildFreshLocalDatabaseState(),
          };
        }
      }

      // 2. Mandatory pre-restore safety backup (export -> upload -> read back -> verify SHA-256 & stats).
      // In local JSON mode, ALWAYS export from the already-validated preflight state so getters cannot
      // reach readLocalFile() and silently overwrite an existing file.
      // Abort restore immediately if ANY step fails.
      const preRestoreSnap = await (restoreTestAdapters.exportPreRestoreSnapshot
        ? restoreTestAdapters.exportPreRestoreSnapshot()
        : isLocalJsonMode && preflightLocal
        ? buildDatabaseSnapshotFromLocalState(preflightLocal.previousLocal, 'pre_restore_safety')
        : exportFullDatabaseSnapshot('pre_restore_safety'));

      if (!isPlainObject(preRestoreSnap) || !isPlainObject(preRestoreSnap.state) || !isPlainObject(preRestoreSnap.state.records)) {
        if (activeTx) activeTx.aborted = true;
        throw createHttpError('Pre-restore safety backup export returned an invalid snapshot payload', 503);
      }

      const safetyPayload = { ...preRestoreSnap, reason: 'pre_restore_safety' };
      const safetyJsonBytes = Buffer.from(JSON.stringify(safetyPayload), 'utf-8');
      const safetySha256 = computeSha256Hex(safetyJsonBytes);
      const uploadFn = restoreTestAdapters.uploadSafetyBackup || uploadSnapshotToCloudSpace;
      const safetyUpload = await uploadFn(
        safetyPayload,
        undefined,
        { archiveVersioned: true, backupKind: 'manual' }
      );

      if (!safetyUpload || !safetyUpload.success) {
        if (activeTx) activeTx.aborted = true;
        throw createHttpError(
          `Restore aborted: pre-restore safety backup failed (${safetyUpload?.error || 'unknown error'})`,
          503
        );
      }
      if (safetyUpload.cloudinaryConfigured && !safetyUpload.uploadedToCloudinary) {
        if (activeTx) activeTx.aborted = true;
        throw createHttpError(
          'Restore aborted: pre-restore safety backup failed to upload to Cloudinary',
          503
        );
      }

      const verifyFn = restoreTestAdapters.verifySafetyBackup || verifyBackupIntegrity;
      try {
        await verifyFn(safetyUpload, safetyPayload, safetySha256);
      } catch (verifyErr: any) {
        if (activeTx) activeTx.aborted = true;
        throw createHttpError(
          `Restore aborted: pre-restore safety backup verification failed (${verifyErr?.message || verifyErr})`,
          503
        );
      }

      const safetyBackupPath = safetyUpload.localBackupPath;

      const buildMergedState = (
        existingRecords: Record<string, any>,
        existingSerials: Record<string, any>,
        existingMeta: Map<string, any>
      ) => {
        const nextRecords: Record<string, any> =
          mode === 'replace'
            ? { ...validated.records }
            : { ...existingRecords, ...validated.records };

        const nextSerials: Record<string, any> = validated.hasSerials
          ? mode === 'replace'
            ? { ...validated.serials }
            : { ...existingSerials, ...validated.serials }
          : { ...existingSerials };

        const nextMeta = new Map<string, { spec: RestoreSnapshotMetaSpec; value: any }>();
        for (const [metaKey, { spec, value }] of validated.presentMeta.entries()) {
          if (EXCLUDED_RESTORE_METADATA_KEYS.has(metaKey)) continue;
          const prevVal = existingMeta.get(metaKey);
          let finalVal: any;
          if (spec.kind === 'array') {
            if (mode === 'replace') {
              finalVal = value;
            } else {
              // In merge mode, preserve existing items while updating matching IDs
              finalVal = mergeArrayById(prevVal, value, spec.idField || 'id');
            }
          } else {
            finalVal =
              mode === 'replace'
                ? value
                : { ...(isPlainObject(prevVal) ? prevVal : {}), ...value };
          }
          nextMeta.set(metaKey, { spec, value: finalVal });
        }

        return { nextRecords, nextSerials, nextMeta };
      };

      const buildVerifiedCounts = (
        recordsMap: Record<string, any>,
        serialsMap: Record<string, any>,
        metaMap: Map<string, any>
      ): RestoreVerifiedCounts => {
        const mapLen = (k: string) => {
          const v = metaMap.get(k);
          return isPlainObject(v) ? Object.keys(v).length : 0;
        };
        const arrLen = (k: string) => {
          const v = metaMap.get(k);
          return Array.isArray(v) ? v.length : 0;
        };
        return {
          records: Object.keys(recordsMap).length,
          serials: Object.keys(serialsMap).length,
          chargerLedgers: mapLen('charger_ledgers'),
          chargerSerials: mapLen('charger_serials'),
          chargerBoxes: mapLen('charger_boxes'),
          chargerBoxTransactions: arrLen('charger_box_transactions'),
          vehicleLedgers: mapLen('vehicle_ledgers'),
          vehicleSerials: mapLen('vehicle_serials'),
          chassisLedgers: mapLen('chassis_ledgers'),
          chassisSerials: mapLen('chassis_serials'),
          motorLedgers: mapLen('motor_ledgers'),
          motorSerials: mapLen('motor_serials'),
          controllerLedgers: mapLen('controller_ledgers'),
          controllerSerials: mapLen('controller_serials'),
          manufacturingLogs: mapLen('manufacturing_logs'),
          chargerRecords: mapLen('charger_records'),
          vehicleRecords: mapLen('vehicle_records'),
          transfers: arrLen('branch_transfers'),
        };
      };

      const verifyAllCollections = (
        expectedRecords: Record<string, any>,
        expectedSerials: Record<string, any>,
        expectedMeta: Map<string, { spec: RestoreSnapshotMetaSpec; value: any }>,
        actualRecords: Record<string, any>,
        actualSerials: Record<string, any>,
        actualMeta: Map<string, any>
      ): RestoreVerifiedCounts => {
        assertMapKeysAndCount('records', expectedRecords, actualRecords);
        assertMapKeysAndCount('serials', expectedSerials, actualSerials);

        for (const [metaKey, { spec, value }] of expectedMeta.entries()) {
          const actualVal = actualMeta.get(metaKey);
          if (metaKey === 'charger_boxes') {
            assertChargerBoxOwnership(value, isPlainObject(actualVal) ? actualVal : {});
          } else if (metaKey === 'branch_transfers') {
            assertBranchTransferOwnership(value, Array.isArray(actualVal) ? actualVal : []);
          } else if (spec.kind === 'array') {
            assertArrayIdsAndCount(String(spec.stateField), value, Array.isArray(actualVal) ? actualVal : [], spec.idField || 'id');
          } else {
            assertMapKeysAndCount(String(spec.stateField), value, isPlainObject(actualVal) ? actualVal : {});
          }
        }

        return buildVerifiedCounts(actualRecords, actualSerials, actualMeta);
      };

      // 3A. PostgreSQL SINGLE-TRANSACTION ATOMIC RESTORE PATH (ALL 25 collections on activeTx.client)
      if (usePgTx && activeTx) {
        const client = activeTx.client;
        try {
          const existingRecords: Record<string, any> = {};
          const recRows = await client.query('SELECT date, data FROM stock_records');
          for (const row of recRows.rows) {
            if (row?.date) existingRecords[row.date] = parsePgJsonData(row.data);
          }

          const existingSerials: Record<string, any> = {};
          const serRows = await client.query('SELECT serial_no, data FROM battery_serials');
          for (const row of serRows.rows) {
            if (row?.serial_no) existingSerials[row.serial_no] = parsePgJsonData(row.data);
          }

          const allMetaKeys = RESTORE_METADATA_SPECS.map((s) => s.metaKey);
          const existingMeta = new Map<string, any>();
          const metaRows = await client.query(
            'SELECT key, data FROM battery_metadata WHERE key = ANY($1::text[]) FOR UPDATE',
            [allMetaKeys]
          );
          for (const row of metaRows.rows) {
            if (row?.key && !EXCLUDED_RESTORE_METADATA_KEYS.has(row.key)) {
              existingMeta.set(row.key, parsePgJsonData(row.data));
            }
          }

          const { nextRecords, nextSerials, nextMeta } = buildMergedState(
            existingRecords,
            existingSerials,
            existingMeta
          );

          // Apply stock_records
          if (mode === 'replace') {
            await client.query('DELETE FROM stock_records');
            for (const [key, rec] of Object.entries(nextRecords)) {
              await client.query(
                `INSERT INTO stock_records (date, data, updated_at) VALUES ($1, $2, NOW())`,
                [key, JSON.stringify(rec)]
              );
            }
          } else {
            for (const [key, rec] of Object.entries(validated.records)) {
              await client.query(
                `INSERT INTO stock_records (date, data, updated_at)
                 VALUES ($1, $2, NOW())
                 ON CONFLICT (date) DO UPDATE SET data = $2, updated_at = NOW()`,
                [key, JSON.stringify(rec)]
              );
            }
          }

          // Apply battery_serials
          if (mode === 'replace' && validated.hasSerials) {
            await client.query('DELETE FROM battery_serials');
            for (const [sn, item] of Object.entries(nextSerials)) {
              await client.query(
                `INSERT INTO battery_serials (serial_no, data, updated_at) VALUES ($1, $2, NOW())`,
                [sn, JSON.stringify(item)]
              );
            }
          } else if (validated.hasSerials) {
            for (const [sn, item] of Object.entries(validated.serials)) {
              await client.query(
                `INSERT INTO battery_serials (serial_no, data, updated_at)
                 VALUES ($1, $2, NOW())
                 ON CONFLICT (serial_no) DO UPDATE SET data = $2, updated_at = NOW()`,
                [sn, JSON.stringify(item)]
              );
            }
          }

          // Apply ALL present battery_metadata collections (including charger_boxes & charger_box_transactions)
          // Excluded credentials/config keys are NEVER deleted or overwritten.
          for (const [metaKey, { value }] of nextMeta.entries()) {
            const upRes = await client.query(
              `INSERT INTO battery_metadata (key, data, updated_at)
               VALUES ($1, $2, NOW())
               ON CONFLICT (key) DO UPDATE SET data = $2, updated_at = NOW()
               RETURNING key`,
              [metaKey, JSON.stringify(value)]
            );
            if ((upRes.rowCount || 0) < 1) {
              throw createHttpError(`PostgreSQL metadata restore failed for key "${metaKey}"`, 500);
            }
          }

          // Post-restore verification INSIDE the same transaction BEFORE COMMIT
          const postRecords: Record<string, any> = {};
          const postRecRows = await client.query('SELECT date, data FROM stock_records');
          for (const row of postRecRows.rows) {
            if (row?.date) postRecords[row.date] = parsePgJsonData(row.data);
          }

          const postSerials: Record<string, any> = {};
          const postSerRows = await client.query('SELECT serial_no, data FROM battery_serials');
          for (const row of postSerRows.rows) {
            if (row?.serial_no) postSerials[row.serial_no] = parsePgJsonData(row.data);
          }

          const postMeta = new Map<string, any>();
          const postMetaRows = await client.query(
            'SELECT key, data FROM battery_metadata WHERE key = ANY($1::text[])',
            [allMetaKeys]
          );
          for (const row of postMetaRows.rows) {
            if (row?.key) postMeta.set(row.key, parsePgJsonData(row.data));
          }

          const verifiedCounts = verifyAllCollections(
            nextRecords,
            nextSerials,
            nextMeta,
            postRecords,
            postSerials,
            postMeta
          );

          if (restoreTestAdapters.postRestoreVerifyHook) {
            await restoreTestAdapters.postRestoreVerifyHook();
          }
          if (restoreTestAdapters.beforeCommitHook) {
            await restoreTestAdapters.beforeCommitHook();
          }

          // Schedule local file mirror strictly AFTER the PostgreSQL transaction commits
          postCommitMirrorFn = () => {
            mirrorToLocalFile((local) => {
              local.records = nextRecords;
              local.serials = nextSerials;
              for (const { spec, value } of nextMeta.values()) {
                (local as any)[spec.stateField] = value;
              }
            });
          };

          return {
            success: true,
            dryRun: false,
            mode,
            atomicity: 'postgresql_transaction' as const,
            restoredRecords: validated.preview.records,
            restoredSerials: validated.preview.serials,
            safetyBackupCreated: true,
            safetyBackupVerified: true,
            safetyBackupPath,
            safetyBackupSha256: safetySha256,
            preview: validated.preview,
            verifiedCounts,
            timestamp: new Date().toISOString(),
          };
        } catch (pgErr) {
          activeTx.aborted = true;
          throw pgErr;
        }
      }

      // 3B. NON-POSTGRESQL FALLBACK (Supabase REST / Local JSON)
      // Explicitly NOT cross-instance atomic; uses staged recovery / compensating rollback.
      const preState = preRestoreSnap.state;
      const existingRecords = isPlainObject(preState.records) ? preState.records : {};
      const existingSerials = isPlainObject(preState.serials) ? preState.serials : {};
      const existingMeta = new Map<string, any>();
      for (const spec of RESTORE_METADATA_SPECS) {
        if (preState[spec.stateField] !== undefined) {
          existingMeta.set(spec.metaKey, preState[spec.stateField]);
        }
      }

      const { nextRecords, nextSerials, nextMeta } = buildMergedState(
        existingRecords,
        existingSerials,
        existingMeta
      );

      // Local JSON file mode: reuse strictly preflight-validated state, then perform atomic
      // temp-file + fsync + close + rename + dir-fsync + strict post-rename read-back verification.
      // Never swallows write errors and never silently initializes an empty database on failure.
      if (isLocalJsonMode && preflightLocal) {
        const targetPath = preflightLocal.targetPath;
        const fsOps = localFsOps;
        const previousRawBytes = preflightLocal.previousRawBytes;
        const previousLocal = preflightLocal.previousLocal;

        const nextLocal: DatabaseState = {
          ...structuredClone(previousLocal),
          records: nextRecords,
          serials: nextSerials,
        };
        for (const { spec, value } of nextMeta.values()) {
          (nextLocal as any)[spec.stateField] = value;
        }
        // Explicitly preserve excluded auth/config fields from the prior local file
        if (previousLocal.adminCredentials !== undefined) {
          nextLocal.adminCredentials = previousLocal.adminCredentials;
        }
        if (previousLocal.branchCredentials !== undefined) {
          nextLocal.branchCredentials = previousLocal.branchCredentials;
        }
        if (previousLocal.sessionSecrets !== undefined) {
          nextLocal.sessionSecrets = previousLocal.sessionSecrets;
        }
        if (previousLocal.resetEpoch !== undefined) {
          nextLocal.resetEpoch = previousLocal.resetEpoch;
        }
        if (previousLocal.resetDateIST !== undefined) {
          nextLocal.resetDateIST = previousLocal.resetDateIST;
        }
        if ((previousLocal as any).backupMeta !== undefined) {
          (nextLocal as any).backupMeta = (previousLocal as any).backupMeta;
        }
        if ((previousLocal as any).backupScheduleMeta !== undefined) {
          (nextLocal as any).backupScheduleMeta = (previousLocal as any).backupScheduleMeta;
        }
        if ((previousLocal as any).sessionSigningSecrets !== undefined) {
          (nextLocal as any).sessionSigningSecrets = (previousLocal as any).sessionSigningSecrets;
        }
        if (previousLocal.revokedAdminTokens !== undefined) {
          nextLocal.revokedAdminTokens = previousLocal.revokedAdminTokens;
        }
        if (previousLocal.apiRateLimits !== undefined) {
          nextLocal.apiRateLimits = previousLocal.apiRateLimits;
        }

        // Serialize complete next state BEFORE touching disk or creating any temp file
        let serializedNext: string;
        try {
          serializedNext = JSON.stringify(nextLocal, null, 2);
        } catch (serErr: any) {
          throw createHttpError(
            `Restore aborted: failed to serialize restored local database state (${serErr?.message || serErr})`,
            500
          );
        }

        try {
          writeJsonFileAtomically(targetPath, serializedNext, fsOps);
        } catch (writeErr: any) {
          throw createHttpError(
            `Local atomic database restore failed; original database file was left untouched (${writeErr?.message || writeErr})`,
            503
          );
        }

        // Strict post-rename read-back verification (never calls readLocalFile(), so it cannot auto-reset to empty).
        let verifiedCounts: RestoreVerifiedCounts;
        try {
          const { parsed: afterLocal } = readLocalFileStrict(targetPath, fsOps);
          const afterMeta = new Map<string, any>();
          for (const spec of RESTORE_METADATA_SPECS) {
            if ((afterLocal as any)[spec.stateField] !== undefined) {
              afterMeta.set(spec.metaKey, (afterLocal as any)[spec.stateField]);
            }
          }
          verifiedCounts = verifyAllCollections(
            nextRecords,
            nextSerials,
            nextMeta,
            isPlainObject(afterLocal.records) ? afterLocal.records : {},
            isPlainObject(afterLocal.serials) ? afterLocal.serials : {},
            afterMeta
          );
          // Verify excluded credential/config fields remained intact
          for (const field of ['adminCredentials', 'branchCredentials', 'sessionSecrets', 'sessionSigningSecrets', 'backupMeta', 'backupScheduleMeta', 'resetEpoch', 'resetDateIST', 'revokedAdminTokens', 'apiRateLimits'] as const) {
            if (
              (previousLocal as any)[field] !== undefined &&
              JSON.stringify((afterLocal as any)[field]) !== JSON.stringify((previousLocal as any)[field])
            ) {
              throw createHttpError(
                `Post-restore verification failed: protected field "${field}" changed unexpectedly`,
                500
              );
            }
          }
          if (restoreTestAdapters.postRestoreVerifyHook) {
            await restoreTestAdapters.postRestoreVerifyHook();
          }
        } catch (verifyErr: any) {
          // Real post-rename rollback using preserved pre-restore bytes, verified by read-back.
          // If no active file existed before restore (legacy or first-time init), remove the invalid new active file
          // so the legacy file (or clean missing state) remains authoritative.
          let rollbackNote = 'No prior active local database file existed before restore.';
          if (previousRawBytes !== null) {
            try {
              writeJsonFileAtomically(targetPath, previousRawBytes.toString('utf-8'), fsOps);
              const readBackRaw = Buffer.from(fsOps.readFileSync(targetPath));
              if (!readBackRaw.equals(previousRawBytes)) {
                throw new Error('rolled-back file bytes did not match pre-restore snapshot');
              }
              rollbackNote = 'Original database file was atomically restored and byte-verified from pre-restore state.';
            } catch (rbErr: any) {
              rollbackNote = `CRITICAL: Automatic post-rename rollback failed (${rbErr?.message || rbErr}). Recover from verified pre-restore safety backup (sha256: ${safetySha256}).`;
            }
          } else {
            try {
              if (fsOps.existsSync(targetPath)) {
                fsOps.unlinkSync(targetPath);
              }
              rollbackNote = preflightLocal.isLegacy
                ? 'Removed invalid newly created active database file; original legacy database file remains untouched.'
                : 'Removed invalid newly created database file; no prior file existed.';
            } catch (unlinkErr: any) {
              rollbackNote = `CRITICAL: Could not remove invalid newly created database file (${unlinkErr?.message || unlinkErr}). Recover from verified pre-restore safety backup (sha256: ${safetySha256}).`;
            }
          }
          throw createHttpError(
            `Local restore post-rename verification failed (${verifyErr?.message || verifyErr}). ${rollbackNote}`,
            500
          );
        }

        return {
          success: true,
          dryRun: false,
          mode,
          atomicity: 'best_effort_non_transactional' as const,
          restoredRecords: validated.preview.records,
          restoredSerials: validated.preview.serials,
          safetyBackupCreated: true,
          safetyBackupVerified: true,
          safetyBackupPath,
          safetyBackupSha256: safetySha256,
          preview: validated.preview,
          verifiedCounts,
          timestamp: new Date().toISOString(),
        };
      }

      // Supabase REST path: single PostgreSQL transaction via public.rpc_restore_full_snapshot
      if (!isSupabaseReady || !supabaseClient) {
        throw createHttpError('Supabase client is unavailable for non-local database restore', 503);
      }
      if (typeof (supabaseClient as any).rpc !== 'function') {
        throw createHttpError(
          'Atomic Supabase restore RPC (rpc_restore_full_snapshot) is unavailable on this client. Apply migration 20261227030000_atomic_maintenance_and_individual_reconciliation_rpc.sql before restoring.',
          503
        );
      }

      const restoreRpcPayload = {
        mode,
        hasSerials: validated.hasSerials,
        safetyBackupSha256: safetySha256,
        stockRecords: Object.entries(mode === 'replace' ? nextRecords : validated.records).map(
          ([date, data]) => ({ date, data })
        ),
        batterySerials: validated.hasSerials
          ? Object.entries(mode === 'replace' ? nextSerials : validated.serials).map(
              ([serialNo, data]) => ({ serialNo, data })
            )
          : [],
        metadataEntries: Array.from(nextMeta.entries()).map(([key, { value }]) => ({
          key,
          data: value,
        })),
        expectedStockCount: Object.keys(nextRecords).length,
        expectedSerialCount: validated.hasSerials ? Object.keys(nextSerials).length : undefined,
        tombstones: [],
      };

      const { data: restoreRpcData, error: restoreRpcErr } = await (supabaseClient as any).rpc(
        'rpc_restore_full_snapshot',
        { p_payload: restoreRpcPayload }
      );

      if (restoreRpcErr) {
        const code = String(restoreRpcErr.code || '');
        const msg = String(restoreRpcErr.message || '');
        const detail = String(restoreRpcErr.details || restoreRpcErr.detail || '');
        if (
          code === '42883' ||
          code === 'PGRST202' ||
          /could not find the function|function .*rpc_restore_full_snapshot.* does not exist/i.test(msg)
        ) {
          throw createHttpError(
            'Atomic Supabase restore RPC (rpc_restore_full_snapshot) is missing. Apply migration 20261227030000_atomic_maintenance_and_individual_reconciliation_rpc.sql before restoring.',
            503
          );
        }
        if (code === '40001' || /CONFLICT|MAINTENANCE_LOCK_ACTIVE/i.test(detail + msg)) {
          throw new ConcurrentWriteConflictError(
            'system:full_restore',
            'Database restore conflict or concurrent maintenance lock active. Refresh and retry.'
          );
        }
        throw createHttpError(
          `Restore failed and rolled back cleanly in PostgreSQL: ${sanitizeDbErrorMessage(restoreRpcErr) || msg || 'unknown error'}`,
          503
        );
      }

      if (!restoreRpcData || (restoreRpcData as any).ok !== true) {
        throw createHttpError(
          'Atomic Supabase restore RPC did not confirm commit. Restore was rolled back.',
          503
        );
      }

      const [postRecRows, postSerRows, postMetaRows] = await Promise.all([
        fetchAllSupabaseRows<{ date: string; data: any }>('stock_records', 'date, data'),
        fetchAllSupabaseRows<{ serial_no: string; data: any }>('battery_serials', 'serial_no, data'),
        fetchAllSupabaseRows<{ key: string; data: any }>('battery_metadata', 'key, data'),
      ]);
      const postRecords: Record<string, any> = {};
      for (const row of postRecRows) {
        if (row?.date) postRecords[row.date] = row.data;
      }
      const postSerials: Record<string, any> = {};
      for (const row of postSerRows) {
        if (row?.serial_no) postSerials[row.serial_no] = row.data;
      }
      const postMeta = new Map<string, any>();
      for (const row of postMetaRows) {
        if (row?.key) postMeta.set(row.key, row.data);
      }
      const verifiedCounts = verifyAllCollections(
        nextRecords,
        nextSerials,
        nextMeta,
        postRecords,
        postSerials,
        postMeta
      );

      if (restoreTestAdapters.postRestoreVerifyHook) {
        await restoreTestAdapters.postRestoreVerifyHook();
      }

      postCommitMirrorFn = () => {
        mirrorToLocalFile((local) => {
          local.records = nextRecords;
          local.serials = nextSerials;
          for (const { spec, value } of nextMeta.values()) {
            (local as any)[spec.stateField] = value;
          }
        });
      };

      return {
        success: true,
        dryRun: false,
        mode,
        atomicity: 'postgresql_transaction' as const,
        restoredRecords: validated.preview.records,
        restoredSerials: validated.preview.serials,
        safetyBackupCreated: true,
        safetyBackupVerified: true,
        safetyBackupPath,
        safetyBackupSha256: safetySha256,
        preview: validated.preview,
        verifiedCounts,
        timestamp: new Date().toISOString(),
      };
    } finally {
      if (releaseNonPgBarrier) {
        nonPgRestoreBarrier = null;
        releaseNonPgBarrier();
      }
    }
  });

  if (postCommitMirrorFn) {
    (postCommitMirrorFn as () => void)();
  }

  return result;
}

function getSerialLatestActivityTs(item?: BatterySerialItem | null): number {
  if (!item) return 0;
  let maxTs = Math.max(
    parseTs(item.inwardDate ? toIsoDateServer(item.inwardDate) : ''),
    parseTs(item.outwardDate ? toIsoDateServer(item.outwardDate) : '')
  );
  if (Array.isArray(item.history)) {
    for (const evt of item.history) {
      if (!evt) continue;
      maxTs = Math.max(
        maxTs,
        parseTs(evt.timestamp),
        parseTs(evt.date ? toIsoDateServer(evt.date) : '')
      );
    }
  }
  return maxTs;
}

export async function backupPermanentCodebase(
  records?: Record<string, DayRecord>,
  serials?: Record<string, BatterySerialItem>
): Promise<{
  success: boolean;
  persistedToRemote: boolean;
  timestamp: string;
  recordCount: number;
  serialCount: number;
}> {
  await assertRemoteDbReadyIfConfigured();

  const existingServerRecords = await getAllRecords();
  const existingSerials = await getAllSerials();
  const mergedRecords: Record<string, DayRecord> = { ...existingServerRecords };
  const mergedSerials: Record<string, BatterySerialItem> = { ...existingSerials };

  const recordDeltas: Array<{
    key: string;
    expectedExists: boolean;
    expectedData: DayRecord | null;
    data: DayRecord;
  }> = [];

  if (records && Object.keys(records).length > 0) {
    for (const [key, incoming] of Object.entries(records)) {
      if (!incoming || !incoming.date) continue;
      const normalizedKey = getBatteryRecordKey(incoming.branchId, incoming.date) || key;
      const candidate: DayRecord = {
        ...incoming,
        branchId: incoming.branchId || DEFAULT_BRANCH_ID,
      };
      const current = mergedRecords[normalizedKey];
      if (!current) {
        mergedRecords[normalizedKey] = candidate;
        recordDeltas.push({
          key: normalizedKey,
          expectedExists: false,
          expectedData: null,
          data: candidate,
        });
      } else {
        const currentTs = parseTs(current.lastModified);
        const incomingTs = parseTs(candidate.lastModified);
        if (incomingTs > currentTs && computeCanonicalHash(candidate) !== computeCanonicalHash(current)) {
          mergedRecords[normalizedKey] = candidate;
          recordDeltas.push({
            key: normalizedKey,
            expectedExists: true,
            expectedData: deepCloneJson(current),
            data: candidate,
          });
        }
      }
    }
  }

  const serialDeltas: Array<{
    serialNo: string;
    expectedExists: boolean;
    expectedData: BatterySerialItem | null;
    data: BatterySerialItem;
  }> = [];

  if (serials && Object.keys(serials).length > 0) {
    for (const item of Object.values(serials)) {
      if (!item || !item.serialNo) continue;
      const current = mergedSerials[item.serialNo];
      if (!current) {
        mergedSerials[item.serialNo] = item;
        serialDeltas.push({
          serialNo: item.serialNo,
          expectedExists: false,
          expectedData: null,
          data: item,
        });
      } else if (computeCanonicalHash(item) !== computeCanonicalHash(current)) {
        const currentTs = getSerialLatestActivityTs(current);
        const incomingTs = getSerialLatestActivityTs(item);
        const currentHistLen = Array.isArray(current.history) ? current.history.length : 0;
        const incomingHistLen = Array.isArray(item.history) ? item.history.length : 0;
        const strictlyNewer =
          incomingTs > currentTs || (incomingTs === currentTs && incomingHistLen > currentHistLen);
        if (strictlyNewer) {
          mergedSerials[item.serialNo] = item;
          serialDeltas.push({
            serialNo: item.serialNo,
            expectedExists: true,
            expectedData: deepCloneJson(current),
            data: item,
          });
        }
      }
    }
  }

  const hasRemoteDeltas = recordDeltas.length > 0 || serialDeltas.length > 0;
  let persistedToRemote = isRemoteDbConfigured();

  // Read-only fast path: zero writes to live inventory tables when no strictly newer deltas exist.
  if (hasRemoteDeltas) {
    const lockKeys = [
      ...recordDeltas.map((d) => `record:${d.key}`),
      ...(serialDeltas.length > 0 ? ['serials:bulk'] : []),
    ];
    await withOrderedDbKeyLocks(lockKeys, async () => {
      if (isPostgresConnected && pgPool) {
        try {
          const activeTx = pgTxStorage.getStore();
          if (activeTx) {
            await ensurePgSharedMaintenanceLock(activeTx.client, activeTx, 'backupPermanentCodebase');
          }
          for (const d of recordDeltas) {
            if (d.expectedExists) {
              const res = await pgQueryWithRetry(
                `UPDATE stock_records
                 SET data = $2, updated_at = NOW()
                 WHERE date = $1 AND data IS NOT DISTINCT FROM $3::jsonb
                 RETURNING date`,
                [d.key, JSON.stringify(d.data), JSON.stringify(d.expectedData)]
              );
              if ((res.rowCount || 0) !== 1) {
                throw new ConcurrentWriteConflictError(
                  `stock_records:${d.key}`,
                  `Stale backup snapshot rejected for stock record "${d.key}".`
                );
              }
            } else {
              const res = await pgQueryWithRetry(
                `INSERT INTO stock_records (date, data, updated_at)
                 VALUES ($1, $2, NOW())
                 ON CONFLICT (date) DO NOTHING
                 RETURNING date`,
                [d.key, JSON.stringify(d.data)]
              );
              if ((res.rowCount || 0) !== 1) {
                throw new ConcurrentWriteConflictError(
                  `stock_records:${d.key}`,
                  `Competing writer inserted stock record "${d.key}" concurrently.`
                );
              }
            }
          }
          for (const s of serialDeltas) {
            if (s.expectedExists) {
              const res = await pgQueryWithRetry(
                `UPDATE battery_serials
                 SET data = $2, updated_at = NOW()
                 WHERE serial_no = $1 AND data IS NOT DISTINCT FROM $3::jsonb
                 RETURNING serial_no`,
                [s.serialNo, JSON.stringify(s.data), JSON.stringify(s.expectedData)]
              );
              if ((res.rowCount || 0) !== 1) {
                throw new ConcurrentWriteConflictError(
                  `battery_serials:${s.serialNo}`,
                  `Stale backup snapshot rejected for battery serial "${s.serialNo}".`
                );
              }
            } else {
              const res = await pgQueryWithRetry(
                `INSERT INTO battery_serials (serial_no, data, updated_at)
                 VALUES ($1, $2, NOW())
                 ON CONFLICT (serial_no) DO NOTHING
                 RETURNING serial_no`,
                [s.serialNo, JSON.stringify(s.data)]
              );
              if ((res.rowCount || 0) !== 1) {
                throw new ConcurrentWriteConflictError(
                  `battery_serials:${s.serialNo}`,
                  `Competing writer inserted battery serial "${s.serialNo}" concurrently.`
                );
              }
            }
          }
          persistedToRemote = true;
          lastVerifiedAt = new Date().toISOString();
          supabaseLastError = '';
        } catch (e: any) {
          if (e instanceof ConcurrentWriteConflictError) {
            throw e;
          }
          const msg = markRemoteDbFailure('postgresql', e);
          throw new RemoteDbUnavailableError(`PostgreSQL permanent backup failed: ${msg}`);
        }
      } else if (isSupabaseReady && supabaseClient) {
        try {
          for (const d of recordDeltas) {
            if (process.env.NODE_ENV !== 'production' && reconciliationTestAdapters.beforeRestWrite) {
              await reconciliationTestAdapters.beforeRestWrite({
                table: 'stock_records',
                key: d.key,
                expectedExists: d.expectedExists,
              });
            }
            await callSupabaseConditionalWriteRpc(
              'rpc_conditional_write_stock_record',
              {
                p_date: d.key,
                p_expected_exists: d.expectedExists,
                p_expected_data: d.expectedData,
                p_data: d.data,
              },
              `stock_records:${d.key}`
            );
          }
          if (serialDeltas.length > 0) {
            if (process.env.NODE_ENV !== 'production' && reconciliationTestAdapters.beforeRestWrite) {
              await reconciliationTestAdapters.beforeRestWrite({
                table: 'battery_serials',
                key: serialDeltas.map((x) => x.serialNo).join(','),
                expectedExists: serialDeltas.some((x) => x.expectedExists),
              });
            }
            await callSupabaseConditionalWriteRpc(
              'rpc_conditional_bulk_write_battery_serials',
              { p_items: serialDeltas },
              `battery_serials:backup_delta(${serialDeltas.length})`
            );
          }
          persistedToRemote = true;
          lastVerifiedAt = new Date().toISOString();
          supabaseLastError = '';
        } catch (e: any) {
          if (e instanceof ConcurrentWriteConflictError) {
            throw e;
          }
          const msg = markRemoteDbFailure('supabase', e);
          throw new RemoteDbUnavailableError(`Supabase permanent backup failed: ${msg}`);
        }
      }
    });
  } else if (isRemoteDbConfigured()) {
    lastVerifiedAt = new Date().toISOString();
  }

  if (!isStrictRemoteRequired()) {
    const local = readLocalFile();
    local.records = mergedRecords;
    local.serials = mergedSerials;
    local.logs.unshift({
      action: 'PERMANENT_CODEBASE_BACKUP',
      timestamp: new Date().toISOString(),
      details: hasRemoteDeltas
        ? 'Permanent stock and serial delta snapshot flushed to local cache'
        : 'Read-only codebase backup snapshot verified against local cache',
    });
    if (local.logs.length > 200) local.logs = local.logs.slice(0, 200);
    writeLocalFile(local);
  }

  return {
    success: true,
    persistedToRemote,
    timestamp: new Date().toISOString(),
    recordCount: Object.keys(mergedRecords).length,
    serialCount: Object.keys(mergedSerials).length,
  };
}

// =========================================================================
// Inter-Branch Stock Transfer & Receive Goods Notification DBMS Functions
// =========================================================================

function transferItemNeedsDetailHydration(
  item: BranchTransferItem,
  category: StockCategoryId,
  checkLot = false
): boolean {
  const serialCount = Array.isArray(item.serialNos) ? item.serialNos.length : 0;
  if (serialCount === 0) return false;
  const details = Array.isArray(item.serialDetails) ? item.serialDetails : [];
  if (details.length < serialCount) return true;
  if (category === 'vehicle') {
    return details.some(
      (d) => !d?.chassisNo || !d?.motorNo || !d?.controllerNo || (checkLot && !d?.containerLotNo)
    );
  }
  if (checkLot && (category === 'chassis' || category === 'motor' || category === 'controller')) {
    return details.some((d) => !d?.containerLotNo);
  }
  return false;
}

async function hydrateBranchTransfersListServer(
  transfers: BranchTransfer[],
  onlyPending = true
): Promise<BranchTransfer[]> {
  if (!Array.isArray(transfers) || transfers.length === 0) return transfers;

  const neededCats = new Set<StockCategoryId>();
  transfers.forEach((trf) => {
    if (!trf || !Array.isArray(trf.items)) return;
    if (onlyPending && trf.status === 'received') return;
    const cat: StockCategoryId = ALL_FACTORY_CATEGORIES.includes(trf.category as StockCategoryId)
      ? (trf.category as StockCategoryId)
      : 'battery';
    if (trf.items.some((it) => transferItemNeedsDetailHydration(it, cat, !onlyPending))) {
      neededCats.add(cat);
    }
  });

  if (neededCats.size === 0) return transfers;

  const catLookup = new Map<StockCategoryId, Map<string, BatterySerialItem>>();
  let mfgByKey = new Map<string, ManufacturingRecord>();

  try {
    await Promise.all(
      Array.from(neededCats).map(async (cat) => {
        const rawMap: Record<string, BatterySerialItem> =
          cat === 'battery'
            ? await getAllSerials().catch((): Record<string, BatterySerialItem> => ({}))
            : cat === 'charger'
            ? await getAllChargerSerials().catch((): Record<string, BatterySerialItem> => ({}))
            : cat === 'vehicle'
            ? await getAllVehicleSerials().catch((): Record<string, BatterySerialItem> => ({}))
            : await getAllComponentSerials(cat as FactoryComponentCategoryId).catch(
                (): Record<string, BatterySerialItem> => ({})
              );
        const lookup = new Map<string, BatterySerialItem>();
        Object.entries(rawMap || {}).forEach(([k, v]) => {
          if (!v) return;
          const sn = (v.serialNo || k).trim().toUpperCase();
          if (sn && !lookup.has(sn)) lookup.set(sn, v);
          if (v.chassisNo) {
            const ch = v.chassisNo.trim().toUpperCase();
            if (ch && !lookup.has(ch)) lookup.set(ch, v);
          }
        });
        catLookup.set(cat, lookup);
      })
    );

    if (neededCats.has('vehicle')) {
      const logs: Record<string, ManufacturingRecord> = await getAllManufacturingLogs().catch(
        (): Record<string, ManufacturingRecord> => ({})
      );
      const map = new Map<string, ManufacturingRecord>();
      Object.values(logs || {}).forEach((m) => {
        if (!m) return;
        if (m.vehicleSerialNo) map.set(m.vehicleSerialNo.trim().toUpperCase(), m);
        if (m.chassisNo) map.set(m.chassisNo.trim().toUpperCase(), m);
      });
      mfgByKey = map;
    }
  } catch {
    return transfers;
  }

  return transfers.map((trf) => {
    if (!trf || !Array.isArray(trf.items)) return trf;
    if (onlyPending && trf.status === 'received') return trf;
    const cat: StockCategoryId = ALL_FACTORY_CATEGORIES.includes(trf.category as StockCategoryId)
      ? (trf.category as StockCategoryId)
      : 'battery';
    const lookup = catLookup.get(cat);
    if (!lookup) return trf;

    const hydratedItems = trf.items.map((item) => {
      const existingDetails = Array.isArray(item.serialDetails) ? item.serialDetails : [];
      const detailMap = new Map<string, BranchTransferSerialDetail>();
      existingDetails.forEach((d) => {
        if (!d?.serialNo) return;
        const clean = d.serialNo.trim().toUpperCase();
        detailMap.set(clean, {
          serialNo: clean,
          ...(d.chassisNo ? { chassisNo: d.chassisNo.trim().toUpperCase() } : {}),
          ...(d.motorNo ? { motorNo: d.motorNo.trim().toUpperCase() } : {}),
          ...(d.controllerNo ? { controllerNo: d.controllerNo.trim().toUpperCase() } : {}),
          ...(d.batchNo ? { batchNo: d.batchNo.trim() } : {}),
          ...(d.containerLotNo ? { containerLotNo: d.containerLotNo.trim().toUpperCase() } : {}),
          ...(d.chassisLotNo ? { chassisLotNo: d.chassisLotNo.trim().toUpperCase() } : {}),
          ...(d.motorLotNo ? { motorLotNo: d.motorLotNo.trim().toUpperCase() } : {}),
          ...(d.controllerLotNo ? { controllerLotNo: d.controllerLotNo.trim().toUpperCase() } : {}),
        });
      });

      const mergedSerialNos = Array.from(
        new Set([
          ...(Array.isArray(item.serialNos) ? item.serialNos : []),
          ...existingDetails.map((d) => d?.serialNo || ''),
        ].map((s) => String(s || '').trim().toUpperCase()).filter(Boolean))
      );

      if (mergedSerialNos.length === 0) return item;

      const nextDetails: BranchTransferSerialDetail[] = mergedSerialNos.map((sn) => {
        const clientDet = detailMap.get(sn);
        const ser = lookup.get(sn) || (clientDet?.chassisNo ? lookup.get(clientDet.chassisNo) : undefined);
        const mfg = cat === 'vehicle' ? mfgByKey.get(sn) || (clientDet?.chassisNo ? mfgByKey.get(clientDet.chassisNo) : undefined) : undefined;
        const chassisNo = clientDet?.chassisNo || ser?.chassisNo || mfg?.chassisNo || (cat === 'vehicle' ? sn : undefined);
        const motorNo = clientDet?.motorNo || ser?.motorNo || mfg?.motorNo;
        const controllerNo = clientDet?.controllerNo || ser?.controllerNo || mfg?.controllerNo;
        const batchNo = clientDet?.batchNo || ser?.batchNo || mfg?.colour || item.batchNo;
        const containerLotNo = clientDet?.containerLotNo || ser?.containerLotNo || mfg?.containerLotNo;
        const chassisLotNo = clientDet?.chassisLotNo || ser?.chassisLotNo || mfg?.chassisLotNo;
        const motorLotNo = clientDet?.motorLotNo || ser?.motorLotNo || mfg?.motorLotNo;
        const controllerLotNo = clientDet?.controllerLotNo || ser?.controllerLotNo || mfg?.controllerLotNo;
        return {
          serialNo: sn,
          ...(chassisNo ? { chassisNo } : {}),
          ...(motorNo ? { motorNo } : {}),
          ...(controllerNo ? { controllerNo } : {}),
          ...(batchNo ? { batchNo } : {}),
          ...(containerLotNo ? { containerLotNo } : {}),
          ...(chassisLotNo ? { chassisLotNo } : {}),
          ...(motorLotNo ? { motorLotNo } : {}),
          ...(controllerLotNo ? { controllerLotNo } : {}),
        };
      });

      return {
        ...item,
        serialNos: mergedSerialNos,
        serialDetails: nextDetails,
      };
    });

    return {
      ...trf,
      items: hydratedItems,
    };
  });
}

async function readRawBranchTransfers(): Promise<BranchTransfer[]> {
  await assertRemoteDbReadyIfConfigured();

  if (isPostgresConnected && pgPool) {
    const res = await pgQueryWithRetry("SELECT data FROM battery_metadata WHERE key = 'branch_transfers'");
    recordSupabaseMetaReadSnapshot('branch_transfers', res.rows.length > 0, res.rows[0]?.data);
    if (res.rows.length > 0 && res.rows[0].data) {
      const parsed = typeof res.rows[0].data === 'string' ? JSON.parse(res.rows[0].data) : res.rows[0].data;
      return Array.isArray(parsed) ? parsed : [];
    }
    return [];
  }

  if (isSupabaseReady && supabaseClient) {
    const { data, error } = await supabaseClient
      .from('battery_metadata')
      .select('data')
      .eq('key', 'branch_transfers')
      .maybeSingle();
    if (error) {
      console.error('[DBMS] Supabase getBranchTransfers error:', error.message);
      throw new Error(error.message || 'Supabase getBranchTransfers failed');
    }
    recordSupabaseMetaReadSnapshot('branch_transfers', Boolean(data?.data), data?.data);
    if (!data?.data) return [];
    const parsed = typeof data.data === 'string' ? JSON.parse(data.data) : data.data;
    return Array.isArray(parsed) ? parsed : [];
  }

  const local = readLocalFile();
  return Array.isArray(local.branchTransfers) ? local.branchTransfers : [];
}

export async function getBranchTransfers(): Promise<BranchTransfer[]> {
  const raw = await readRawBranchTransfers();
  return hydrateBranchTransfersListServer(raw, true);
}

async function saveBranchTransfersList(
  transfers: BranchTransfer[],
  options?: { strictErrors?: boolean; deferBackup?: boolean; expected?: SupabaseExpectedSnapshot }
): Promise<{ transfers: BranchTransfer[]; persistedToRemote: boolean; remoteError?: string }> {
  const res = await writeMetadataValue('branch_transfers', transfers, 'saveTransfers', options);
  if (options?.strictErrors && isRemoteDbConfigured() && !res.persistedToRemote) {
    throw new Error(res.remoteError || 'Failed to persist branch_transfers');
  }
  if (!isStrictRemoteRequired() || res.persistedToRemote) {
    if (options?.strictErrors && !isRemoteDbConfigured()) {
      const local = readLocalFileStrictForReconciliation();
      local.branchTransfers = transfers;
      writeJsonFileAtomically(getActiveDataFile(), JSON.stringify(local, null, 2));
    } else {
      mirrorToLocalFile((local) => {
        local.branchTransfers = transfers;
      });
    }
  }
  return { transfers, persistedToRemote: res.persistedToRemote, remoteError: res.remoteError };
}

export async function createBranchTransfer(
  input: {
    clientTransferId?: string;
    fromBranchId: string;
    toBranchId: string;
    date: string;
    category?: StockCategoryId;
    items: Array<{
      modelId: string;
      modelName: string;
      quantity: number;
      batchNo?: string;
      serialNos?: string[];
      serialDetails?: BranchTransferSerialDetail[];
      notes?: string;
    }>;
    partner?: string;
    notes?: string;
    createdBy?: string;
  },
  actorLoginId?: string
): Promise<{ created: BranchTransfer; transfers: BranchTransfer[]; persistedToRemote: boolean; remoteError?: string }> {
  const fromBranchId = String(input.fromBranchId || '').trim();
  const toBranchId = String(input.toBranchId || '').trim();
  const date = String(input.date || '').trim();
  const cleanActor = actorLoginId ? String(actorLoginId).trim().toLowerCase() : '';

  if (!fromBranchId || !toBranchId || !date) {
    throw new Error('fromBranchId, toBranchId, and date are required');
  }
  if (fromBranchId === toBranchId) {
    throw new Error('Source and destination branches must be different');
  }
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new Error('At least one transfer item is required');
  }

  const transferCategory: StockCategoryId = ALL_FACTORY_CATEGORIES.includes(
    input.category as StockCategoryId
  )
    ? (input.category as StockCategoryId)
    : 'battery';
  const transferLockKeys =
    transferCategory === 'charger'
      ? ['meta:branch_transfers', 'meta:charger_serials']
      : ['meta:branch_transfers'];

  return withOrderedDbKeyLocks(transferLockKeys, async () => {
    await assertRemoteDbReadyIfConfigured();
    const existing = await readRawBranchTransfers();

    const clientTransferId =
      typeof input.clientTransferId === 'string' && input.clientTransferId.trim()
        ? input.clientTransferId.trim()
        : '';
    if (clientTransferId) {
      const duplicate = existing.find((t) => t.id === clientTransferId);
      if (duplicate) {
        const [hydratedDup] = await hydrateBranchTransfersListServer([duplicate], false);
        const hydratedExisting = await hydrateBranchTransfersListServer(existing, true);
        return {
          created: hydratedDup,
          transfers: hydratedExisting,
          persistedToRemote: isRemoteDbConfigured(),
        };
      }
    }

    const categorySerialsMap =
      transferCategory === 'battery'
        ? await getAllSerials()
        : transferCategory === 'charger'
        ? await getAllChargerSerials()
        : transferCategory === 'vehicle'
        ? await getAllVehicleSerials()
        : await getAllComponentSerials(transferCategory as FactoryComponentCategoryId);

    const serialLookup = new Map<string, BatterySerialItem>();
    Object.entries(categorySerialsMap || {}).forEach(([k, v]) => {
      if (!v) return;
      const sn = (v.serialNo || k || '').trim().toUpperCase();
      if (sn && !serialLookup.has(sn)) serialLookup.set(sn, v);
      if (transferCategory === 'vehicle' && v.chassisNo) {
        const ch = v.chassisNo.trim().toUpperCase();
        if (ch && !serialLookup.has(ch)) serialLookup.set(ch, v);
      }
    });

    const pendingTransferSerials = new Set<string>();
    existing.forEach((trf) => {
      if (!trf || !Array.isArray(trf.items)) return;
      const trfCat: StockCategoryId = ALL_FACTORY_CATEGORIES.includes(trf.category as StockCategoryId)
        ? (trf.category as StockCategoryId)
        : 'battery';
      if (trfCat !== transferCategory) return;
      trf.items.forEach((it) => {
        if (!it || it.received || it.discarded) return;
        (it.serialNos || []).forEach((s) => {
          const clean = String(s || '').trim().toUpperCase();
          if (clean) pendingTransferSerials.add(clean);
        });
        (it.serialDetails || []).forEach((d) => {
          const clean = String(d?.serialNo || '').trim().toUpperCase();
          if (clean) pendingTransferSerials.add(clean);
        });
      });
    });

    const fromBranch = BRANCHES.find((b) => b.id === fromBranchId);
    const toBranch = BRANCHES.find((b) => b.id === toBranchId);
    const seenTransferSerials = new Set<string>();

    const normalizedItems: BranchTransferItem[] = input.items.map((item, idx) => {
      const qty = Math.floor(Number(item.quantity));
      if (!item.modelId || !Number.isFinite(qty) || qty <= 0) {
        throw createSerialCapacityError(
          'Each transfer item must have a valid modelId and positive quantity'
        );
      }

      const rawSerialList = [
        ...(Array.isArray(item.serialNos) ? item.serialNos : []),
        ...((Array.isArray(item.serialDetails) ? item.serialDetails : []).map((d) => d?.serialNo || '')),
      ]
        .map((s) => String(s || '').trim().toUpperCase())
        .filter(Boolean);
      const dedupSerials = Array.from(new Set(rawSerialList));

      if (dedupSerials.length !== qty) {
        throw createSerialCapacityError(
          `Strict rule: serial numbers are required for every unit transferred (${
            item.modelName || item.modelId
          }: expected ${qty}, got ${dedupSerials.length}).`
        );
      }

      for (const sn of dedupSerials) {
        if (isSyntheticSerialToken(sn)) {
          throw createSerialCapacityError(
            `Strict rule: synthetic/auto-generated serial "${sn}" cannot be transferred. Please use real serial numbers.`
          );
        }
        if (seenTransferSerials.has(sn)) {
          throw createSerialCapacityError(
            `Duplicate serial number "${sn}" cannot appear twice in the same transfer.`
          );
        }
        seenTransferSerials.add(sn);

        const existingRec = serialLookup.get(sn);
        if (!existingRec) {
          throw createSerialCapacityError(
            `Serial "${sn}" is not registered in stock and cannot be transferred.`
          );
        }
        if (existingRec.status !== 'dispatched') {
          const curBranch = resolveSerialBranchIdServer(existingRec, transferCategory);
          if (curBranch !== fromBranchId) {
            const bName = BRANCHES.find((b) => b.id === curBranch)?.name || curBranch;
            throw createSerialCapacityError(
              `Serial "${sn}" is currently in stock at ${bName}, not ${fromBranch?.name || fromBranchId}.`
            );
          }
        } else {
          const curBranch = resolveSerialBranchIdServer(existingRec, transferCategory);
          if (curBranch !== fromBranchId || existingRec.outwardDate !== date) {
            throw createSerialCapacityError(
              `Serial "${sn}" is already dispatched (out of stock${existingRec.outwardDate ? ` on ${existingRec.outwardDate}` : ''}) and cannot be transferred.`
            );
          }
        }
        if (pendingTransferSerials.has(sn)) {
          throw createSerialCapacityError(
            `Serial "${sn}" is already part of another pending transfer and cannot be sent again.`
          );
        }
      }

      const cleanDetails: BranchTransferSerialDetail[] | undefined = Array.isArray(item.serialDetails)
        ? item.serialDetails
            .filter((d) => d && typeof d.serialNo === 'string' && d.serialNo.trim())
            .map((d) => ({
              serialNo: d.serialNo.trim().toUpperCase(),
              ...(d.chassisNo ? { chassisNo: d.chassisNo.trim().toUpperCase() } : {}),
              ...(d.motorNo ? { motorNo: d.motorNo.trim().toUpperCase() } : {}),
              ...(d.controllerNo ? { controllerNo: d.controllerNo.trim().toUpperCase() } : {}),
              ...(d.batchNo ? { batchNo: d.batchNo.trim() } : {}),
              ...(d.containerLotNo ? { containerLotNo: d.containerLotNo.trim().toUpperCase() } : {}),
              ...(d.chassisLotNo ? { chassisLotNo: d.chassisLotNo.trim().toUpperCase() } : {}),
              ...(d.motorLotNo ? { motorLotNo: d.motorLotNo.trim().toUpperCase() } : {}),
              ...(d.controllerLotNo ? { controllerLotNo: d.controllerLotNo.trim().toUpperCase() } : {}),
            }))
        : undefined;
      return {
        id: `item_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
        modelId: String(item.modelId).trim(),
        modelName: String(item.modelName || item.modelId).trim(),
        quantity: qty,
        batchNo: item.batchNo ? String(item.batchNo).trim() : undefined,
        serialNos: dedupSerials,
        ...(cleanDetails && cleanDetails.length > 0 ? { serialDetails: cleanDetails } : {}),
        notes: item.notes ? String(item.notes).trim() : undefined,
        received: false,
      };
    });

    const rawCreated: BranchTransfer = {
      id: clientTransferId || `trf_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      fromBranchId,
      fromBranchName: fromBranch?.name || fromBranchId,
      toBranchId,
      toBranchName: toBranch?.name || toBranchId,
      date,
      category: transferCategory,
      items: normalizedItems,
      partner: input.partner ? String(input.partner).trim() : undefined,
      notes: input.notes ? String(input.notes).trim() : undefined,
      status: 'pending',
      createdAt: new Date().toISOString(),
      createdBy: cleanActor || input.createdBy || undefined,
    };

    const [created] = await hydrateBranchTransfersListServer([rawCreated], false);
    const updatedList = [created, ...existing];
    const saveRes = await saveBranchTransfersList(updatedList);
    if (!isStrictRemoteRequired() || saveRes.persistedToRemote) {
      await logAudit('CREATE_BRANCH_TRANSFER', {
        transferId: created.id,
        fromBranchId,
        toBranchId,
        date,
        itemCount: normalizedItems.length,
        performedBy: created.createdBy || 'system',
      });
    }

    return {
      created,
      transfers: updatedList,
      persistedToRemote: saveRes.persistedToRemote,
      remoteError: saveRes.remoteError,
    };
  });
}

export async function receiveBranchTransfers(
  selections: Array<{ transferId: string; itemIds?: string[] }>,
  receivedBy?: string,
  actorLoginId?: string,
  receivedItemsMeta?: Array<{
    transferId: string;
    itemId: string;
    quantity?: number;
    serialNos?: string[];
    serialDetails?: BranchTransferSerialDetail[];
  }>,
  options?: { receivingDate?: string }
): Promise<{
  transfers: BranchTransfer[];
  newlyReceived: Array<{ transfer: BranchTransfer; items: BranchTransferItem[] }>;
  alreadyReceived?: boolean;
  boxTransferHandledServerSide?: boolean;
  updatedChargerBoxes?: Record<string, ChargerBox>;
  updatedChargerLedgers?: Record<string, DayRecord>;
  updatedChargerSerials?: Record<string, BatterySerialItem>;
  persistedToRemote: boolean;
  remoteError?: string;
}> {
  if (!Array.isArray(selections) || selections.length === 0) {
    throw new Error('At least one transfer selection is required');
  }

  return withDbKeyLock('meta:branch_transfers', async () => {
    const now = new Date().toISOString();
    const cleanActor = actorLoginId ? String(actorLoginId).trim().toLowerCase() : '';
    const rawExisting = await readRawBranchTransfers();
    const existing = await hydrateBranchTransfersListServer(rawExisting, true);
    const selectionMap = new Map<string, Set<string> | null>();

    for (const sel of selections) {
      if (!sel?.transferId) continue;
      if (Array.isArray(sel.itemIds) && sel.itemIds.length > 0) {
        const prevSet = selectionMap.get(sel.transferId);
        if (prevSet === null) continue;
        const nextSet = prevSet ? new Set(prevSet) : new Set<string>();
        sel.itemIds.forEach((id) => nextSet.add(id));
        selectionMap.set(sel.transferId, nextSet);
      } else {
        selectionMap.set(sel.transferId, null); // null = receive all items in this transfer
      }
    }

    const metaByItemKey = new Map<
      string,
      { quantity?: number; serialNos?: string[]; serialDetails?: BranchTransferSerialDetail[] }
    >();
    (Array.isArray(receivedItemsMeta) ? receivedItemsMeta : []).forEach((m) => {
      if (m?.transferId && m?.itemId) {
        metaByItemKey.set(`${m.transferId}::${m.itemId}`, m);
      }
    });

    // Strict check: full-box charger transfers MUST be accepted completely (no partial acceptance or edited counts)
    const fullBoxTransfersToReceive: BranchTransfer[] = [];
    for (const trf of existing) {
      if (!selectionMap.has(trf.id)) continue;
      if (trf.isFullBoxTransfer) {
        const filter = selectionMap.get(trf.id);
        const pendingItems = (trf.items || []).filter((i) => !i.received);
        if (pendingItems.length > 0) {
          if (filter && pendingItems.some((i) => !filter.has(i.id))) {
            throw createSerialCapacityError(
              `Full-box transfer ${trf.boxCode || trf.id} must be accepted completely. Partial acceptance is not allowed.`
            );
          }
          for (const it of pendingItems) {
            const ov = metaByItemKey.get(`${trf.id}::${it.id}`);
            if (ov) {
              if (ov.quantity !== undefined && Math.floor(Number(ov.quantity)) !== it.quantity) {
                throw createSerialCapacityError(
                  `Full-box transfer ${trf.boxCode || trf.id} requires all ${it.quantity} chargers. Quantity cannot be changed.`
                );
              }
              if (Array.isArray(ov.serialNos) && ov.serialNos.length > 0) {
                const origSet = new Set((it.serialNos || []).map((s) => normalizeChargerSerial(s)));
                const ovSet = new Set(ov.serialNos.map((s) => normalizeChargerSerial(s)));
                if (ovSet.size !== origSet.size || [...origSet].some((s) => !ovSet.has(s))) {
                  throw createSerialCapacityError(
                    `Full-box transfer ${trf.boxCode || trf.id} must include all ${origSet.size} original box serial numbers.`
                  );
                }
              }
            }
          }
          fullBoxTransfersToReceive.push(trf);
        }
      }
    }

    const serialsCacheByCat = new Map<StockCategoryId, Map<string, BatterySerialItem>>();
    const getCatLookup = async (cat: StockCategoryId) => {
      const cached = serialsCacheByCat.get(cat);
      if (cached) return cached;
      const rawMap =
        cat === 'battery'
          ? await getAllSerials()
          : cat === 'charger'
          ? await getAllChargerSerials()
          : cat === 'vehicle'
          ? await getAllVehicleSerials()
          : await getAllComponentSerials(cat as FactoryComponentCategoryId);
      const map = new Map<string, BatterySerialItem>();
      Object.entries(rawMap || {}).forEach(([k, v]) => {
        if (!v) return;
        const sn = (v.serialNo || k || '').trim().toUpperCase();
        if (sn && !map.has(sn)) map.set(sn, v);
        if (cat === 'vehicle' && v.chassisNo) {
          const ch = v.chassisNo.trim().toUpperCase();
          if (ch && !map.has(ch)) map.set(ch, v);
        }
      });
      serialsCacheByCat.set(cat, map);
      return map;
    };

    const newlyReceived: Array<{ transfer: BranchTransfer; items: BranchTransferItem[] }> = [];
    const seenReceiveSerialsByCat = new Map<StockCategoryId, Set<string>>();

    const updatedTransfers: BranchTransfer[] = [];
    for (const trf of existing) {
      if (!selectionMap.has(trf.id)) {
        updatedTransfers.push(trf);
        continue;
      }
      const itemFilter = selectionMap.get(trf.id);
      const trfCat: StockCategoryId = ALL_FACTORY_CATEGORIES.includes(trf.category as StockCategoryId)
        ? (trf.category as StockCategoryId)
        : 'battery';
      const catLookup = await getCatLookup(trfCat);
      let seenCatSet = seenReceiveSerialsByCat.get(trfCat);
      if (!seenCatSet) {
        seenCatSet = new Set<string>();
        seenReceiveSerialsByCat.set(trfCat, seenCatSet);
      }

      const receivedItemsForTrf: BranchTransferItem[] = [];
      const nextItems: BranchTransferItem[] = [];

      for (const item of trf.items) {
        if (item.received) {
          nextItems.push(item);
          continue;
        }
        const shouldReceive = !itemFilter || itemFilter.has(item.id);
        if (!shouldReceive) {
          nextItems.push(item);
          continue;
        }

        const overrideMeta = metaByItemKey.get(`${trf.id}::${item.id}`);
        const effQty = Math.max(1, Math.floor(Number(overrideMeta?.quantity ?? item.quantity) || 1));
        const rawSerials =
          overrideMeta?.serialNos && overrideMeta.serialNos.length > 0
            ? overrideMeta.serialNos
            : Array.isArray(item.serialNos)
            ? item.serialNos
            : [];
        const effSerials = Array.from(
          new Set(rawSerials.map((s) => String(s || '').trim().toUpperCase()).filter(Boolean))
        );

        if (effSerials.length !== effQty) {
          throw createSerialCapacityError(
            `Strict rule: cannot receive ${item.modelName} without serial numbers (expected ${effQty} serial(s), got ${effSerials.length}).`
          );
        }

        for (const sn of effSerials) {
          if (isSyntheticSerialToken(sn)) {
            throw createSerialCapacityError(
              `Strict rule: synthetic/auto-generated serial "${sn}" cannot be inwarded. Enter real serial numbers.`
            );
          }
          if (seenCatSet.has(sn)) {
            throw createSerialCapacityError(
              `Duplicate serial "${sn}" cannot be received twice in the same receipt.`
            );
          }
          seenCatSet.add(sn);

          const existingSer = catLookup.get(sn);
          if (existingSer && existingSer.status !== 'dispatched') {
            const curBranch = resolveSerialBranchIdServer(existingSer, trfCat);
            if (curBranch === trf.toBranchId || curBranch !== trf.fromBranchId) {
              const conflictErr = new Error(
                `Serial "${sn}" is already in stock at ${
                  BRANCHES.find((b) => b.id === curBranch)?.name || curBranch
                } and cannot be inwarded again.`
              ) as Error & { statusCode: number };
              conflictErr.statusCode = 409;
              throw conflictErr;
            }
          }
        }

        const nextDetails =
          Array.isArray(overrideMeta?.serialDetails) && overrideMeta.serialDetails.length > 0
            ? overrideMeta.serialDetails
            : item.serialDetails;

        const marked: BranchTransferItem = {
          ...item,
          quantity: effQty,
          serialNos: effSerials,
          ...(nextDetails && nextDetails.length > 0 ? { serialDetails: nextDetails } : {}),
          received: true,
          receivedAt: now,
        };
        receivedItemsForTrf.push(marked);
        nextItems.push(marked);
      }

      if (receivedItemsForTrf.length === 0) {
        updatedTransfers.push(trf);
        continue;
      }

      const allReceived = nextItems.every((i) => Boolean(i.received));
      const nextTransfer: BranchTransfer = {
        ...trf,
        items: nextItems,
        status: allReceived ? 'received' : 'partial',
        receivedAt: allReceived ? now : trf.receivedAt,
        receivedBy: receivedBy || cleanActor || trf.receivedBy,
        receivedByLoginId: cleanActor || trf.receivedByLoginId,
      };

      newlyReceived.push({ transfer: nextTransfer, items: receivedItemsForTrf });
      updatedTransfers.push(nextTransfer);
    }

    if (newlyReceived.length === 0) {
      return {
        transfers: updatedTransfers,
        newlyReceived: [],
        alreadyReceived: true,
        persistedToRemote: isRemoteDbConfigured(),
      };
    }

    // If any received transfer is a full-box charger transfer, execute atomic update of
    // branch_transfers + charger_boxes + charger_box_transactions + charger_serials + charger_ledgers
    if (fullBoxTransfersToReceive.length > 0) {
      const receivingDate =
        (options?.receivingDate && options.receivingDate.trim()) || getIndianTodayDateServer();
      const boxResult = await withAtomicChargerBoxStore('receiveFullBoxTransfer', async (store) => {
        const nextBoxes = { ...store.chargerBoxes };
        const nextBoxTx = [...store.chargerBoxTransactions];
        const nextSerials = { ...store.chargerSerials };
        const nextLedgers = { ...store.chargerLedgers };
        const touchedLedgers: Record<string, DayRecord> = {};
        const touchedBoxes: Record<string, ChargerBox> = {};

        for (const trf of fullBoxTransfersToReceive) {
          const item = trf.items[0];
          const boxId = trf.boxId || item?.boxId || '';
          const box = nextBoxes[boxId];
          if (!box) {
            throw createSerialCapacityError(`Charger box "${trf.boxCode || boxId}" not found.`);
          }
          if (box.activeTransferId && box.activeTransferId !== trf.id) {
            throw createSerialCapacityError(
              `Charger box ${box.boxCode} is linked to a different active transfer.`
            );
          }
          const serialNos = (box.serialNos || []).map((s) => normalizeChargerSerial(s));
          const toBranchName = BRANCHES.find((b) => b.id === trf.toBranchId)?.name || trf.toBranchName;
          const fromBranchName = BRANCHES.find((b) => b.id === trf.fromBranchId)?.name || trf.fromBranchName;
          const causeStr = `Full Box ${box.boxCode} received from ${fromBranchName} (${serialNos.length} chargers)${trf.referenceNumber ? ` · Ref: ${trf.referenceNumber}` : ''}`;

          // Move all 30 individual serials to destination branch
          for (const sn of serialNos) {
            const prevSer = nextSerials[sn];
            if (!prevSer) continue;
            const hist: BatteryMovementEvent[] = Array.isArray(prevSer.history) ? [...prevSer.history] : [];
            hist.push({
              id: `evt_box_rcv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              timestamp: now,
              date: receivingDate,
              type: 'in',
              cause: causeStr,
              partner: fromBranchName,
              vehicleOrLocation: toBranchName,
              branchId: trf.toBranchId,
              performedBy: cleanActor || receivedBy || 'system',
            });
            nextSerials[sn] = {
              ...prevSer,
              serialNo: sn,
              branchId: trf.toBranchId,
              boxId: box.id,
              boxCode: box.boxCode,
              status: 'in_stock',
              inwardDate: receivingDate,
              inwardCause: causeStr,
              inwardPartner: fromBranchName,
              inwardBy: cleanActor || receivedBy || prevSer.inwardBy,
              outwardDate: undefined,
              outwardCause: undefined,
              outwardPartner: undefined,
              lastUpdatedBy: cleanActor || receivedBy || prevSer.lastUpdatedBy,
              currentHolderOrLocation: toBranchName,
              history: hist,
            };
          }

          // Update destination branch charger ledger (+30)
          const ledgerKey = getBatteryRecordKey(trf.toBranchId, receivingDate);
          const baseLedger = buildOrCarryForwardChargerLedger(
            nextLedgers,
            trf.toBranchId,
            receivingDate,
            store.chargerColumns
          );
          const updatedLedger: DayRecord = {
            ...baseLedger,
            date: receivingDate,
            branchId: trf.toBranchId,
            inStock: {
              ...baseLedger.inStock,
              [box.modelId]: Number(baseLedger.inStock?.[box.modelId] || 0) + serialNos.length,
            },
            inCause: {
              ...baseLedger.inCause,
              [box.modelId]: baseLedger.inCause?.[box.modelId]
                ? `${baseLedger.inCause[box.modelId]}\n${causeStr}`
                : causeStr,
            },
            totalInCause: baseLedger.totalInCause
              ? `${baseLedger.totalInCause}\n${causeStr}`
              : causeStr,
            lastModified: now,
            lastModifiedBy: cleanActor || receivedBy || 'system',
            isAutoGenerated: false,
            transactions: [
              ...(Array.isArray(baseLedger.transactions) ? baseLedger.transactions : []),
              {
                id: `tx_box_rcv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                timestamp: now,
                date: receivingDate,
                branchId: trf.toBranchId,
                category: 'charger' as const,
                action: 'transfer_in' as const,
                modelId: box.modelId,
                modelName: box.modelName,
                quantity: serialNos.length,
                cause: causeStr,
                partner: fromBranchName,
                serialNos,
                performedBy: cleanActor || receivedBy || 'system',
              },
            ].slice(-500),
          };
          nextLedgers[ledgerKey] = updatedLedger;
          touchedLedgers[ledgerKey] = updatedLedger;

          const updatedBox: ChargerBox = {
            ...box,
            branchId: trf.toBranchId,
            status: 'full',
            activeTransferId: undefined,
            destinationBranchId: undefined,
            lastTransferDate: receivingDate,
            updatedAt: now,
          };
          nextBoxes[box.id] = updatedBox;
          touchedBoxes[box.id] = updatedBox;

          nextBoxTx.unshift({
            id: `btx_rcv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            boxId: box.id,
            boxCode: box.boxCode,
            transactionType: 'box_transfer_receive',
            sourceBranchId: trf.fromBranchId,
            destinationBranchId: trf.toBranchId,
            referenceNumber: trf.referenceNumber || trf.id,
            transferId: trf.id,
            partner: fromBranchName,
            remarks: causeStr,
            serialNos,
            quantity: serialNos.length,
            date: receivingDate,
            performedBy: cleanActor || receivedBy || 'system',
            status: 'completed',
            createdAt: now,
          });
        }

        const updates: Array<{ key: string; value: any }> = [
          { key: 'branch_transfers', value: updatedTransfers },
          { key: 'charger_boxes', value: nextBoxes },
          { key: 'charger_box_transactions', value: nextBoxTx.slice(0, 1000) },
          { key: 'charger_serials', value: nextSerials },
          { key: 'charger_ledgers', value: nextLedgers },
        ];
        return {
          updates,
          value: { touchedBoxes, touchedLedgers, nextSerials, nextBoxes, nextBoxTx: nextBoxTx.slice(0, 1000), nextLedgers },
        };
      });

      if (!isStrictRemoteRequired() || boxResult.persistedToRemote) {
        mirrorToLocalFile((local) => {
          local.branchTransfers = updatedTransfers;
          local.chargerBoxes = boxResult.value.nextBoxes;
          local.chargerBoxTransactions = boxResult.value.nextBoxTx;
          local.chargerSerials = boxResult.value.nextSerials;
          local.chargerLedgers = boxResult.value.nextLedgers;
        });
        await logAudit('RECEIVE_FULL_BOX_TRANSFER', {
          count: fullBoxTransfersToReceive.length,
          boxes: fullBoxTransfersToReceive.map((t) => t.boxCode || t.boxId),
          receivedBy: receivedBy || cleanActor || 'Branch User',
          performedBy: cleanActor || receivedBy || 'system',
          timestamp: now,
        });
      }

      return {
        transfers: updatedTransfers,
        newlyReceived,
        boxTransferHandledServerSide: true,
        updatedChargerBoxes: boxResult.value.touchedBoxes,
        updatedChargerLedgers: boxResult.value.touchedLedgers,
        updatedChargerSerials: boxResult.value.nextSerials,
        persistedToRemote: boxResult.persistedToRemote,
        remoteError: boxResult.remoteError,
      };
    }

    const saveRes = await saveBranchTransfersList(updatedTransfers);
    const persistedToRemote = saveRes.persistedToRemote;
    const remoteError = saveRes.remoteError;
    if (!isStrictRemoteRequired() || persistedToRemote) {
      await logAudit('RECEIVE_BRANCH_TRANSFER', {
        count: newlyReceived.length,
        receivedBy: receivedBy || cleanActor || 'Branch User',
        performedBy: cleanActor || receivedBy || 'system',
        timestamp: now,
      });
    }

    return { transfers: updatedTransfers, newlyReceived, persistedToRemote, remoteError };
  });
}

export async function discardBranchTransfers(
  selections: Array<{ transferId: string; itemIds?: string[] }>,
  discardedBy?: string,
  discardReason?: string,
  actorLoginId?: string
): Promise<{
  transfers: BranchTransfer[];
  createdReturns: BranchTransfer[];
  discardedSources: Array<{ transfer: BranchTransfer; items: BranchTransferItem[] }>;
  boxTransferRejectedServerSide?: boolean;
  updatedChargerBoxes?: Record<string, ChargerBox>;
  updatedChargerLedgers?: Record<string, DayRecord>;
  updatedChargerSerials?: Record<string, BatterySerialItem>;
  persistedToRemote: boolean;
  remoteError?: string;
}> {
  if (!Array.isArray(selections) || selections.length === 0) {
    throw new Error('At least one transfer selection is required');
  }

  return withDbKeyLock('meta:branch_transfers', async () => {
    await assertRemoteDbReadyIfConfigured();
    const now = new Date().toISOString();
    const todayIST = getIndianTodayDateServer();
    const cleanActor = actorLoginId ? String(actorLoginId).trim().toLowerCase() : '';
    const cleanDiscardedBy = discardedBy ? String(discardedBy).trim() : '';
    const cleanReason = discardReason ? String(discardReason).trim().slice(0, 300) : '';
    const existing = await getBranchTransfers();
    const selectionMap = new Map<string, Set<string> | null>();

    for (const sel of selections) {
      if (!sel?.transferId) continue;
      if (Array.isArray(sel.itemIds) && sel.itemIds.length > 0) {
        const prevSet = selectionMap.get(sel.transferId);
        if (prevSet === null) continue;
        const nextSet = prevSet ? new Set(prevSet) : new Set<string>();
        sel.itemIds.forEach((id) => nextSet.add(id));
        selectionMap.set(sel.transferId, nextSet);
      } else {
        selectionMap.set(sel.transferId, null);
      }
    }

    const fullBoxTransfersToReject: BranchTransfer[] = [];
    for (const trf of existing) {
      if (!selectionMap.has(trf.id)) continue;
      if (trf.isFullBoxTransfer) {
        const filter = selectionMap.get(trf.id);
        const pendingItems = (trf.items || []).filter((i) => !i.received);
        if (pendingItems.length > 0) {
          if (filter && pendingItems.some((i) => !filter.has(i.id))) {
            throw createSerialCapacityError(
              `Full-box transfer ${trf.boxCode || trf.id} must be rejected completely. Partial rejection is not allowed.`
            );
          }
          fullBoxTransfersToReject.push(trf);
        }
      }
    }

    const discardedSources: Array<{ transfer: BranchTransfer; items: BranchTransferItem[] }> = [];
    const createdReturns: BranchTransfer[] = [];

    const updatedTransfers = existing.map((trf) => {
      if (!selectionMap.has(trf.id)) return trf;
      const itemFilter = selectionMap.get(trf.id);
      const discardedItemsForTrf: BranchTransferItem[] = [];

      const nextItems = trf.items.map((item) => {
        if (item.received) return item;
        const shouldDiscard = !itemFilter || itemFilter.has(item.id);
        if (!shouldDiscard) return item;
        const marked: BranchTransferItem = {
          ...item,
          received: true,
          receivedAt: now,
          discarded: true,
          discardedAt: now,
          discardedReason: cleanReason || undefined,
        };
        discardedItemsForTrf.push(marked);
        return marked;
      });

      if (discardedItemsForTrf.length === 0) return trf;

      const allHandled = nextItems.every((i) => Boolean(i.received));
      const nextTransfer: BranchTransfer = {
        ...trf,
        items: nextItems,
        status: allHandled ? 'received' : 'partial',
        receivedAt: allHandled ? now : trf.receivedAt,
        receivedBy: cleanDiscardedBy || cleanActor || trf.receivedBy,
        receivedByLoginId: cleanActor || trf.receivedByLoginId,
      };

      discardedSources.push({ transfer: nextTransfer, items: discardedItemsForTrf });

      // Full-box charger transfers roll back atomically straight to source branch inventory (no secondary pending return needed)
      if (!trf.isFullBoxTransfer && trf.fromBranchId && trf.toBranchId && trf.fromBranchId !== trf.toBranchId) {
        const returnItems: BranchTransferItem[] = discardedItemsForTrf.map((dItem, idx) => ({
          id: `item_ret_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
          modelId: dItem.modelId,
          modelName: dItem.modelName,
          quantity: dItem.quantity,
          batchNo: dItem.batchNo,
          serialNos: Array.isArray(dItem.serialNos) ? [...dItem.serialNos] : undefined,
          ...(Array.isArray(dItem.serialDetails) && dItem.serialDetails.length > 0
            ? { serialDetails: dItem.serialDetails.map((sd) => ({ ...sd })) }
            : {}),
          notes: cleanReason
            ? `Discarded back by ${trf.toBranchName}: ${cleanReason}`
            : `Discarded back by ${trf.toBranchName} (wrongly sent)`,
          received: false,
        }));

        const returnTransfer: BranchTransfer = {
          id: `trf_ret_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          fromBranchId: trf.toBranchId,
          fromBranchName: trf.toBranchName,
          toBranchId: trf.fromBranchId,
          toBranchName: trf.fromBranchName,
          date: todayIST,
          category: ALL_FACTORY_CATEGORIES.includes(trf.category as StockCategoryId)
            ? (trf.category as StockCategoryId)
            : 'battery',
          items: returnItems,
          partner: trf.partner,
          notes: cleanReason
            ? `Discarded back by ${trf.toBranchName}: ${cleanReason}`
            : `Discarded back by ${trf.toBranchName}`,
          status: 'pending',
          createdAt: now,
          createdBy: cleanActor || cleanDiscardedBy || undefined,
          isDiscardReturn: true,
          returnedFromTransferId: trf.id,
          discardReason: cleanReason || undefined,
          discardedBy: cleanDiscardedBy || cleanActor || undefined,
        };
        createdReturns.push(returnTransfer);
      }

      return nextTransfer;
    });

    const finalTransfers =
      createdReturns.length > 0 ? [...createdReturns, ...updatedTransfers] : updatedTransfers;

    if (fullBoxTransfersToReject.length > 0) {
      const rejectResult = await withAtomicChargerBoxStore('rejectFullBoxTransfer', async (store) => {
        const nextBoxes = { ...store.chargerBoxes };
        const nextBoxTx = [...store.chargerBoxTransactions];
        const nextSerials = { ...store.chargerSerials };
        const nextLedgers = { ...store.chargerLedgers };
        const touchedBoxes: Record<string, ChargerBox> = {};
        const touchedLedgers: Record<string, DayRecord> = {};

        for (const trf of fullBoxTransfersToReject) {
          const item = trf.items[0];
          const boxId = trf.boxId || item?.boxId || '';
          const box = nextBoxes[boxId];
          if (!box) continue;

          const serialNos = (box.serialNos || []).map((s) => normalizeChargerSerial(s));
          const toBranchName = BRANCHES.find((b) => b.id === trf.toBranchId)?.name || trf.toBranchName;
          const fromBranchName = BRANCHES.find((b) => b.id === trf.fromBranchId)?.name || trf.fromBranchName;
          const reasonSuffix = cleanReason ? ` — Reason: ${cleanReason}` : '';
          const causeStr = `Full Box ${box.boxCode} transfer rejected by ${toBranchName}; all ${serialNos.length} chargers returned to ${fromBranchName}${reasonSuffix}`;

          // Roll back all 30 serials to source branch inventory
          for (const sn of serialNos) {
            const prevSer = nextSerials[sn];
            if (!prevSer) continue;
            const hist: BatteryMovementEvent[] = Array.isArray(prevSer.history) ? [...prevSer.history] : [];
            hist.push({
              id: `evt_box_rej_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              timestamp: now,
              date: todayIST,
              type: 'in',
              cause: causeStr,
              partner: toBranchName,
              vehicleOrLocation: fromBranchName,
              branchId: trf.fromBranchId,
              performedBy: cleanActor || cleanDiscardedBy || 'system',
            });
            nextSerials[sn] = {
              ...prevSer,
              serialNo: sn,
              branchId: trf.fromBranchId,
              boxId: box.id,
              boxCode: box.boxCode,
              status: 'in_stock',
              outwardDate: undefined,
              outwardCause: undefined,
              outwardPartner: undefined,
              lastUpdatedBy: cleanActor || cleanDiscardedBy || prevSer.lastUpdatedBy,
              currentHolderOrLocation: fromBranchName,
              history: hist,
            };
          }

          // Credit back source branch ledger (+30) so inventory matches physical return
          const ledgerKey = getBatteryRecordKey(trf.fromBranchId, todayIST);
          const baseLedger = buildOrCarryForwardChargerLedger(
            nextLedgers,
            trf.fromBranchId,
            todayIST,
            store.chargerColumns
          );
          const updatedLedger: DayRecord = {
            ...baseLedger,
            date: todayIST,
            branchId: trf.fromBranchId,
            inStock: {
              ...baseLedger.inStock,
              [box.modelId]: Number(baseLedger.inStock?.[box.modelId] || 0) + serialNos.length,
            },
            inCause: {
              ...baseLedger.inCause,
              [box.modelId]: baseLedger.inCause?.[box.modelId]
                ? `${baseLedger.inCause[box.modelId]}\n${causeStr}`
                : causeStr,
            },
            totalInCause: baseLedger.totalInCause
              ? `${baseLedger.totalInCause}\n${causeStr}`
              : causeStr,
            lastModified: now,
            lastModifiedBy: cleanActor || cleanDiscardedBy || 'system',
            isAutoGenerated: false,
            transactions: [
              ...(Array.isArray(baseLedger.transactions) ? baseLedger.transactions : []),
              {
                id: `tx_box_rej_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                timestamp: now,
                date: todayIST,
                branchId: trf.fromBranchId,
                category: 'charger' as const,
                action: 'transfer_in' as const,
                modelId: box.modelId,
                modelName: box.modelName,
                quantity: serialNos.length,
                cause: causeStr,
                partner: toBranchName,
                serialNos,
                performedBy: cleanActor || cleanDiscardedBy || 'system',
              },
            ].slice(-500),
          };
          nextLedgers[ledgerKey] = updatedLedger;
          touchedLedgers[ledgerKey] = updatedLedger;

          const restoredBox: ChargerBox = {
            ...box,
            branchId: trf.fromBranchId,
            status: 'full',
            activeTransferId: undefined,
            destinationBranchId: undefined,
            updatedAt: now,
          };
          nextBoxes[box.id] = restoredBox;
          touchedBoxes[box.id] = restoredBox;

          nextBoxTx.unshift({
            id: `btx_rej_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            boxId: box.id,
            boxCode: box.boxCode,
            transactionType: 'box_transfer_reject',
            sourceBranchId: trf.fromBranchId,
            destinationBranchId: trf.toBranchId,
            referenceNumber: trf.referenceNumber || trf.id,
            transferId: trf.id,
            partner: toBranchName,
            remarks: causeStr,
            serialNos,
            quantity: serialNos.length,
            date: todayIST,
            performedBy: cleanActor || cleanDiscardedBy || 'system',
            status: 'rejected',
            createdAt: now,
          });
        }

        const updates: Array<{ key: string; value: any }> = [
          { key: 'branch_transfers', value: finalTransfers },
          { key: 'charger_boxes', value: nextBoxes },
          { key: 'charger_box_transactions', value: nextBoxTx.slice(0, 1000) },
          { key: 'charger_serials', value: nextSerials },
          { key: 'charger_ledgers', value: nextLedgers },
        ];
        return {
          updates,
          value: { touchedBoxes, touchedLedgers, nextBoxes, nextBoxTx: nextBoxTx.slice(0, 1000), nextSerials, nextLedgers },
        };
      });

      if (!isStrictRemoteRequired() || rejectResult.persistedToRemote) {
        mirrorToLocalFile((local) => {
          local.branchTransfers = finalTransfers;
          local.chargerBoxes = rejectResult.value.nextBoxes;
          local.chargerBoxTransactions = rejectResult.value.nextBoxTx;
          local.chargerSerials = rejectResult.value.nextSerials;
          local.chargerLedgers = rejectResult.value.nextLedgers;
        });
        await logAudit('REJECT_FULL_BOX_TRANSFER', {
          count: fullBoxTransfersToReject.length,
          boxes: fullBoxTransfersToReject.map((t) => t.boxCode || t.boxId),
          discardReason: cleanReason || undefined,
          discardedBy: cleanDiscardedBy || cleanActor || 'Branch User',
          performedBy: cleanActor || cleanDiscardedBy || 'system',
          timestamp: now,
        });
      }

      return {
        transfers: finalTransfers,
        createdReturns,
        discardedSources,
        boxTransferRejectedServerSide: true,
        updatedChargerBoxes: rejectResult.value.touchedBoxes,
        updatedChargerLedgers: rejectResult.value.touchedLedgers,
        updatedChargerSerials: rejectResult.value.nextSerials,
        persistedToRemote: rejectResult.persistedToRemote,
        remoteError: rejectResult.remoteError,
      };
    }

    let persistedToRemote = isRemoteDbConfigured();
    let remoteError: string | undefined;

    if (discardedSources.length > 0) {
      const saveRes = await saveBranchTransfersList(finalTransfers);
      persistedToRemote = saveRes.persistedToRemote;
      remoteError = saveRes.remoteError;
      if (!isStrictRemoteRequired() || persistedToRemote) {
        await logAudit('DISCARD_RETURN_BRANCH_TRANSFER', {
          count: discardedSources.length,
          returnTransferCount: createdReturns.length,
          discardReason: cleanReason || undefined,
          discardedBy: cleanDiscardedBy || cleanActor || 'Branch User',
          performedBy: cleanActor || cleanDiscardedBy || 'system',
          timestamp: now,
        });
      }
    }

    return {
      transfers: finalTransfers,
      createdReturns,
      discardedSources,
      persistedToRemote,
      remoteError,
    };
  });
}

function createHttpError(message: string, statusCode: number): Error & { statusCode: number } {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = statusCode;
  return err;
}

export interface DeleteBranchTransferActor {
  loginId: string;
  role: 'branch' | 'master';
  allowedBranchIds: string[];
  allowedCategories: StockCategoryId[];
}

export interface DeleteBranchTransferOptions {
  actor?: DeleteBranchTransferActor;
  requireExisting?: boolean;
  internalAdminUndo?: boolean;
}

function hasAssociatedLedgerMovement(
  ledger: DayRecord | undefined,
  transfer: BranchTransfer
): boolean {
  if (!ledger || !Array.isArray(ledger.transactions) || ledger.transactions.length === 0) {
    return false;
  }
  const transferIdLower = (transfer.id || '').trim().toLowerCase();
  const toBranchNameLower = (transfer.toBranchName || '').trim().toLowerCase();
  const createdMs = transfer.createdAt ? Date.parse(transfer.createdAt) : NaN;
  const transferSerials = new Set<string>();
  for (const it of transfer.items || []) {
    for (const sn of it?.serialNos || []) {
      const clean = String(sn || '').trim().toUpperCase();
      if (clean) transferSerials.add(clean);
    }
  }

  return ledger.transactions.some((tx) => {
    if (!tx) return false;
    const isOutward =
      tx.quantity < 0 ||
      tx.action === 'out' ||
      tx.action === 'repair_out' ||
      tx.action === 'transfer_out';
    if (!isOutward) return false;
    if (transferIdLower) {
      if (String(tx.id || '').toLowerCase().includes(transferIdLower)) return true;
      if (String(tx.cause || '').toLowerCase().includes(transferIdLower)) return true;
    }
    if (transferSerials.size > 0 && Array.isArray(tx.serialNos)) {
      const sharesSerial = tx.serialNos.some((s) =>
        transferSerials.has(String(s || '').trim().toUpperCase())
      );
      if (sharesSerial) {
        const txMs = tx.timestamp ? Date.parse(tx.timestamp) : NaN;
        const mentionsDest =
          Boolean(toBranchNameLower) &&
          String(tx.cause || '').toLowerCase().includes(toBranchNameLower);
        if (mentionsDest || tx.action === 'transfer_out') return true;
        if (Number.isFinite(createdMs) && Number.isFinite(txMs) && txMs >= createdMs - 5000) {
          return true;
        }
      }
    }
    return false;
  });
}

export async function deleteBranchTransfer(
  transferId: string,
  options?: DeleteBranchTransferOptions
): Promise<{
  deleted?: BranchTransfer;
  transfers: BranchTransfer[];
  persistedToRemote: boolean;
  remoteError?: string;
}> {
  const cleanId = typeof transferId === 'string' ? transferId.trim() : '';
  if (!cleanId) {
    throw createHttpError('Transfer ID is required', 400);
  }
  let fallbackExisting: BranchTransfer[] = [];
  try {
    return await withDbKeyLock('meta:branch_transfers', async () => {
      const existing = await getBranchTransfers();
      fallbackExisting = existing;
      const target = existing.find((t) => t.id === cleanId);

      if (!target) {
        if (options?.requireExisting || options?.actor) {
          throw createHttpError('Transfer entry not found', 404);
        }
        return {
          transfers: existing,
          persistedToRemote: isRemoteDbConfigured(),
        };
      }

      const targetCategory: StockCategoryId = VALID_ADMIN_STOCK_CATEGORIES.includes(
        target.category as StockCategoryId
      )
        ? (target.category as StockCategoryId)
        : 'battery';

      // Strict role-based authorization using verified auth context ONLY
      if (options?.actor) {
        const { actor } = options;
        const isMaster = actor.role === 'master';
        if (!isMaster) {
          const catAllowed = (actor.allowedCategories || []).includes(targetCategory);
          const isSenderBranch = (actor.allowedBranchIds || []).includes(target.fromBranchId);
          // Do not disclose transfer ownership/status/items to unauthorized callers
          if (!catAllowed || !isSenderBranch) {
            throw createHttpError('Access denied for this transfer', 403);
          }
        }
      }

      // Enforce safe lifecycle rules for all non-admin-undo deletions
      if (!options?.internalAdminUndo) {
        if (target.status !== 'pending') {
          throw createHttpError(
            'Only pending transfers can be deleted directly. Completed or partially processed transfers require authorized admin undo.',
            409
          );
        }
        if ((target.items || []).some((it) => it && (it.received || it.discarded))) {
          throw createHttpError(
            'Transfers with received or discarded items cannot be deleted directly.',
            409
          );
        }
        if (target.isFullBoxTransfer || target.boxId || target.boxCode) {
          throw createHttpError(
            'Full charger box transfers cannot be deleted directly because box and serial state must be reversed atomically.',
            409
          );
        }
        if (target.isDiscardReturn || target.returnedFromTransferId) {
          throw createHttpError(
            'Discard-return transfers preserve rejection history and cannot be deleted directly.',
            409
          );
        }

        // Prevent raw deletion when outward stock ledger movements are already tied to this transfer
        if (target.fromBranchId && target.date) {
          const checkLedger = async () => {
            const { ledgersMap } = await getCategoryLedgersAndColumnsServer(targetCategory);
            const ledgerKey = getBatteryRecordKey(target.fromBranchId, target.date);
            const srcLedger = ledgersMap[ledgerKey];
            if (hasAssociatedLedgerMovement(srcLedger, target)) {
              throw createHttpError(
                'Transfer has associated stock ledger transactions and cannot be deleted directly without reversal.',
                409
              );
            }
          };
          if (targetCategory === 'charger') {
            await withOrderedDbKeyLocks(
              ['atomic:charger_box_store', 'meta:charger_ledgers'],
              checkLedger
            );
          } else {
            await checkLedger();
          }
        }
      }

      const filtered = existing.filter((t) => t.id !== cleanId);
      const saveRes = await saveBranchTransfersList(filtered);
      const ok = !isStrictRemoteRequired() || saveRes.persistedToRemote;
      if (ok) {
        try {
          await recordSyncTombstone(
            'transfer',
            target.id,
            target.fromBranchId,
            targetCategory
          );
        } catch (err: any) {
          if (isStrictRemoteRequired()) {
            const activeTx = pgTxStorage.getStore();
            if (activeTx) {
              activeTx.aborted = true;
            }
            throw new Error(err?.message || 'Tombstone persistence failed');
          }
        }
        await logAudit('DELETE_BRANCH_TRANSFER', {
          transferId: cleanId,
          category: targetCategory,
          fromBranchId: target.fromBranchId,
          toBranchId: target.toBranchId,
          status: target.status,
          performedBy: options?.actor?.loginId || (options?.internalAdminUndo ? 'admin' : 'system'),
          role: options?.actor?.role || (options?.internalAdminUndo ? 'admin' : 'system'),
        });
      }
      return { ...saveRes, deleted: ok ? target : undefined };
    });
  } catch (err: any) {
    // Re-throw explicit HTTP policy/auth/not-found/conflict errors so routes respond accurately
    if (
      err &&
      typeof err.statusCode === 'number' &&
      [400, 401, 403, 404, 409].includes(err.statusCode)
    ) {
      throw err;
    }
    return {
      transfers: fallbackExisting,
      persistedToRemote: false,
      remoteError: err?.message || 'Tombstone persistence failed',
    };
  }
}

const VALID_ADMIN_STOCK_CATEGORIES: StockCategoryId[] = [
  'battery',
  'charger',
  'vehicle',
  'chassis',
  'motor',
  'controller',
];

const VALID_MOVEMENT_TYPES: Array<BatteryMovementEvent['type']> = [
  'in',
  'out',
  'repair_in',
  'repair_out',
  'service',
];

function isFactoryComponentCategory(cat: StockCategoryId): cat is FactoryComponentCategoryId {
  return cat === 'chassis' || cat === 'motor' || cat === 'controller';
}

function recomputeSerialFromHistory(
  item: BatterySerialItem,
  nextHistory: BatteryMovementEvent[],
  actorLoginId?: string
): BatterySerialItem {
  const sorted = [...nextHistory].sort((a, b) => {
    const diff = parseTs(a.timestamp) - parseTs(b.timestamp);
    if (diff !== 0) return diff;
    return toIsoDateServer(a.date).localeCompare(toIsoDateServer(b.date));
  });
  const latest = sorted[sorted.length - 1];
  let status: BatterySerialItem['status'] = item.status || 'in_stock';
  if (latest) {
    if (latest.type === 'out' || latest.type === 'repair_out') status = 'dispatched';
    else if (latest.type === 'repair_in') status = 'in_repair';
    else if (latest.type === 'service') status = 'service_standby';
    else status = 'in_stock';
  }
  const firstIn =
    sorted.find((e) => e.type === 'in') || sorted.find((e) => e.type === 'repair_in');
  const lastOut = [...sorted]
    .reverse()
    .find((e) => e.type === 'out' || e.type === 'repair_out' || e.type === 'service');

  const cleanActor = actorLoginId ? String(actorLoginId).trim().toLowerCase() : '';
  return {
    ...item,
    status,
    branchId: latest?.branchId || item.branchId || DEFAULT_BRANCH_ID,
    inwardDate: firstIn ? firstIn.date : item.inwardDate,
    inwardCause: firstIn ? firstIn.cause : undefined,
    inwardPartner: firstIn ? firstIn.partner || firstIn.vehicleOrLocation : undefined,
    inwardBy: firstIn?.performedBy || item.inwardBy,
    outwardDate: status !== 'in_stock' && lastOut ? lastOut.date : undefined,
    outwardCause: status !== 'in_stock' && lastOut ? lastOut.cause : undefined,
    outwardPartner:
      status !== 'in_stock' && lastOut
        ? lastOut.partner || lastOut.vehicleOrLocation
        : undefined,
    outwardBy: status !== 'in_stock' ? lastOut?.performedBy || item.outwardBy : undefined,
    lastUpdatedBy: cleanActor || latest?.performedBy || item.lastUpdatedBy,
    lastModified: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    history: sorted,
  };
}

async function overwriteSerialExact(
  category: StockCategoryId,
  item: BatterySerialItem
): Promise<{ item: BatterySerialItem; persistedToRemote: boolean; remoteError?: string }> {
  if (category === 'battery') {
    return withDbKeyLock(`serial:${item.serialNo.trim()}`, async () => {
      await assertRemoteDbReadyIfConfigured();
      let persistedToRemote = false;
      let remoteError: string | undefined;

      if (isPostgresConnected && pgPool) {
        try {
          const prevExact = await getSerial(item.serialNo);
          const pgRes = prevExact !== null
            ? await pgQueryWithRetry(
                `UPDATE battery_serials
                 SET data = $2::jsonb, updated_at = NOW()
                 WHERE serial_no = $1 AND data IS NOT DISTINCT FROM $3::jsonb
                 RETURNING serial_no`,
                [item.serialNo, JSON.stringify(item), JSON.stringify(prevExact)]
              )
            : await pgQueryWithRetry(
                `INSERT INTO battery_serials (serial_no, data, updated_at)
                 VALUES ($1, $2::jsonb, NOW())
                 ON CONFLICT (serial_no) DO NOTHING
                 RETURNING serial_no`,
                [item.serialNo, JSON.stringify(item)]
              );
          if ((pgRes.rowCount || 0) !== 1) {
            throw new ConcurrentWriteConflictError(
              `battery_serials:${item.serialNo}`,
              prevExact !== null
                ? `Stale write rejected for battery serial "${item.serialNo}" because it was modified concurrently. Refresh and retry.`
                : `A competing writer inserted battery serial "${item.serialNo}" concurrently. Refresh and retry.`
            );
          }
          persistedToRemote = true;
          lastVerifiedAt = new Date().toISOString();
          supabaseLastError = '';
        } catch (err: any) {
          maybeRethrowPgConflictError(err, `battery_serials:${item.serialNo}`);
          remoteError = markRemoteDbFailure('postgresql', err);
        }
      } else if (isSupabaseReady && supabaseClient) {
        try {
          const prevExact = await getSerial(item.serialNo);
          await callSupabaseConditionalWriteRpc(
            'rpc_conditional_write_battery_serial',
            {
              p_serial_no: item.serialNo,
              p_expected_exists: prevExact !== null,
              p_expected_data: prevExact !== null ? deepCloneJson(prevExact) : null,
              p_data: item,
            },
            `battery_serials:${item.serialNo}`
          );
          persistedToRemote = true;
          lastVerifiedAt = new Date().toISOString();
          supabaseLastError = '';
        } catch (err: any) {
          if (err instanceof ConcurrentWriteConflictError) {
            throw err;
          }
          remoteError = markRemoteDbFailure('supabase', err);
        }
      }

      if (!isStrictRemoteRequired() || persistedToRemote) {
        mirrorToLocalFile((local) => {
          local.serials = local.serials || {};
          local.serials[item.serialNo] = item;
        });
        scheduleCloudSpaceBackup(`adminEditSerial:${item.serialNo}`);
      }
      return { item, persistedToRemote, remoteError };
    });
  }

  if (category === 'charger') {
    return withDbKeyLock('meta:charger_serials', async () => {
      const existingAll = await getAllChargerSerials();
      const merged = { ...existingAll, [item.serialNo]: item };
      const res = await writeMetadataValue(
        'charger_serials',
        merged,
        `adminEditChargerSerial:${item.serialNo}`
      );
      if (!isStrictRemoteRequired() || res.persistedToRemote) {
        mirrorToLocalFile((local) => {
          local.chargerSerials = merged;
        });
      }
      return { item, persistedToRemote: res.persistedToRemote, remoteError: res.remoteError };
    });
  }

  if (category === 'vehicle') {
    return withDbKeyLock('meta:vehicle_serials', async () => {
      const existingAll = await getAllVehicleSerials();
      const merged = { ...existingAll, [item.serialNo]: item };
      const res = await writeMetadataValue(
        'vehicle_serials',
        merged,
        `adminEditVehicleSerial:${item.serialNo}`
      );
      if (!isStrictRemoteRequired() || res.persistedToRemote) {
        mirrorToLocalFile((local) => {
          local.vehicleSerials = merged;
        });
      }
      return { item, persistedToRemote: res.persistedToRemote, remoteError: res.remoteError };
    });
  }

  const compCat: FactoryComponentCategoryId = isFactoryComponentCategory(category)
    ? category
    : 'chassis';
  const cfg = COMPONENT_META_KEYS[compCat];
  return withDbKeyLock(`meta:${cfg.serialsKey}`, async () => {
    const existingAll = await getAllComponentSerials(compCat);
    const merged = { ...existingAll, [item.serialNo]: item };
    const res = await writeMetadataValue(
      cfg.serialsKey,
      merged,
      `adminEditComponentSerial:${compCat}:${item.serialNo}`
    );
    if (!isStrictRemoteRequired() || res.persistedToRemote) {
      mirrorToLocalFile((local) => {
        local[cfg.localSerialsField] = merged;
      });
    }
    return { item, persistedToRemote: res.persistedToRemote, remoteError: res.remoteError };
  });
}

function formatIsoToIstDateServer(isoOrDate?: string): string {
  if (!isoOrDate) return getIndianTodayDateServer();
  const parsed = new Date(isoOrDate);
  if (Number.isNaN(parsed.getTime())) return getIndianTodayDateServer();
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
  const parts = formatter.format(parsed).split('/');
  return `${parts[0]}-${parts[1]}-${parts[2]}`;
}

async function getCategoryLedgersAndColumnsServer(category: StockCategoryId): Promise<{
  ledgersMap: Record<string, DayRecord>;
  columns: BatteryColumn[];
}> {
  if (category === 'battery') {
    const [ledgersMap, columns] = await Promise.all([
      getAllRecords(),
      getColumns().catch(() => DEFAULT_BATTERY_COLUMNS),
    ]);
    return {
      ledgersMap,
      columns: columns.length > 0 ? columns : DEFAULT_BATTERY_COLUMNS,
    };
  }
  if (category === 'charger') {
    const [ledgersMap, columns] = await Promise.all([
      getAllChargerLedgers(),
      getChargerColumns().catch(() => DEFAULT_CHARGER_COLUMNS),
    ]);
    return {
      ledgersMap,
      columns: columns.length > 0 ? columns : DEFAULT_CHARGER_COLUMNS,
    };
  }
  if (category === 'vehicle') {
    const [ledgersMap, columns] = await Promise.all([
      getAllVehicleLedgers(),
      getVehicleColumns().catch(() => DEFAULT_VEHICLE_COLUMNS),
    ]);
    return {
      ledgersMap,
      columns: columns.length > 0 ? columns : DEFAULT_VEHICLE_COLUMNS,
    };
  }
  const compCat: FactoryComponentCategoryId = isFactoryComponentCategory(category)
    ? category
    : 'chassis';
  const cfg = COMPONENT_META_KEYS[compCat];
  const [ledgersMap, columns] = await Promise.all([
    getAllComponentLedgers(compCat),
    getComponentColumns(compCat).catch(() => cfg.defaultColumns),
  ]);
  return {
    ledgersMap,
    columns: columns.length > 0 ? columns : cfg.defaultColumns,
  };
}

function resolveCategoryColumnKeyServer(
  columns: BatteryColumn[],
  modelId?: string,
  modelName?: string,
  action?: string,
  rec?: DayRecord
): string {
  const cleanId = String(modelId || '').trim();
  const cleanName = String(modelName || '').trim();
  const lowerId = cleanId.toLowerCase();
  const lowerName = cleanName.toLowerCase();

  if (action === 'repair_in' || action === 'repair_out' || lowerId === 'repair') {
    return 'repair';
  }
  if (
    lowerId === 'service' ||
    (action === 'service' && (!cleanId || lowerName.includes('service')))
  ) {
    return 'service';
  }
  if (isLeadAcidBatteryColumn({ id: cleanId, name: cleanName })) {
    return LEAD_ACID_BATTERY_COL_ID;
  }

  const exactId = columns.find((c) => c.id === cleanId);
  if (exactId) return exactId.id;

  const caseMatch = columns.find(
    (c) =>
      c.id.toLowerCase() === lowerId ||
      (lowerName && c.name.toLowerCase() === lowerName) ||
      (lowerId && c.name.toLowerCase() === lowerId)
  );
  if (caseMatch) return caseMatch.id;

  if (
    cleanId &&
    rec &&
    ((rec.inStock && Object.prototype.hasOwnProperty.call(rec.inStock, cleanId)) ||
      (rec.outStock && Object.prototype.hasOwnProperty.call(rec.outStock, cleanId)) ||
      (rec.stock && Object.prototype.hasOwnProperty.call(rec.stock, cleanId)))
  ) {
    return cleanId;
  }

  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const normId = norm(cleanId);
  const normName = norm(cleanName);
  const normMatch = columns.find(
    (c) =>
      (normId && norm(c.id) === normId) ||
      (normName && norm(c.name) === normName) ||
      (normId && norm(c.name) === normId)
  );
  if (normMatch) return normMatch.id;

  if (
    lowerName === 'old battery for repair' ||
    lowerName === 'old charger for repair' ||
    lowerName === 'old vehicle' ||
    lowerName === 'old for repair' ||
    lowerName.includes('for repair')
  ) {
    return 'repair';
  }
  if (
    lowerName === 'service battery' ||
    lowerName === 'service battery total' ||
    lowerName === 'service charger' ||
    lowerName === 'service charger total' ||
    lowerName === 'own vehicle' ||
    lowerName.startsWith('service ')
  ) {
    return 'service';
  }

  return cleanId || columns[0]?.id || 'repair';
}

function cascadeBranchLedgerForwardServer(
  ledgersMap: Record<string, DayRecord>,
  branchId: string,
  fromDate: string,
  columns: BatteryColumn[],
  carryColourLedger = false,
  stampIso?: string,
  includeLeadAcid = false
): DayRecord[] {
  const normalizedBranch = branchId && branchId.trim() ? branchId.trim() : DEFAULT_BRANCH_ID;
  const fromIso = toIsoDateServer(fromDate);
  const allCols = Array.from(
    new Set([
      ...columns.map((c) => c.id),
      ...(includeLeadAcid ? [LEAD_ACID_BATTERY_COL_ID] : []),
      'repair',
      'service',
    ])
  );

  const branchEntries = Object.entries(ledgersMap)
    .filter(([k, rec]) => {
      const bId = rec?.branchId || parseBatteryRecordKey(k).branchId || DEFAULT_BRANCH_ID;
      return bId === normalizedBranch && rec?.date;
    })
    .sort(([, a], [, b]) => toIsoDateServer(a.date).localeCompare(toIsoDateServer(b.date)));

  const startIdx = branchEntries.findIndex(([, r]) => toIsoDateServer(r.date) === fromIso);
  if (startIdx === -1) return [];

  const updatedList: DayRecord[] = [];
  for (let i = startIdx + 1; i < branchEntries.length; i++) {
    const [key, curr] = branchEntries[i];
    if (curr.hasManualOpeningOverride) break;
    const prev = branchEntries[i - 1][1];
    const nextStock = { ...(curr.stock || {}) };
    allCols.forEach((colId) => {
      nextStock[colId] =
        Number(prev.stock?.[colId] || 0) +
        Number(prev.inStock?.[colId] || 0) +
        Number(prev.outStock?.[colId] || 0);
    });

    let nextColourLedger = curr.colourLedger;
    if (carryColourLedger && prev.colourLedger) {
      nextColourLedger = curr.colourLedger ? JSON.parse(JSON.stringify(curr.colourLedger)) : {};
      Object.entries(prev.colourLedger).forEach(([mId, prevColours]) => {
        if (!prevColours) return;
        if (!nextColourLedger![mId]) nextColourLedger![mId] = {};
        Object.entries(prevColours).forEach(([cKey, pVals]) => {
          const prevClosing =
            Number(pVals?.opening || 0) + Number(pVals?.in || 0) + Number(pVals?.out || 0);
          const curMatchKey =
            Object.keys(nextColourLedger![mId]).find(
              (k) => normalizeVehicleColourName(k) === normalizeVehicleColourName(cKey)
            ) || cKey;
          const existingCell = nextColourLedger![mId][curMatchKey] || {
            opening: 0,
            in: 0,
            out: 0,
          };
          nextColourLedger![mId][curMatchKey] = {
            opening: prevClosing,
            in: Number(existingCell.in || 0),
            out: Number(existingCell.out || 0),
          };
        });
      });
    }

    const cascaded: DayRecord = {
      ...curr,
      branchId: normalizedBranch,
      stock: nextStock,
      ...(nextColourLedger ? { colourLedger: nextColourLedger } : {}),
      ...(stampIso ? { lastModified: stampIso } : {}),
    };
    ledgersMap[key] = cascaded;
    branchEntries[i] = [key, cascaded];
    updatedList.push(cascaded);
  }
  return updatedList;
}

async function overwriteBatteryRecordsExact(
  recordsToWrite: Array<{ key: string; record: DayRecord }>,
  auditLabel: string,
  options?: {
    strictErrors?: boolean;
    deferBackup?: boolean;
    deferLocalMirror?: boolean;
    expectedSnapshots?: Map<string, DayRecord | null>;
  }
): Promise<{ persistedToRemote: boolean; remoteError?: string }> {
  if (recordsToWrite.length === 0) {
    return { persistedToRemote: isRemoteDbConfigured() };
  }
  await assertRemoteDbReadyIfConfigured();

  let anyPersisted = false;
  let lastError: string | undefined;

  for (const { key, record } of recordsToWrite) {
    await withDbKeyLock(`record:${key}`, async () => {
      let persistedOne = false;
      if (isPostgresConnected && pgPool) {
        try {
          const hasSnapshot = Boolean(options?.expectedSnapshots?.has(key));
          const prevExact = hasSnapshot
            ? options!.expectedSnapshots!.get(key) ?? null
            : await getRecord(key);
          const pgRes = prevExact !== null
            ? await pgQueryWithRetry(
                `UPDATE stock_records
                 SET data = $2::jsonb, updated_at = NOW()
                 WHERE date = $1 AND data IS NOT DISTINCT FROM $3::jsonb
                 RETURNING date`,
                [key, JSON.stringify(record), JSON.stringify(prevExact)]
              )
            : await pgQueryWithRetry(
                `INSERT INTO stock_records (date, data, updated_at)
                 VALUES ($1, $2::jsonb, NOW())
                 ON CONFLICT (date) DO NOTHING
                 RETURNING date`,
                [key, JSON.stringify(record)]
              );
          if ((pgRes.rowCount || 0) !== 1) {
            throw new ConcurrentWriteConflictError(
              `stock_records:${key}`,
              prevExact !== null
                ? `Stale write rejected for stock record "${key}" because it was modified concurrently. Refresh and retry.`
                : `A competing writer inserted stock record "${key}" concurrently. Refresh and retry.`
            );
          }
          persistedOne = true;
          lastVerifiedAt = new Date().toISOString();
          supabaseLastError = '';
        } catch (err: any) {
          maybeRethrowPgConflictError(err, `stock_records:${key}`);
          lastError = markRemoteDbFailure('postgresql', err);
          if (options?.strictErrors) {
            throw err instanceof Error ? err : new Error(lastError || `PG stock_records write failed for ${key}`);
          }
        }
      } else if (isSupabaseReady && supabaseClient) {
        try {
          const hasSnapshot = Boolean(options?.expectedSnapshots?.has(key));
          const prevExact = hasSnapshot
            ? options!.expectedSnapshots!.get(key) ?? null
            : await getRecord(key);
          if (process.env.NODE_ENV !== 'production' && reconciliationTestAdapters.beforeRestWrite) {
            await reconciliationTestAdapters.beforeRestWrite({
              table: 'stock_records',
              key,
              expectedExists: prevExact !== null,
            });
          }
          await callSupabaseConditionalWriteRpc(
            'rpc_conditional_write_stock_record',
            {
              p_date: key,
              p_expected_exists: prevExact !== null,
              p_expected_data: prevExact !== null ? deepCloneJson(prevExact) : null,
              p_data: record,
            },
            `stock_records:${key}`
          );
          persistedOne = true;
          lastVerifiedAt = new Date().toISOString();
          supabaseLastError = '';
        } catch (err: any) {
          if (err instanceof ConcurrentWriteConflictError) {
            throw err;
          }
          lastError = markRemoteDbFailure('supabase', err);
          if (options?.strictErrors) {
            throw err instanceof Error ? err : new Error(lastError || `Supabase stock_records write failed for ${key}`);
          }
        }
      }

      if (persistedOne) anyPersisted = true;

      if (!options?.deferLocalMirror && (!isStrictRemoteRequired() || persistedOne)) {
        if (options?.strictErrors && !isRemoteDbConfigured()) {
          const local = readLocalFileStrictForReconciliation();
          if (!local.records) local.records = {};
          local.records[key] = record;
          writeJsonFileAtomically(getActiveDataFile(), JSON.stringify(local, null, 2));
        } else {
          mirrorToLocalFile((local) => {
            local.records[key] = record;
          });
        }
      }
    });
  }

  if (!options?.deferBackup && (!isStrictRemoteRequired() || anyPersisted)) {
    scheduleCloudSpaceBackup(auditLabel);
  }

  return {
    persistedToRemote: anyPersisted,
    remoteError: lastError,
  };
}

async function reverseBranchLedgerDeltaServer(input: {
  category: StockCategoryId;
  branchId: string;
  date: string;
  action: BatteryMovementEvent['type'] | string;
  direction?: 'in' | 'out';
  modelId?: string;
  modelName?: string;
  colour?: string;
  quantity: number;
  serialNo?: string;
  txId?: string;
  timestamp?: string;
  cause?: string;
}): Promise<{
  updatedRecords: DayRecord[];
  removedTx?: StockTransactionEntry;
  didReverseDelta: boolean;
  persistedToRemote: boolean;
  remoteError?: string;
}> {
  const category: StockCategoryId = VALID_ADMIN_STOCK_CATEGORIES.includes(input.category)
    ? input.category
    : 'battery';
  const branchId =
    typeof input.branchId === 'string' && input.branchId.trim()
      ? input.branchId.trim()
      : DEFAULT_BRANCH_ID;
  const date = typeof input.date === 'string' ? input.date.trim() : '';
  if (!date) {
    return { updatedRecords: [], didReverseDelta: false, persistedToRemote: isRemoteDbConfigured() };
  }

  const lockKeys =
    category === 'battery'
      ? ['battery_ledgers:admin_undo']
      : category === 'charger'
      ? ['atomic:charger_box_store', 'meta:charger_ledgers']
      : category === 'vehicle'
      ? ['meta:vehicle_ledgers']
      : [`meta:${COMPONENT_META_KEYS[isFactoryComponentCategory(category) ? category : 'chassis'].ledgersKey}`];

  return withOrderedDbKeyLocks(lockKeys, async () => {
    const { ledgersMap, columns } = await getCategoryLedgersAndColumnsServer(category);
    const storageKey = getBatteryRecordKey(branchId, date);
    const existing = ledgersMap[storageKey];
    if (!existing) {
      return { updatedRecords: [], didReverseDelta: false, persistedToRemote: isRemoteDbConfigured() };
    }

    const nowIso = new Date().toISOString();
    const qty = Math.max(0, Math.floor(Number(input.quantity) || 0));
    const normSn = input.serialNo ? input.serialNo.trim().toUpperCase() : '';

    const nextTransactions: StockTransactionEntry[] = Array.isArray(existing.transactions)
      ? existing.transactions.map((t) => ({
          ...t,
          serialNos: Array.isArray(t.serialNos) ? [...t.serialNos] : undefined,
        }))
      : [];

    let matchedTxIdx = -1;
    let removedTx: StockTransactionEntry | undefined;

    if (input.txId) {
      matchedTxIdx = nextTransactions.findIndex((t) => t.id === input.txId);
    } else if (normSn) {
      const wantOutHint =
        input.direction === 'out' || input.action === 'out' || input.action === 'repair_out';
      const wantInHint =
        input.direction === 'in' || input.action === 'in' || input.action === 'repair_in';
      matchedTxIdx = nextTransactions.findIndex((t) => {
        const hasSn = (t.serialNos || []).some((s) => s.trim().toUpperCase() === normSn);
        if (!hasSn) return false;
        if (wantOutHint && t.quantity >= 0) return false;
        if (wantInHint && t.quantity <= 0) return false;
        return true;
      });
      if (matchedTxIdx < 0) {
        matchedTxIdx = nextTransactions.findIndex((t) =>
          (t.serialNos || []).some((s) => s.trim().toUpperCase() === normSn)
        );
      }
    }

    if (matchedTxIdx < 0 && !input.txId && input.timestamp) {
      matchedTxIdx = nextTransactions.findIndex(
        (t) => t.timestamp === input.timestamp && (!input.modelId || t.modelId === input.modelId)
      );
    }

    const colKey = resolveCategoryColumnKeyServer(
      columns,
      input.modelId || nextTransactions[matchedTxIdx]?.modelId,
      input.modelName || nextTransactions[matchedTxIdx]?.modelName,
      input.action,
      existing
    );

    let reverseDirection: 'in' | 'out';
    if (input.direction === 'in' || input.direction === 'out') {
      reverseDirection = input.direction;
    } else if (input.action === 'in' || input.action === 'repair_in') {
      reverseDirection = 'in';
    } else if (input.action === 'out' || input.action === 'repair_out') {
      reverseDirection = 'out';
    } else if (matchedTxIdx >= 0) {
      reverseDirection = nextTransactions[matchedTxIdx].quantity < 0 ? 'out' : 'in';
    } else {
      const hasOut = Number(existing.outStock?.[colKey] || 0) < 0;
      const hasIn = Number(existing.inStock?.[colKey] || 0) > 0;
      reverseDirection = hasOut && !hasIn ? 'out' : hasIn ? 'in' : 'out';
    }

    const nextInStock = { ...(existing.inStock || {}) };
    const nextOutStock = { ...(existing.outStock || {}) };
    const nextInCause = { ...(existing.inCause || {}) };
    const nextOutCause = { ...(existing.outCause || {}) };
    let nextRepairInCause = existing.repairInCause || '';
    let nextRepairOutCause = existing.repairOutCause || '';
    let nextTotalInCause = existing.totalInCause || '';
    let nextTotalOutCause = existing.totalOutCause || '';
    let nextColourLedger = existing.colourLedger
      ? JSON.parse(JSON.stringify(existing.colourLedger))
      : undefined;

    let didReverseDelta = matchedTxIdx >= 0;
    if (qty > 0) {
      if (reverseDirection === 'in') {
        const curIn = Number(nextInStock[colKey] || 0);
        if (curIn > 0) didReverseDelta = true;
        const updatedIn = Math.max(0, curIn - qty);
        nextInStock[colKey] = updatedIn;
        if (updatedIn === 0) {
          if (colKey === 'repair') nextRepairInCause = '';
          else delete nextInCause[colKey];
        }
        if (category === 'vehicle' && input.colour && nextColourLedger?.[colKey]) {
          const normColour = normalizeVehicleColourName(input.colour);
          const matchedKey = Object.keys(nextColourLedger[colKey]).find(
            (k) => normalizeVehicleColourName(k) === normColour
          );
          if (matchedKey) {
            const cell = nextColourLedger[colKey][matchedKey] || { opening: 0, in: 0, out: 0 };
            nextColourLedger[colKey][matchedKey] = {
              opening: Number(cell.opening || 0),
              in: Math.max(0, Number(cell.in || 0) - qty),
              out: Number(cell.out || 0),
            };
          }
        }
      } else {
        const curOutAbs = Math.abs(Number(nextOutStock[colKey] || 0));
        if (curOutAbs > 0) didReverseDelta = true;
        const nextAbs = Math.max(0, curOutAbs - qty);
        nextOutStock[colKey] = nextAbs === 0 ? 0 : -nextAbs;
        if (nextAbs === 0) {
          if (colKey === 'repair') nextRepairOutCause = '';
          else delete nextOutCause[colKey];
        }
        if (category === 'vehicle' && input.colour && nextColourLedger?.[colKey]) {
          const normColour = normalizeVehicleColourName(input.colour);
          const matchedKey = Object.keys(nextColourLedger[colKey]).find(
            (k) => normalizeVehicleColourName(k) === normColour
          );
          if (matchedKey) {
            const cell = nextColourLedger[colKey][matchedKey] || { opening: 0, in: 0, out: 0 };
            const curColOutAbs = Math.abs(Number(cell.out || 0));
            const nextColOutAbs = Math.max(0, curColOutAbs - qty);
            nextColourLedger[colKey][matchedKey] = {
              opening: Number(cell.opening || 0),
              in: Number(cell.in || 0),
              out: nextColOutAbs === 0 ? 0 : -nextColOutAbs,
            };
          }
        }
      }
    }

    if (matchedTxIdx >= 0) {
      const targetTx = nextTransactions[matchedTxIdx];
      removedTx = targetTx;
      if (input.txId) {
        nextTransactions.splice(matchedTxIdx, 1);
      } else {
        const remainingSerials = (targetTx.serialNos || []).filter(
          (s) => !normSn || s.trim().toUpperCase() !== normSn
        );
        const curMag = Math.abs(Number(targetTx.quantity) || 1);
        const nextMag = Math.max(0, curMag - Math.max(1, qty || 1));
        if (nextMag <= 0) {
          nextTransactions.splice(matchedTxIdx, 1);
        } else {
          nextTransactions[matchedTxIdx] = {
            ...targetTx,
            quantity: targetTx.quantity < 0 ? -nextMag : nextMag,
            ...(targetTx.serialNos ? { serialNos: remainingSerials } : {}),
          };
        }
      }
    }

    const totalInRemaining = Object.entries(nextInStock)
      .filter(([k]) => k !== 'repair' && k !== 'service')
      .reduce((sum, [, v]) => sum + Number(v || 0), 0);
    if (totalInRemaining === 0) nextTotalInCause = '';

    const totalOutRemaining = Object.entries(nextOutStock)
      .filter(([k]) => k !== 'repair' && k !== 'service')
      .reduce((sum, [, v]) => sum + Math.abs(Number(v || 0)), 0);
    if (totalOutRemaining === 0) nextTotalOutCause = '';

    const updatedRecord: DayRecord = {
      ...existing,
      branchId,
      inStock: nextInStock,
      outStock: nextOutStock,
      inCause: nextInCause,
      outCause: nextOutCause,
      repairInCause: nextRepairInCause,
      repairOutCause: nextRepairOutCause,
      totalInCause: nextTotalInCause,
      totalOutCause: nextTotalOutCause,
      ...(nextColourLedger ? { colourLedger: nextColourLedger } : {}),
      transactions: nextTransactions,
      isAutoGenerated: false,
      lastModified: nowIso,
      lastModifiedBy: 'admin',
    };

    const nextMap: Record<string, DayRecord> = {
      ...ledgersMap,
      [storageKey]: updatedRecord,
    };

    const cascaded = cascadeBranchLedgerForwardServer(
      nextMap,
      branchId,
      date,
      columns,
      category === 'vehicle',
      nowIso,
      category === 'battery'
    );
    const updatedRecords = [updatedRecord, ...cascaded];

    if (category === 'battery') {
      const writePayload = updatedRecords.map((rec) => ({
        key: getBatteryRecordKey(rec.branchId || branchId, rec.date),
        record: rec,
      }));
      const saveRes = await overwriteBatteryRecordsExact(
        writePayload,
        `adminLedgerUndo:battery:${storageKey}`
      );
      return {
        updatedRecords,
        removedTx,
        didReverseDelta,
        persistedToRemote: saveRes.persistedToRemote,
        remoteError: saveRes.remoteError,
      };
    }

    if (category === 'charger') {
      const writeRes = await writeMetadataValue(
        'charger_ledgers',
        nextMap,
        `adminLedgerUndo:charger:${storageKey}`
      );
      if (!isStrictRemoteRequired() || writeRes.persistedToRemote) {
        mirrorToLocalFile((local) => {
          local.chargerLedgers = nextMap;
        });
      }
      return {
        updatedRecords,
        removedTx,
        didReverseDelta,
        persistedToRemote: writeRes.persistedToRemote,
        remoteError: writeRes.remoteError,
      };
    }

    if (category === 'vehicle') {
      const writeRes = await writeMetadataValue(
        'vehicle_ledgers',
        nextMap,
        `adminLedgerUndo:vehicle:${storageKey}`
      );
      if (!isStrictRemoteRequired() || writeRes.persistedToRemote) {
        mirrorToLocalFile((local) => {
          local.vehicleLedgers = nextMap;
        });
      }
      return {
        updatedRecords,
        removedTx,
        didReverseDelta,
        persistedToRemote: writeRes.persistedToRemote,
        remoteError: writeRes.remoteError,
      };
    }

    const compCat: FactoryComponentCategoryId = isFactoryComponentCategory(category)
      ? category
      : 'chassis';
    const cfg = COMPONENT_META_KEYS[compCat];
    const writeRes = await writeMetadataValue(
      cfg.ledgersKey,
      nextMap,
      `adminLedgerUndo:${compCat}:${storageKey}`
    );
    if (!isStrictRemoteRequired() || writeRes.persistedToRemote) {
      mirrorToLocalFile((local) => {
        local[cfg.localLedgersField] = nextMap;
      });
    }
    return {
      updatedRecords,
      removedTx,
      didReverseDelta,
      persistedToRemote: writeRes.persistedToRemote,
      remoteError: writeRes.remoteError,
    };
  });
}

async function applyBranchLedgerDeltaServer(input: {
  category: StockCategoryId;
  branchId: string;
  date: string;
  action: BatteryMovementEvent['type'] | string;
  direction?: 'in' | 'out';
  modelId?: string;
  modelName?: string;
  colour?: string;
  quantity: number;
  serialNo?: string;
  chassisNo?: string;
  motorNo?: string;
  controllerNo?: string;
  partner?: string;
  cause?: string;
  performedBy?: string;
  timestamp?: string;
}): Promise<{
  updatedRecords: DayRecord[];
  persistedToRemote: boolean;
  remoteError?: string;
}> {
  const category: StockCategoryId = VALID_ADMIN_STOCK_CATEGORIES.includes(input.category)
    ? input.category
    : 'battery';
  const branchId =
    typeof input.branchId === 'string' && input.branchId.trim()
      ? input.branchId.trim()
      : DEFAULT_BRANCH_ID;
  const date = typeof input.date === 'string' ? input.date.trim() : '';
  if (!date) {
    return { updatedRecords: [], persistedToRemote: isRemoteDbConfigured() };
  }

  const lockKey =
    category === 'battery'
      ? 'battery_ledgers:admin_undo'
      : category === 'charger'
      ? 'meta:charger_ledgers'
      : category === 'vehicle'
      ? 'meta:vehicle_ledgers'
      : `meta:${COMPONENT_META_KEYS[isFactoryComponentCategory(category) ? category : 'chassis'].ledgersKey}`;

  return withDbKeyLock(lockKey, async () => {
    const { ledgersMap, columns } = await getCategoryLedgersAndColumnsServer(category);
    const storageKey = getBatteryRecordKey(branchId, date);
    const nowIso = new Date().toISOString();
    const targetIso = toIsoDateServer(date);

    let existing = ledgersMap[storageKey];
    if (!existing) {
      const earlierEntries = Object.entries(ledgersMap)
        .filter(([k, r]) => {
          const bId = r?.branchId || parseBatteryRecordKey(k).branchId || DEFAULT_BRANCH_ID;
          return bId === branchId && r?.date && toIsoDateServer(r.date) < targetIso;
        })
        .sort(([, a], [, b]) => toIsoDateServer(a.date).localeCompare(toIsoDateServer(b.date)));
      const prev = earlierEntries[earlierEntries.length - 1]?.[1];
      const openingStock: Record<string, number> = {};
      [
        ...columns.map((c) => c.id),
        ...(category === 'battery' ? [LEAD_ACID_BATTERY_COL_ID] : []),
        'repair',
        'service',
      ].forEach((colId) => {
        openingStock[colId] = prev
          ? Number(prev.stock?.[colId] || 0) +
            Number(prev.inStock?.[colId] || 0) +
            Number(prev.outStock?.[colId] || 0)
          : 0;
      });

      let openingColourLedger: DayRecord['colourLedger'] | undefined;
      if (category === 'vehicle' && prev?.colourLedger) {
        openingColourLedger = {};
        Object.entries(prev.colourLedger).forEach(([mId, cols]) => {
          if (!cols) return;
          openingColourLedger![mId] = {};
          Object.entries(cols).forEach(([cKey, cell]) => {
            const closing =
              Number(cell?.opening || 0) + Number(cell?.in || 0) + Number(cell?.out || 0);
            openingColourLedger![mId][cKey] = { opening: closing, in: 0, out: 0 };
          });
        });
      }

      existing = {
        date,
        branchId,
        stock: openingStock,
        inStock: {},
        outStock: {},
        inCause: {},
        outCause: {},
        ...(openingColourLedger ? { colourLedger: openingColourLedger } : {}),
        transactions: [],
        isAutoGenerated: false,
        lastModified: nowIso,
        lastModifiedBy: input.performedBy || 'admin',
      };
    }

    const qty = Math.max(1, Math.floor(Number(input.quantity) || 1));
    const normSn = input.serialNo ? input.serialNo.trim().toUpperCase() : '';
    const colKey = resolveCategoryColumnKeyServer(
      columns,
      input.modelId,
      input.modelName,
      input.action,
      existing
    );

    const applyDirection: 'in' | 'out' =
      input.direction === 'in' || input.direction === 'out'
        ? input.direction
        : input.action === 'out' || input.action === 'repair_out'
        ? 'out'
        : 'in';

    const nextInStock = { ...(existing.inStock || {}) };
    const nextOutStock = { ...(existing.outStock || {}) };
    const nextInCause = { ...(existing.inCause || {}) };
    const nextOutCause = { ...(existing.outCause || {}) };
    let nextRepairInCause = existing.repairInCause || '';
    let nextRepairOutCause = existing.repairOutCause || '';
    let nextColourLedger = existing.colourLedger
      ? JSON.parse(JSON.stringify(existing.colourLedger))
      : undefined;

    if (applyDirection === 'in') {
      nextInStock[colKey] = Number(nextInStock[colKey] || 0) + qty;
      if (input.cause) {
        if (colKey === 'repair') {
          nextRepairInCause = nextRepairInCause || input.cause;
        } else if (!nextInCause[colKey]) {
          nextInCause[colKey] = input.cause;
        }
      }
      if (category === 'vehicle' && input.colour) {
        if (!nextColourLedger) nextColourLedger = {};
        if (!nextColourLedger[colKey]) nextColourLedger[colKey] = {};
        const cleanColour = input.colour.trim();
        const normColour = normalizeVehicleColourName(cleanColour);
        const matchedKey =
          Object.keys(nextColourLedger[colKey]).find(
            (k) => normalizeVehicleColourName(k) === normColour
          ) || cleanColour;
        const cell = nextColourLedger[colKey][matchedKey] || { opening: 0, in: 0, out: 0 };
        nextColourLedger[colKey][matchedKey] = {
          opening: Number(cell.opening || 0),
          in: Number(cell.in || 0) + qty,
          out: Number(cell.out || 0),
        };
      }
    } else {
      const curOutAbs = Math.abs(Number(nextOutStock[colKey] || 0));
      const openQty = Number(existing.stock?.[colKey] || 0);
      const inQty = Number(nextInStock[colKey] || 0);
      const nextClosing = openQty + inQty - (curOutAbs + qty);
      if (nextClosing < 0) {
        const availableBeforeOut = Math.max(0, openQty + inQty - curOutAbs);
        const colLabel =
          input.modelName?.trim() ||
          columns.find((c) => c.id === colKey)?.name ||
          colKey;
        throw createSerialCapacityError(
          `Strict rule: "${colLabel}" only has ${availableBeforeOut} unit(s) in stock — cannot dispatch ${qty} unit(s) (closing stock cannot be ${nextClosing}).`
        );
      }
      nextOutStock[colKey] = -(curOutAbs + qty);
      if (input.cause) {
        if (colKey === 'repair') {
          nextRepairOutCause = nextRepairOutCause || input.cause;
        } else if (!nextOutCause[colKey]) {
          nextOutCause[colKey] = input.cause;
        }
      }
      if (category === 'vehicle' && input.colour) {
        if (!nextColourLedger) nextColourLedger = {};
        if (!nextColourLedger[colKey]) nextColourLedger[colKey] = {};
        const cleanColour = input.colour.trim();
        const normColour = normalizeVehicleColourName(cleanColour);
        const matchedKey =
          Object.keys(nextColourLedger[colKey]).find(
            (k) => normalizeVehicleColourName(k) === normColour
          ) || cleanColour;
        const cell = nextColourLedger[colKey][matchedKey] || { opening: 0, in: 0, out: 0 };
        const curColOutAbs = Math.abs(Number(cell.out || 0));
        nextColourLedger[colKey][matchedKey] = {
          opening: Number(cell.opening || 0),
          in: Number(cell.in || 0),
          out: -(curColOutAbs + qty),
        };
      }
    }

    const resolvedModelName =
      input.modelName?.trim() ||
      columns.find((c) => c.id === colKey)?.name ||
      (category === 'battery' && isLeadAcidBatteryColumn(colKey)
        ? getSpecialModelLabel(LEAD_ACID_BATTERY_COL_ID, 'battery', 'short')
        : colKey === 'repair'
        ? 'OLD / REPAIR'
        : colKey === 'service'
        ? 'SERVICE / OWN'
        : colKey);

    const txAction: StockTransactionEntry['action'] =
      colKey === 'repair'
        ? applyDirection === 'in'
          ? 'repair_in'
          : 'repair_out'
        : input.action === 'service' || colKey === 'service'
        ? 'service'
        : applyDirection;

    const nextTransactions: StockTransactionEntry[] = Array.isArray(existing.transactions)
      ? [...existing.transactions]
      : [];

    nextTransactions.push({
      id: `tx_admin_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: input.timestamp || nowIso,
      date,
      branchId,
      category,
      action: txAction,
      modelId: colKey,
      modelName: resolvedModelName,
      ...(input.colour ? { colour: input.colour } : {}),
      quantity: applyDirection === 'out' ? -qty : qty,
      ...(input.partner ? { partner: input.partner } : {}),
      ...(input.cause ? { cause: input.cause } : {}),
      ...(normSn ? { serialNos: [normSn] } : {}),
      ...(input.chassisNo ? { chassisNo: input.chassisNo } : {}),
      ...(input.motorNo ? { motorNo: input.motorNo } : {}),
      ...(input.controllerNo ? { controllerNo: input.controllerNo } : {}),
      performedBy: input.performedBy || 'admin',
    });

    const updatedRecord: DayRecord = {
      ...existing,
      branchId,
      inStock: nextInStock,
      outStock: nextOutStock,
      inCause: nextInCause,
      outCause: nextOutCause,
      repairInCause: nextRepairInCause,
      repairOutCause: nextRepairOutCause,
      ...(nextColourLedger ? { colourLedger: nextColourLedger } : {}),
      transactions: nextTransactions,
      isAutoGenerated: false,
      lastModified: nowIso,
      lastModifiedBy: input.performedBy || 'admin',
    };

    const nextMap: Record<string, DayRecord> = {
      ...ledgersMap,
      [storageKey]: updatedRecord,
    };

    const cascaded = cascadeBranchLedgerForwardServer(
      nextMap,
      branchId,
      date,
      columns,
      category === 'vehicle',
      nowIso,
      category === 'battery'
    );
    const updatedRecords = [updatedRecord, ...cascaded];

    if (category === 'battery') {
      const writePayload = updatedRecords.map((rec) => ({
        key: getBatteryRecordKey(rec.branchId || branchId, rec.date),
        record: rec,
      }));
      const saveRes = await overwriteBatteryRecordsExact(
        writePayload,
        `adminLedgerEditApply:battery:${storageKey}`
      );
      return {
        updatedRecords,
        persistedToRemote: saveRes.persistedToRemote,
        remoteError: saveRes.remoteError,
      };
    }

    if (category === 'charger') {
      const writeRes = await writeMetadataValue(
        'charger_ledgers',
        nextMap,
        `adminLedgerEditApply:charger:${storageKey}`
      );
      if (!isStrictRemoteRequired() || writeRes.persistedToRemote) {
        mirrorToLocalFile((local) => {
          local.chargerLedgers = nextMap;
        });
      }
      return {
        updatedRecords,
        persistedToRemote: writeRes.persistedToRemote,
        remoteError: writeRes.remoteError,
      };
    }

    if (category === 'vehicle') {
      const writeRes = await writeMetadataValue(
        'vehicle_ledgers',
        nextMap,
        `adminLedgerEditApply:vehicle:${storageKey}`
      );
      if (!isStrictRemoteRequired() || writeRes.persistedToRemote) {
        mirrorToLocalFile((local) => {
          local.vehicleLedgers = nextMap;
        });
      }
      return {
        updatedRecords,
        persistedToRemote: writeRes.persistedToRemote,
        remoteError: writeRes.remoteError,
      };
    }

    const compCat: FactoryComponentCategoryId = isFactoryComponentCategory(category)
      ? category
      : 'chassis';
    const cfg = COMPONENT_META_KEYS[compCat];
    const writeRes = await writeMetadataValue(
      cfg.ledgersKey,
      nextMap,
      `adminLedgerEditApply:${compCat}:${storageKey}`
    );
    if (!isStrictRemoteRequired() || writeRes.persistedToRemote) {
      mirrorToLocalFile((local) => {
        local[cfg.localLedgersField] = nextMap;
      });
    }
    return {
      updatedRecords,
      persistedToRemote: writeRes.persistedToRemote,
      remoteError: writeRes.remoteError,
    };
  });
}

async function removeSerialMovementEventForUndo(
  category: StockCategoryId,
  serialNo: string,
  matcher: {
    date?: string;
    branchId?: string;
    types?: string[];
  }
): Promise<{
  deletedSerialNo?: string;
  updatedItem?: BatterySerialItem;
  updatedChargerBoxes?: Record<string, ChargerBox>;
  persistedToRemote: boolean;
  remoteError?: string;
}> {
  const cleanSn = serialNo.trim().toUpperCase();
  const existing =
    (await getSerialByCategory(category, cleanSn)) ||
    (await getSerialByCategory(category, serialNo.trim()));
  if (!existing) {
    return { persistedToRemote: true };
  }

  const history = Array.isArray(existing.history) ? [...existing.history] : [];
  let idx = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    const evt = history[i];
    if (!evt) continue;
    const evtBranch = evt.branchId || DEFAULT_BRANCH_ID;
    const dateOk = !matcher.date || evt.date === matcher.date;
    const branchOk = !matcher.branchId || evtBranch === matcher.branchId;
    const typeOk = !matcher.types || matcher.types.includes(evt.type);
    if (dateOk && branchOk && typeOk) {
      idx = i;
      break;
    }
  }
  if (idx < 0 && matcher.types) {
    for (let i = history.length - 1; i >= 0; i--) {
      const evt = history[i];
      if (!evt) continue;
      const evtBranch = evt.branchId || DEFAULT_BRANCH_ID;
      if ((!matcher.branchId || evtBranch === matcher.branchId) && matcher.types.includes(evt.type)) {
        idx = i;
        break;
      }
    }
  }
  if (idx < 0) {
    return { persistedToRemote: true };
  }

  const nextHistory = history.filter((_, i) => i !== idx);
  if (nextHistory.length === 0) {
    let delRes: {
      success: boolean;
      persistedToRemote: boolean;
      remoteError?: string;
      updatedChargerBoxes?: Record<string, ChargerBox>;
    };
    if (category === 'battery') delRes = await deleteSerial(existing.serialNo, existing.branchId);
    else if (category === 'charger') delRes = await deleteChargerSerial(existing.serialNo);
    else if (category === 'vehicle') delRes = await deleteVehicleSerial(existing.serialNo);
    else {
      const compCat: FactoryComponentCategoryId = isFactoryComponentCategory(category)
        ? category
        : 'chassis';
      delRes = await deleteComponentSerial(compCat, existing.serialNo);
    }
    const actuallyDeleted = delRes.success && (!isStrictRemoteRequired() || delRes.persistedToRemote);
    return {
      deletedSerialNo: actuallyDeleted ? existing.serialNo : undefined,
      updatedChargerBoxes: delRes.updatedChargerBoxes,
      persistedToRemote: delRes.persistedToRemote,
      remoteError: delRes.remoteError,
    };
  }

  const recomputed = recomputeSerialFromHistory(existing, nextHistory, 'admin');
  const saveRes = await overwriteSerialExact(category, recomputed);
  return {
    updatedItem: saveRes.item,
    persistedToRemote: saveRes.persistedToRemote,
    remoteError: saveRes.remoteError,
  };
}

async function getSerialByCategory(
  category: StockCategoryId,
  serialNo: string
): Promise<BatterySerialItem | null> {
  if (category === 'battery') return await getSerial(serialNo);
  if (category === 'charger') return await getChargerSerial(serialNo);
  if (category === 'vehicle') return await getVehicleSerial(serialNo);
  if (isFactoryComponentCategory(category)) {
    return await getComponentSerial(category, serialNo);
  }
  return null;
}

function computeLatestClosingStockByBranchServer(
  ledgersMap: Record<string, DayRecord>,
  columns: BatteryColumn[],
  includeLeadAcid = false
): Map<string, Record<string, number>> {
  const latestByBranch = new Map<string, { iso: string; rec: DayRecord }>();
  Object.entries(ledgersMap || {}).forEach(([key, rec]) => {
    if (!rec || !rec.date) return;
    const bId = (rec.branchId || parseBatteryRecordKey(key).branchId || DEFAULT_BRANCH_ID).trim();
    const iso = toIsoDateServer(rec.date);
    const existing = latestByBranch.get(bId);
    if (!existing) {
      latestByBranch.set(bId, { iso, rec });
      return;
    }
    const cmp = iso.localeCompare(existing.iso);
    if (cmp > 0) {
      latestByBranch.set(bId, { iso, rec });
    } else if (cmp === 0) {
      const existingAuto = Boolean(existing.rec.isAutoGenerated);
      const nextAuto = Boolean(rec.isAutoGenerated);
      if (existingAuto && !nextAuto) {
        latestByBranch.set(bId, { iso, rec });
      } else if (existingAuto === nextAuto) {
        const prevTs = Date.parse(existing.rec.lastModified || '') || 0;
        const nextTs = Date.parse(rec.lastModified || '') || 0;
        if (nextTs >= prevTs) {
          latestByBranch.set(bId, { iso, rec });
        }
      }
    }
  });

  const allColIds = Array.from(
    new Set([
      ...columns.map((c) => c.id),
      ...(includeLeadAcid ? [LEAD_ACID_BATTERY_COL_ID] : []),
      'repair',
      'service',
    ])
  );
  const result = new Map<string, Record<string, number>>();
  latestByBranch.forEach(({ rec }, bId) => {
    const closingMap: Record<string, number> = {};
    const keys = new Set([
      ...allColIds,
      ...Object.keys(rec.stock || {}),
      ...Object.keys(rec.inStock || {}),
      ...Object.keys(rec.outStock || {}),
    ]);
    keys.forEach((colId) => {
      closingMap[colId] =
        Number(rec.stock?.[colId] || 0) +
        Number(rec.inStock?.[colId] || 0) +
        Number(rec.outStock?.[colId] || 0);
    });
    result.set(bId, closingMap);
  });
  return result;
}

function resolveSerialModelColumnForCapacity(
  item: BatterySerialItem,
  columns: BatteryColumn[],
  category: StockCategoryId
): string {
  const mId = String(item.modelId || '').trim();
  const lowerId = mId.toLowerCase();
  if (item.status === 'in_repair' || lowerId === 'repair') return 'repair';
  if (item.status === 'service_standby' || lowerId === 'service') return 'service';
  if (
    category === 'battery' &&
    isLeadAcidBatteryColumn({ id: mId, name: item.modelName || '' })
  ) {
    return LEAD_ACID_BATTERY_COL_ID;
  }

  const mName = String(item.modelName || '').trim().toLowerCase();
  const bNo = String(item.batchNo || '').trim().toLowerCase();
  if (category === 'battery' && bNo && bNo.includes('lead acid')) {
    return LEAD_ACID_BATTERY_COL_ID;
  }
  const isRepairText = (val: string) =>
    val === 'repair' ||
    val === 'old battery for repair' ||
    val === 'old charger for repair' ||
    val === 'old vehicle' ||
    val === 'old for repair' ||
    val.includes('for repair');
  const isServiceText = (val: string) =>
    val === 'service' ||
    val === 'service battery' ||
    val === 'service battery total' ||
    val === 'service charger' ||
    val === 'service charger total' ||
    val === 'own vehicle' ||
    val.startsWith('service ');

  const exactId = columns.find((c) => c.id === mId);
  if (exactId) return exactId.id;
  if (mName) {
    const byName = columns.find((c) => c.name.trim().toLowerCase() === mName);
    if (byName) return byName.id;
  }
  if (category !== 'vehicle' && bNo) {
    const byBatch = columns.find((c) => c.name.trim().toLowerCase() === bNo);
    if (byBatch) return byBatch.id;
  }
  if (isRepairText(mName) || (category !== 'vehicle' && isRepairText(bNo))) {
    return 'repair';
  }
  if (isServiceText(mName) || (category !== 'vehicle' && isServiceText(bNo))) {
    return 'service';
  }
  return resolveCategoryColumnKeyServer(columns, item.modelId, item.modelName);
}

function createSerialCapacityError(message: string): Error & { statusCode: number } {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = 400;
  return err;
}

function resolveSerialBranchIdServer(
  item: BatterySerialItem,
  category: StockCategoryId
): string {
  if (isFactoryComponentCategory(category)) return FACTORY_BRANCH_ID;
  const matchBranch = (raw?: string | null): string => {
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
  const direct = matchBranch(item.branchId);
  if (direct) return direct;
  const hist = Array.isArray(item.history) ? [...item.history] : [];
  hist.sort((a, b) => (Date.parse(a?.timestamp || '') || 0) - (Date.parse(b?.timestamp || '') || 0));
  const latest = hist[hist.length - 1];
  return (
    matchBranch(latest?.branchId) ||
    matchBranch(latest?.vehicleOrLocation) ||
    DEFAULT_BRANCH_ID
  );
}

function assertNoActiveSerialConflictServer(
  category: StockCategoryId,
  incomingItems: BatterySerialItem[],
  existingAll: Record<string, BatterySerialItem>,
  options?: { rejectIfCurrentlyActive?: boolean }
): void {
  const activeIncoming = incomingItems.filter((it) => it && it.status !== 'dispatched');
  if (activeIncoming.length === 0) return;

  const activeBySerial = new Map<string, BatterySerialItem>();
  const activeByChassis = new Map<string, BatterySerialItem>();
  const activeByMotor = new Map<string, BatterySerialItem>();
  const activeByController = new Map<string, BatterySerialItem>();

  Object.entries(existingAll || {}).forEach(([k, item]) => {
    if (!item || item.status === 'dispatched') return;
    const normSn = (item.serialNo || k || '').trim().toUpperCase();
    if (normSn && !activeBySerial.has(normSn)) activeBySerial.set(normSn, item);
    if (category === 'vehicle') {
      const chs = (item.chassisNo || normSn).trim().toUpperCase();
      const mtr = (item.motorNo || '').trim().toUpperCase();
      const ctl = (item.controllerNo || '').trim().toUpperCase();
      if (chs && !activeByChassis.has(chs)) activeByChassis.set(chs, item);
      if (mtr && !activeByMotor.has(mtr)) activeByMotor.set(mtr, item);
      if (ctl && !activeByController.has(ctl)) activeByController.set(ctl, item);
    }
  });

  const getBranchLabel = (bId: string) =>
    BRANCHES.find((b) => b.id === bId)?.name ||
    BRANCHES.find((b) => b.id === bId)?.shortName ||
    bId;

  for (const item of activeIncoming) {
    const normSn = (item.serialNo || '').trim().toUpperCase();
    if (!normSn) continue;
    if (isAutoGeneratedSerialItem(item)) {
      throw createSerialCapacityError(
        `Strict rule: placeholder/auto-generated serial "${normSn}" is not allowed in stock. Enter a real serial number.`
      );
    }
    const incomingBranch = resolveSerialBranchIdServer(item, category);

    const existingActive = activeBySerial.get(normSn);
    if (existingActive) {
      const prevBranch = resolveSerialBranchIdServer(existingActive, category);
      if (prevBranch !== incomingBranch) {
        throw createSerialCapacityError(
          `Serial "${normSn}" is currently in stock at ${getBranchLabel(prevBranch)} and cannot be inwarded at ${getBranchLabel(incomingBranch)} until dispatched.`
        );
      }
      if (options?.rejectIfCurrentlyActive) {
        throw createSerialCapacityError(
          `Serial "${normSn}" is already present in stock at ${getBranchLabel(prevBranch)} and cannot be inwarded again until dispatched.`
        );
      }
    }

    if (category === 'vehicle') {
      const chs = (item.chassisNo || normSn).trim().toUpperCase();
      const mtr = (item.motorNo || '').trim().toUpperCase();
      const ctl = (item.controllerNo || '').trim().toUpperCase();
      const checks: Array<{ label: string; token: string; match?: BatterySerialItem }> = [
        { label: 'Chassis No.', token: chs, match: chs ? activeByChassis.get(chs) || activeBySerial.get(chs) : undefined },
        { label: 'Motor No.', token: mtr, match: mtr ? activeByMotor.get(mtr) : undefined },
        { label: 'Controller No.', token: ctl, match: ctl ? activeByController.get(ctl) : undefined },
      ];
      for (const chk of checks) {
        if (!chk.match) continue;
        const matchSn = (chk.match.serialNo || '').trim().toUpperCase();
        const isDifferentSerial = matchSn !== normSn;
        if (isDifferentSerial || options?.rejectIfCurrentlyActive) {
          const prevBranch = resolveSerialBranchIdServer(chk.match, category);
          throw createSerialCapacityError(
            `${chk.label} "${chk.token}" is currently in stock at ${getBranchLabel(prevBranch)} and cannot be inwarded until dispatched.`
          );
        }
      }
    }
  }
}

function assertValidOutwardSerialsServer(
  category: StockCategoryId,
  incomingItems: BatterySerialItem[],
  existingAll: Record<string, BatterySerialItem>
): void {
  const dispatchedIncoming = incomingItems.filter((it) => it && it.status === 'dispatched');
  if (dispatchedIncoming.length === 0) return;

  const existingByUpper = new Map<string, BatterySerialItem>();
  Object.entries(existingAll || {}).forEach(([k, item]) => {
    if (!item) return;
    const normSn = (item.serialNo || k || '').trim().toUpperCase();
    if (normSn) existingByUpper.set(normSn, item);
    if (category === 'vehicle' && item.chassisNo) {
      const chs = item.chassisNo.trim().toUpperCase();
      if (chs && !existingByUpper.has(chs)) existingByUpper.set(chs, item);
    }
  });

  const getBranchLabel = (bId: string) =>
    BRANCHES.find((b) => b.id === bId)?.name ||
    BRANCHES.find((b) => b.id === bId)?.shortName ||
    bId;

  const seenDispatches = new Set<string>();
  for (const item of dispatchedIncoming) {
    const normSn = (item.serialNo || '').trim().toUpperCase();
    if (!normSn) continue;
    if (isAutoGeneratedSerialItem(item)) {
      throw createSerialCapacityError(
        `Strict rule: placeholder/auto-generated serial "${normSn}" is not allowed.`
      );
    }
    if (seenDispatches.has(normSn)) {
      throw createSerialCapacityError(
        `Strict rule: serial "${normSn}" cannot be dispatched twice in the same batch.`
      );
    }
    seenDispatches.add(normSn);

    const prevItem = existingByUpper.get(normSn);
    if (!prevItem) {
      throw createSerialCapacityError(
        `Strict rule: serial "${normSn}" is not in stock and cannot go out of stock.`
      );
    }

    const incomingBranch = resolveSerialBranchIdServer(item, category);
    const prevBranch = resolveSerialBranchIdServer(prevItem, category);
    if (prevItem.status !== 'dispatched' && prevBranch !== incomingBranch) {
      throw createSerialCapacityError(
        `Strict rule: serial "${normSn}" is in stock at ${getBranchLabel(prevBranch)}, not ${getBranchLabel(incomingBranch)} — cannot dispatch.`
      );
    }

    if (prevItem.status === 'dispatched') {
      const prevOutEventKeys = new Set(
        (prevItem.history || [])
          .filter((e) => e && (e.type === 'out' || e.type === 'repair_out'))
          .map((e) => e.id || `${e.date}|${e.type}|${e.timestamp}`)
      );
      const hasNewOutwardEvent = (item.history || []).some(
        (e) =>
          e &&
          (e.type === 'out' || e.type === 'repair_out') &&
          !prevOutEventKeys.has(e.id || `${e.date}|${e.type}|${e.timestamp}`)
      );
      const changedOutwardDate = Boolean(
        item.outwardDate && prevItem.outwardDate && item.outwardDate !== prevItem.outwardDate
      );
      if (hasNewOutwardEvent || changedOutwardDate) {
        throw createSerialCapacityError(
          `Strict rule: serial "${normSn}" is already dispatched (out of stock${prevItem.outwardDate ? ` on ${prevItem.outwardDate}` : ''}) and cannot go out again.`
        );
      }
    }
  }
}

function assertLedgerOutwardNotNegativeServer(
  prevRecord: DayRecord | null,
  nextRecord: DayRecord,
  columns: BatteryColumn[],
  category: StockCategoryId
): void {
  const modelIds = new Set<string>([
    ...columns.map((c) => c.id),
    'repair',
    'service',
    ...(category === 'battery' ? [LEAD_ACID_BATTERY_COL_ID] : []),
    ...Object.keys(nextRecord.outStock || {}),
  ]);

  for (const colId of modelIds) {
    if (!colId) continue;
    const prevOutMag = Math.abs(Number(prevRecord?.outStock?.[colId] || 0));
    const nextOutMag = Math.abs(Number(nextRecord.outStock?.[colId] || 0));
    if (nextOutMag <= prevOutMag) continue;

    const openQty = Number(nextRecord.stock?.[colId] || 0);
    const inQty = Number(nextRecord.inStock?.[colId] || 0);
    const closing = openQty + inQty - nextOutMag;
    if (closing < 0) {
      const colLabel =
        columns.find((c) => c.id === colId)?.name ||
        (colId === 'repair' || colId === 'service'
          ? getSpecialModelLabel(colId, category, 'short')
          : colId === LEAD_ACID_BATTERY_COL_ID
          ? getSpecialModelLabel(LEAD_ACID_BATTERY_COL_ID, 'battery', 'short')
          : colId);
      const availableBeforeOut = Math.max(0, openQty + inQty - prevOutMag);
      throw createSerialCapacityError(
        `Strict rule: "${colLabel}" only has ${availableBeforeOut} unit(s) in stock — cannot dispatch ${nextOutMag - prevOutMag} unit(s) (closing stock cannot be ${closing}).`
      );
    }
  }
}

export async function findActiveSerialsByTokensServer(
  category: StockCategoryId,
  tokens: string[]
): Promise<Record<string, BatterySerialItem>> {
  const normalizedTokens = Array.from(
    new Set(
      (Array.isArray(tokens) ? tokens : [])
        .map((t) => String(t || '').trim().toUpperCase())
        .filter(Boolean)
    )
  );
  const activeByToken: Record<string, BatterySerialItem> = {};
  if (normalizedTokens.length === 0) return activeByToken;

  const serialsMap: Record<string, BatterySerialItem> =
    category === 'battery'
      ? await getAllSerials()
      : category === 'charger'
      ? await getAllChargerSerials()
      : category === 'vehicle'
      ? await getAllVehicleSerials()
      : await getAllComponentSerials(category as FactoryComponentCategoryId);

  const tokenSet = new Set(normalizedTokens);
  Object.entries(serialsMap || {}).forEach(([k, item]) => {
    if (!item || item.status === 'dispatched') return;
    const resolvedBranch = resolveSerialBranchIdServer(item, category);
    const enriched: BatterySerialItem = { ...item, branchId: resolvedBranch };
    const sn = (item.serialNo || k || '').trim().toUpperCase();
    if (sn && tokenSet.has(sn) && !activeByToken[sn]) {
      activeByToken[sn] = enriched;
    }
    if (category === 'vehicle') {
      const chs = (item.chassisNo || '').trim().toUpperCase();
      const mtr = (item.motorNo || '').trim().toUpperCase();
      const ctl = (item.controllerNo || '').trim().toUpperCase();
      if (chs && tokenSet.has(chs) && !activeByToken[chs]) activeByToken[chs] = enriched;
      if (mtr && tokenSet.has(mtr) && !activeByToken[mtr]) activeByToken[mtr] = enriched;
      if (ctl && tokenSet.has(ctl) && !activeByToken[ctl]) activeByToken[ctl] = enriched;
    }
  });
  return activeByToken;
}

async function assertSerialStockCapacityServer(
  category: StockCategoryId,
  incomingItems: BatterySerialItem[],
  existingAll: Record<string, BatterySerialItem>
): Promise<void> {
  const nonDispatchedIncoming = incomingItems.filter((it) => it && it.status !== 'dispatched');
  if (nonDispatchedIncoming.length === 0) return;

  const { ledgersMap, columns } = await getCategoryLedgersAndColumnsServer(category);
  const closingByBranch = computeLatestClosingStockByBranchServer(
    ledgersMap,
    columns,
    category === 'battery'
  );

  const projectedMap: Record<string, BatterySerialItem> = {};
  Object.entries(existingAll || {}).forEach(([k, s]) => {
    if (!s) return;
    const normKey = (s.serialNo || k).trim().toUpperCase();
    if (normKey) projectedMap[normKey] = s;
  });
  incomingItems.forEach((it) => {
    if (!it || !it.serialNo) return;
    projectedMap[it.serialNo.trim().toUpperCase()] = it;
  });

  const checkedSlots = new Set<string>();
  for (const item of nonDispatchedIncoming) {
    const branchId = (
      category === 'chassis' || category === 'motor' || category === 'controller'
        ? FACTORY_BRANCH_ID
        : item.branchId || DEFAULT_BRANCH_ID
    ).trim();
    const colId = resolveSerialModelColumnForCapacity(item, columns, category);
    const slotKey = `${branchId}::${colId}`;
    if (checkedSlots.has(slotKey)) continue;
    checkedSlots.add(slotKey);

    const latestClosing = Number(closingByBranch.get(branchId)?.[colId] ?? 0);
    const colLabel =
      columns.find((c) => c.id === colId)?.name || item.modelName || colId;

    if (latestClosing <= 0) {
      throw createSerialCapacityError(
        `Cannot keep serial "${item.serialNo}" in stock when closing stock for "${colLabel}" is ${Math.max(
          0,
          latestClosing
        )}. Serial numbers can only be present when stock quantity is present.`
      );
    }

    const projectedAvailableCount = Object.values(projectedMap).filter((s) => {
      if (!s || s.status === 'dispatched') return false;
      const sBranch = (
        category === 'chassis' || category === 'motor' || category === 'controller'
          ? FACTORY_BRANCH_ID
          : s.branchId || DEFAULT_BRANCH_ID
      ).trim();
      if (sBranch !== branchId) return false;
      return resolveSerialModelColumnForCapacity(s, columns, category) === colId;
    }).length;

    if (projectedAvailableCount > latestClosing) {
      throw createSerialCapacityError(
        `Cannot have ${projectedAvailableCount} active serial numbers for "${colLabel}" when stock quantity is ${latestClosing}.`
      );
    }
  }
}

function isSyntheticSerialToken(serialNo: string): boolean {
  const sn = (serialNo || '').trim().toUpperCase();
  return (
    sn.includes('-OUT-') ||
    sn.includes('-REP-') ||
    sn.includes('-SVC-') ||
    sn.includes('-RCV-')
  );
}

export function assertStrictRealSerialItem(
  item: BatterySerialItem | null | undefined,
  category?: StockCategoryId
): string {
  const catLabel = category ? `${category} ` : '';
  if (!item || typeof item.serialNo !== 'string') {
    throw createSerialCapacityError(
      `Strict rule: a valid ${catLabel}serial number is required (NULL or missing serial numbers are not allowed).`
    );
  }
  const clean = item.serialNo.trim().toUpperCase();
  if (!clean) {
    throw createSerialCapacityError(
      `Strict rule: a valid ${catLabel}serial number is required (empty or whitespace-only serial numbers are not allowed).`
    );
  }
  if (isSyntheticSerialToken(clean) || isAutoGeneratedSerialItem({ ...item, serialNo: clean })) {
    throw createSerialCapacityError(
      `Strict rule: synthetic or placeholder ${catLabel}serial "${clean}" is not allowed in stock. Enter a real serial number.`
    );
  }
  return clean;
}

function isAutoGeneratedSerialItem(item: BatterySerialItem): boolean {
  const sn = (item.serialNo || '').toUpperCase();
  const cause = (item.inwardCause || '').toLowerCase();
  return (
    isSyntheticSerialToken(sn) ||
    cause.startsWith('direct spreadsheet') ||
    cause.startsWith('direct grid')
  );
}

function getSerialKeepPriorityScore(item: BatterySerialItem): number {
  const autoPenalty = isAutoGeneratedSerialItem(item) ? 1 : 0;
  const iso = toIsoDateServer(item.inwardDate || '');
  const ts =
    Array.isArray(item.history) && item.history.length > 0
      ? Date.parse(item.history[item.history.length - 1]?.timestamp || '') || 0
      : 0;
  // Lower rank = keep first (non-auto, older inwardDate/timestamp kept; auto/newest trimmed first)
  return autoPenalty * 1e15 + (iso ? Date.parse(iso) || 0 : ts);
}

export async function reconcileZeroStockAndExcessSerialsServer(options?: {
  categories?: StockCategoryId[];
  branchId?: string;
  silentAudit?: boolean;
  confirmedByAdmin?: boolean;
  deferEffects?: boolean;
  strictErrors?: boolean;
  deferLocalMirror?: boolean;
}): Promise<{
  removedCount: number;
  removed: Array<{ category: StockCategoryId; branchId: string; serialNo: string; modelId: string }>;
  skippedReason?: string;
}> {
  // Safety guard: never automatically delete serial histories without explicit Admin approval.
  if (options?.confirmedByAdmin !== true) {
    return {
      removedCount: 0,
      removed: [],
      skippedReason: 'requires_admin_confirmation',
    };
  }
  const targetCategories: StockCategoryId[] =
    options?.categories && options.categories.length > 0
      ? options.categories
      : ['battery', 'charger', 'vehicle', 'chassis', 'motor', 'controller'];
  const branchFilter = options?.branchId?.trim();
  const allRemoved: Array<{
    category: StockCategoryId;
    branchId: string;
    serialNo: string;
    modelId: string;
  }> = [];

  for (const category of targetCategories) {
    const lockKeys =
      category === 'battery'
        ? ['serials:bulk']
        : category === 'charger'
        ? ['atomic:charger_box_store', 'meta:charger_serials']
        : category === 'vehicle'
        ? ['meta:vehicle_serials']
        : [`meta:${COMPONENT_META_KEYS[category as FactoryComponentCategoryId].serialsKey}`];

    const removedForCat = await withOrderedDbKeyLocks(lockKeys, () =>
      supabaseMetaReadSnapshots.run(new Map(), async () => {
        await assertRemoteDbReadyIfConfigured();

        const [{ ledgersMap, columns }, serialsMap] = await Promise.all([
          getCategoryLedgersAndColumnsServer(category),
          category === 'battery'
            ? getAllSerials()
            : category === 'charger'
            ? getAllChargerSerials()
            : category === 'vehicle'
            ? getAllVehicleSerials()
            : getAllComponentSerials(category as FactoryComponentCategoryId),
        ]);

      const closingByBranch = computeLatestClosingStockByBranchServer(
        ledgersMap,
        columns,
        category === 'battery'
      );

      // Heal any non-dispatched serial whose latest history movement is already an outward/repair_out dispatch
      const healedItems: Array<{ key: string; item: BatterySerialItem }> = [];
      const workingSerialsMap: Record<string, BatterySerialItem> = { ...(serialsMap || {}) };
      Object.entries(workingSerialsMap).forEach(([key, item]) => {
        if (!item || item.status === 'dispatched' || !Array.isArray(item.history) || item.history.length === 0) {
          return;
        }
        const bId = (
          isFactoryComponentCategory(category)
            ? FACTORY_BRANCH_ID
            : item.branchId || DEFAULT_BRANCH_ID
        ).trim();
        if (branchFilter && bId !== branchFilter) return;
        const globalSortedHist = [...item.history].sort((a, b) => {
          const diff = parseTs(a?.timestamp) - parseTs(b?.timestamp);
          if (diff !== 0) return diff;
          return toIsoDateServer(a?.date).localeCompare(toIsoDateServer(b?.date));
        });
        const globalLatestEvt = globalSortedHist[globalSortedHist.length - 1];
        const branchHist = item.history.filter(
          (e) => !e?.branchId || e.branchId.trim() === bId
        );
        const branchLatestEvt =
          branchHist.length > 0
            ? [...branchHist].sort((a, b) => {
                const diff = parseTs(a?.timestamp) - parseTs(b?.timestamp);
                if (diff !== 0) return diff;
                return toIsoDateServer(a?.date).localeCompare(toIsoDateServer(b?.date));
              })[branchHist.length - 1]
            : undefined;
        const latestEvt =
          globalLatestEvt &&
          (globalLatestEvt.type === 'in' || globalLatestEvt.type === 'repair_in')
            ? globalLatestEvt
            : branchLatestEvt || globalLatestEvt;
        if (latestEvt && (latestEvt.type === 'out' || latestEvt.type === 'repair_out')) {
          const healed: BatterySerialItem = {
            ...item,
            status: 'dispatched',
            outwardDate: item.outwardDate || latestEvt.date,
            outwardCause: item.outwardCause || latestEvt.cause,
            outwardPartner: item.outwardPartner || latestEvt.partner || latestEvt.vehicleOrLocation,
            outwardBy: item.outwardBy || latestEvt.performedBy,
          };
          workingSerialsMap[key] = healed;
          healedItems.push({ key, item: healed });
        }
      });

      // Group all remaining non-dispatched serials by branch + resolved column
      const grouped = new Map<
        string,
        Array<{ key: string; item: BatterySerialItem; branchId: string; colId: string }>
      >();

      Object.entries(workingSerialsMap).forEach(([key, item]) => {
        if (!item || item.status === 'dispatched') return;
        const bId = (
          isFactoryComponentCategory(category)
            ? FACTORY_BRANCH_ID
            : item.branchId || DEFAULT_BRANCH_ID
        ).trim();
        if (branchFilter && bId !== branchFilter) return;
        const colId = resolveSerialModelColumnForCapacity(item, columns, category);
        const slotKey = `${bId}::${colId}`;
        const list = grouped.get(slotKey) || [];
        list.push({ key, item, branchId: bId, colId });
        grouped.set(slotKey, list);
      });

      const keysToRemove: string[] = [];
      const removedMeta: Array<{
        category: StockCategoryId;
        branchId: string;
        serialNo: string;
        modelId: string;
      }> = [];

      grouped.forEach((entries) => {
        const { branchId, colId } = entries[0];
        const latestClosing = Math.max(0, Number(closingByBranch.get(branchId)?.[colId] ?? 0));
        if (entries.length <= latestClosing) return;

        // Sort oldest/real first, trim tail beyond latestClosing (all when latestClosing === 0)
        const sorted = [...entries].sort(
          (a, b) => getSerialKeepPriorityScore(a.item) - getSerialKeepPriorityScore(b.item)
        );
        const excess = sorted.slice(latestClosing);
        excess.forEach(({ key, item }) => {
          keysToRemove.push(key);
          removedMeta.push({
            category,
            branchId,
            serialNo: item.serialNo || key,
            modelId: colId,
          });
        });
      });

      if (keysToRemove.length === 0 && healedItems.length === 0) {
        return [];
      }

      let detachedBoxes: {
        changed: boolean;
        nextBoxes: Record<string, ChargerBox>;
        affectedBoxIds: string[];
        removedBoxes: ChargerBox[];
      } | null = null;

      if (category === 'battery') {
        const healUpdates = healedItems.filter(({ key }) => !keysToRemove.includes(key));
        if (healUpdates.length > 0) {
          if (isPostgresConnected && pgPool) {
            try {
              for (const { key, item } of healUpdates) {
                const updRes = await pgQueryWithRetry(
                  `UPDATE battery_serials
                   SET data = $2::jsonb, updated_at = NOW()
                   WHERE serial_no = $1 AND data IS NOT DISTINCT FROM $3::jsonb
                   RETURNING serial_no`,
                  [key, JSON.stringify(item), JSON.stringify(serialsMap[key])]
                );
                if ((updRes.rowCount || 0) !== 1) {
                  throw new ConcurrentWriteConflictError(
                    `battery_serials:${key}`,
                    `Battery serial "${key}" was concurrently modified or deleted before reconciliation update. Refresh and retry.`
                  );
                }
              }
            } catch (healErr: any) {
              maybeRethrowPgConflictError(healErr, 'battery_serials:reconcile_heal');
              markRemoteDbFailure('postgresql', healErr);
              throw healErr instanceof Error
                ? healErr
                : new Error(healErr?.message || 'Failed to conditionally heal battery serials in PostgreSQL');
            }
          } else if (isSupabaseReady && supabaseClient) {
            try {
              const healPayload = healUpdates.map(({ key, item }) => ({
                serialNo: key,
                expectedExists: true,
                expectedData: deepCloneJson(serialsMap[key]),
                data: item,
              }));
              if (process.env.NODE_ENV !== 'production' && reconciliationTestAdapters.beforeRestWrite) {
                await reconciliationTestAdapters.beforeRestWrite({
                  table: 'battery_serials',
                  key: healPayload.map((x) => x.serialNo).join(','),
                  expectedExists: true,
                });
              }
              await callSupabaseConditionalWriteRpc(
                'rpc_conditional_bulk_write_battery_serials',
                { p_items: healPayload },
                `battery_serials:reconcile_heal(${healPayload.length})`
              );
              lastVerifiedAt = new Date().toISOString();
              supabaseLastError = '';
            } catch (healErr: any) {
              if (healErr instanceof ConcurrentWriteConflictError) {
                throw healErr;
              }
              markRemoteDbFailure('supabase', healErr);
              throw healErr instanceof Error
                ? healErr
                : new Error(healErr?.message || 'Failed to conditionally heal battery serials');
            }
          }
        }
        if (keysToRemove.length > 0) {
          if (isPostgresConnected && pgPool) {
            for (const key of keysToRemove) {
              try {
                const delRes = await pgQueryWithRetry(
                  `DELETE FROM battery_serials
                   WHERE serial_no = $1 AND data IS NOT DISTINCT FROM $2::jsonb
                   RETURNING serial_no`,
                  [key, JSON.stringify(serialsMap[key])]
                );
                if ((delRes.rowCount || 0) !== 1) {
                  throw new ConcurrentWriteConflictError(
                    `battery_serials:${key}`,
                    `Battery serial "${key}" was concurrently deleted or modified before reconciliation delete. Refresh and retry.`
                  );
                }
              } catch (err: any) {
                maybeRethrowPgConflictError(err, `battery_serials:${key}`);
                markRemoteDbFailure('postgresql', err);
                throw err instanceof Error
                  ? err
                  : new Error(err?.message || `Failed to conditionally delete battery serial ${key}`);
              }
            }
            lastVerifiedAt = new Date().toISOString();
            supabaseLastError = '';
          } else if (isSupabaseReady && supabaseClient) {
            for (const key of keysToRemove) {
              try {
                if (process.env.NODE_ENV !== 'production' && reconciliationTestAdapters.beforeRestWrite) {
                  await reconciliationTestAdapters.beforeRestWrite({
                    table: 'battery_serials',
                    key,
                    expectedExists: true,
                  });
                }
                const delRes = await callSupabaseConditionalWriteRpc(
                  'rpc_conditional_delete_battery_serial',
                  {
                    p_serial_no: key,
                    p_expected_data: deepCloneJson(serialsMap[key]),
                  },
                  `battery_serials:${key}`
                );
                if (delRes?.deleted !== true) {
                  throw new ConcurrentWriteConflictError(
                    `battery_serials:${key}`,
                    `Battery serial "${key}" was concurrently deleted or modified before reconciliation delete. Refresh and retry.`
                  );
                }
              } catch (err: any) {
                if (err instanceof ConcurrentWriteConflictError) {
                  throw err;
                }
                markRemoteDbFailure('supabase', err);
                throw err instanceof Error
                  ? err
                  : new Error(err?.message || `Failed to conditionally delete battery serial ${key}`);
              }
            }
            lastVerifiedAt = new Date().toISOString();
            supabaseLastError = '';
          }
        }
        if (!options?.deferLocalMirror && (!isStrictRemoteRequired() || isPostgresConnected || isSupabaseReady)) {
          if (options?.strictErrors && !isRemoteDbConfigured()) {
            const local = readLocalFileStrictForReconciliation();
            if (local.serials) {
              healedItems.forEach(({ key, item }) => {
                local.serials[key] = item;
              });
              keysToRemove.forEach((k) => {
                delete local.serials[k];
              });
              writeJsonFileAtomically(getActiveDataFile(), JSON.stringify(local, null, 2));
            }
          } else {
            mirrorToLocalFile((local) => {
              if (!local.serials) return;
              healedItems.forEach(({ key, item }) => {
                local.serials[key] = item;
              });
              keysToRemove.forEach((k) => {
                delete local.serials[k];
              });
            });
          }
        }
      } else {
        const remaining = { ...workingSerialsMap };
        keysToRemove.forEach((k) => {
          delete remaining[k];
        });
        const metaKey =
          category === 'charger'
            ? 'charger_serials'
            : category === 'vehicle'
            ? 'vehicle_serials'
            : COMPONENT_META_KEYS[category as FactoryComponentCategoryId].serialsKey;
        const metaExpected =
          supabaseMetaReadSnapshots.getStore()?.get(metaKey) ?? {
            exists: Object.keys(serialsMap || {}).length > 0,
            data: Object.keys(serialsMap || {}).length > 0 ? deepCloneJson(serialsMap) : null,
          };
        let nextReconBoxTx: ChargerBoxTransaction[] | null = null;
        let writeRes: { persistedToRemote: boolean; remoteError?: string };
        if (category === 'charger' && keysToRemove.length > 0) {
          const existingBoxes = await getChargerBoxes();
          const boxesExpected =
            supabaseMetaReadSnapshots.getStore()?.get('charger_boxes') ?? {
              exists: Object.keys(existingBoxes || {}).length > 0,
              data: Object.keys(existingBoxes || {}).length > 0 ? deepCloneJson(existingBoxes) : null,
            };
          const nowIso = new Date().toISOString();
          detachedBoxes = detachSerialsFromChargerBoxesMap(
            existingBoxes,
            removedMeta.map((r) => r.serialNo),
            remaining,
            nowIso
          );
          if (detachedBoxes.changed) {
            const batchUpdates: Array<{ key: string; value: any; expected?: any }> = [
              { key: metaKey, value: remaining, expected: metaExpected },
              { key: 'charger_boxes', value: detachedBoxes.nextBoxes, expected: boxesExpected },
            ];
            if (detachedBoxes.removedBoxes.length > 0) {
              const existingBoxTx = await getChargerBoxTransactions();
              const removalTxs = detachedBoxes.removedBoxes.map((b) =>
                buildBoxRemovedTransaction(
                  b,
                  `Box ${b.boxCode} automatically removed from active inventory after reconciliation detached all remaining serials. Historical transactions preserved.`,
                  nowIso,
                  'reconciliation'
                )
              );
              nextReconBoxTx = [...removalTxs, ...existingBoxTx].slice(0, 1000);
              batchUpdates.push({ key: 'charger_box_transactions', value: nextReconBoxTx });
            }
            writeRes = await writeMetadataBatch(
              batchUpdates,
              `reconcileSerials:${category}:${keysToRemove.length}`
            );
          } else {
            writeRes = await writeMetadataValue(
              metaKey,
              remaining,
              `reconcileSerials:${category}:${keysToRemove.length}`,
              {
                strictErrors: options?.strictErrors,
                deferBackup: Boolean(options?.deferEffects),
                expected: metaExpected,
              }
            );
          }
        } else {
          writeRes = await writeMetadataValue(
            metaKey,
            remaining,
            `reconcileSerials:${category}:${keysToRemove.length}`,
            {
              strictErrors: options?.strictErrors,
              deferBackup: Boolean(options?.deferEffects),
              expected: metaExpected,
            }
          );
        }
        if ((isStrictRemoteRequired() || (options?.strictErrors && isRemoteDbConfigured())) && !writeRes.persistedToRemote) {
          throw new Error(writeRes.remoteError || `Failed to persist reconciled ${category} serials`);
        }
        if (!options?.deferLocalMirror && (!isStrictRemoteRequired() || writeRes.persistedToRemote)) {
          if (options?.strictErrors && !isRemoteDbConfigured()) {
            const local = readLocalFileStrictForReconciliation();
            if (category === 'charger') {
              local.chargerSerials = remaining;
              if (detachedBoxes?.changed) local.chargerBoxes = detachedBoxes.nextBoxes;
              if (nextReconBoxTx) local.chargerBoxTransactions = nextReconBoxTx;
            } else if (category === 'vehicle') local.vehicleSerials = remaining;
            else {
              const field =
                COMPONENT_META_KEYS[category as FactoryComponentCategoryId].localSerialsField;
              local[field] = remaining;
            }
            writeJsonFileAtomically(getActiveDataFile(), JSON.stringify(local, null, 2));
          } else {
            mirrorToLocalFile((local) => {
              if (category === 'charger') {
                local.chargerSerials = remaining;
                if (detachedBoxes?.changed) local.chargerBoxes = detachedBoxes.nextBoxes;
                if (nextReconBoxTx) local.chargerBoxTransactions = nextReconBoxTx;
              } else if (category === 'vehicle') local.vehicleSerials = remaining;
              else {
                const field =
                  COMPONENT_META_KEYS[category as FactoryComponentCategoryId].localSerialsField;
                local[field] = remaining;
              }
            });
          }
        }
      }

      if (removedMeta.length > 0 && !options?.deferEffects) {
        const entityType = getSerialTombstoneEntityType(category);
        const seenKeys = new Set<string>();
        for (const r of removedMeta) {
          const tombstoneKey =
            category === 'vehicle' || isFactoryComponentCategory(category)
              ? r.serialNo.trim().toUpperCase()
              : r.serialNo;
          const dedupeKey = tombstoneKey.trim().toUpperCase();
          if (!dedupeKey || seenKeys.has(dedupeKey)) continue;
          seenKeys.add(dedupeKey);
          try {
            await recordSyncTombstone(entityType, tombstoneKey, r.branchId, category, {
              strictErrors: options?.strictErrors,
            });
          } catch (err: any) {
            if (isStrictRemoteRequired() || options?.strictErrors) {
              throw err instanceof Error ? err : new Error(err?.message || 'Tombstone persistence failed');
            }
          }
        }
      }
      if (category === 'charger' && !options?.deferEffects && detachedBoxes?.removedBoxes?.length) {
        for (const removedBox of detachedBoxes.removedBoxes) {
          try {
            await recordSyncTombstone('charger_box', removedBox.id, removedBox.branchId, 'charger', {
              strictErrors: options?.strictErrors,
            });
          } catch (err: any) {
            if (isStrictRemoteRequired() || options?.strictErrors) {
              throw err instanceof Error ? err : new Error(err?.message || 'Tombstone persistence failed');
            }
          }
        }
      }

      return removedMeta;
      })
    );

    if (removedForCat.length > 0) {
      allRemoved.push(...removedForCat);
    }
  }

  if (allRemoved.length > 0 && !options?.deferEffects) {
    if (!pgTxStorage.getStore()) {
      scheduleCloudSpaceBackup(`reconcileSerials:${allRemoved.length}`);
    }
    if (!options?.silentAudit) {
      await logAudit('AUTO_CLEAN_ZERO_STOCK_SERIAL', {
        removedCount: allRemoved.length,
        removed: allRemoved.slice(0, 100),
      }).catch(() => {});
    }
    console.log(
      `[DBMS] Reconciled & removed ${allRemoved.length} zero-stock/excess active serial(s):`,
      allRemoved.map((r) => `${r.category}:${r.branchId}:${r.serialNo}`).join(', ')
    );
  }

  return { removedCount: allRemoved.length, removed: allRemoved };
}

/**
 * Strict "No Serial, No Stock" database purge:
 * 1) Removes any active placeholder/synthetic serials (-RCV-, -OUT-, -REP-, -SVC-, Direct spreadsheet/grid).
 * 2) For every branch and every category, deletes any stock quantity in ledgers that exceeds the count of
 *    real non-dispatched serial numbers in stock for that branch + model (and syncs vehicle colourLedger).
 * 3) Strips synthetic placeholder serials from unreceived transfer items.
 */
export async function purgeSerialLessStockServer(options?: {
  categories?: StockCategoryId[];
  silentAudit?: boolean;
  confirmedByAdmin?: boolean;
  deferEffects?: boolean;
  strictErrors?: boolean;
  deferLocalMirror?: boolean;
}): Promise<{
  removedSyntheticSerials: Array<{ category: StockCategoryId; branchId: string; serialNo: string }>;
  purgedStockEntries: Array<{
    category: StockCategoryId;
    branchId: string;
    modelId: string;
    beforeClosing: number;
    afterClosing: number;
    purgedUnits: number;
  }>;
  cleanedTransferItems: number;
  skippedReason?: string;
}> {
  // Safety guard: legitimate non-serialized stock must NEVER be purged without explicit Admin approval.
  if (options?.confirmedByAdmin !== true) {
    return {
      removedSyntheticSerials: [],
      purgedStockEntries: [],
      cleanedTransferItems: 0,
      skippedReason: 'requires_admin_confirmation',
    };
  }
  const targetCategories: StockCategoryId[] =
    options?.categories && options.categories.length > 0
      ? options.categories
      : ['battery', 'charger', 'vehicle', 'chassis', 'motor', 'controller'];

  const removedSyntheticSerials: Array<{
    category: StockCategoryId;
    branchId: string;
    serialNo: string;
  }> = [];
  const purgedStockEntries: Array<{
    category: StockCategoryId;
    branchId: string;
    modelId: string;
    beforeClosing: number;
    afterClosing: number;
    purgedUnits: number;
  }> = [];

  for (const category of targetCategories) {
    const serialLockKey =
      category === 'battery'
        ? 'serials:bulk'
        : category === 'charger'
        ? 'meta:charger_serials'
        : category === 'vehicle'
        ? 'meta:vehicle_serials'
        : `meta:${COMPONENT_META_KEYS[category as FactoryComponentCategoryId].serialsKey}`;

    // 1. Remove active synthetic/auto-generated placeholder serials
    await withDbKeyLock(serialLockKey, () =>
      supabaseMetaReadSnapshots.run(new Map(), async () => {
        await assertRemoteDbReadyIfConfigured();
        const serialsMap =
          category === 'battery'
            ? await getAllSerials()
            : category === 'charger'
            ? await getAllChargerSerials()
            : category === 'vehicle'
            ? await getAllVehicleSerials()
            : await getAllComponentSerials(category as FactoryComponentCategoryId);

        const keysToDelete: string[] = [];
        Object.entries(serialsMap || {}).forEach(([k, item]) => {
          if (!item || item.status === 'dispatched') return;
          if (isAutoGeneratedSerialItem(item)) {
            keysToDelete.push(k);
            removedSyntheticSerials.push({
              category,
              branchId: resolveSerialBranchIdServer(item, category),
              serialNo: item.serialNo || k,
            });
          }
        });

        if (keysToDelete.length === 0) return;

        if (category === 'battery') {
          if (isPostgresConnected && pgPool) {
            for (const key of keysToDelete) {
              try {
                const delRes = await pgQueryWithRetry(
                  `DELETE FROM battery_serials
                   WHERE serial_no = $1 AND data IS NOT DISTINCT FROM $2::jsonb
                   RETURNING serial_no`,
                  [key, JSON.stringify(serialsMap[key])]
                );
                if ((delRes.rowCount || 0) !== 1) {
                  throw new ConcurrentWriteConflictError(
                    `battery_serials:${key}`,
                    `Synthetic battery serial "${key}" was concurrently modified or deleted before purge. Refresh and retry.`
                  );
                }
              } catch (delErr: any) {
                maybeRethrowPgConflictError(delErr, `battery_serials:${key}`);
                markRemoteDbFailure('postgresql', delErr);
                throw delErr instanceof Error
                  ? delErr
                  : new Error(delErr?.message || `Failed to conditionally delete synthetic serial ${key}`);
              }
            }
          } else if (isSupabaseReady && supabaseClient) {
            for (const key of keysToDelete) {
              try {
                if (process.env.NODE_ENV !== 'production' && reconciliationTestAdapters.beforeRestWrite) {
                  await reconciliationTestAdapters.beforeRestWrite({
                    table: 'battery_serials',
                    key,
                    expectedExists: true,
                  });
                }
                const delRes = await callSupabaseConditionalWriteRpc(
                  'rpc_conditional_delete_battery_serial',
                  {
                    p_serial_no: key,
                    p_expected_data: deepCloneJson(serialsMap[key]),
                  },
                  `battery_serials:${key}`
                );
                if (delRes?.deleted !== true) {
                  throw new ConcurrentWriteConflictError(
                    `battery_serials:${key}`,
                    `Synthetic battery serial "${key}" was concurrently modified or deleted before purge. Refresh and retry.`
                  );
                }
              } catch (delErr: any) {
                if (delErr instanceof ConcurrentWriteConflictError) {
                  throw delErr;
                }
                markRemoteDbFailure('supabase', delErr);
                throw delErr instanceof Error
                  ? delErr
                  : new Error(delErr?.message || `Failed to conditionally delete synthetic serial ${key}`);
              }
            }
            lastVerifiedAt = new Date().toISOString();
            supabaseLastError = '';
          }
        if (!options?.deferLocalMirror && (!isStrictRemoteRequired() || isPostgresConnected || isSupabaseReady)) {
          if (options?.strictErrors && !isRemoteDbConfigured()) {
            const local = readLocalFileStrictForReconciliation();
            if (local.serials) {
              keysToDelete.forEach((k) => delete local.serials[k]);
              writeJsonFileAtomically(getActiveDataFile(), JSON.stringify(local, null, 2));
            }
          } else {
            mirrorToLocalFile((local) => {
              if (!local.serials) return;
              keysToDelete.forEach((k) => delete local.serials[k]);
            });
          }
        }
      } else {
        const remaining = { ...serialsMap };
        keysToDelete.forEach((k) => delete remaining[k]);
        const metaKey =
          category === 'charger'
            ? 'charger_serials'
            : category === 'vehicle'
            ? 'vehicle_serials'
            : COMPONENT_META_KEYS[category as FactoryComponentCategoryId].serialsKey;
        const metaExpected =
          supabaseMetaReadSnapshots.getStore()?.get(metaKey) ?? {
            exists: Object.keys(serialsMap || {}).length > 0,
            data: Object.keys(serialsMap || {}).length > 0 ? deepCloneJson(serialsMap) : null,
          };
        const writeRes = await writeMetadataValue(
          metaKey,
          remaining,
          `purgeSyntheticSerials:${category}:${keysToDelete.length}`,
          {
            strictErrors: options?.strictErrors,
            deferBackup: Boolean(options?.deferEffects),
            expected: metaExpected,
          }
        );
        if (options?.strictErrors && isRemoteDbConfigured() && !writeRes.persistedToRemote) {
          throw new Error(writeRes.remoteError || `Failed to persist purged ${category} serials`);
        }
        if (!options?.deferLocalMirror && (!isStrictRemoteRequired() || writeRes.persistedToRemote)) {
          if (options?.strictErrors && !isRemoteDbConfigured()) {
            const local = readLocalFileStrictForReconciliation();
            if (category === 'charger') local.chargerSerials = remaining;
            else if (category === 'vehicle') local.vehicleSerials = remaining;
            else {
              const field =
                COMPONENT_META_KEYS[category as FactoryComponentCategoryId].localSerialsField;
              local[field] = remaining;
            }
            writeJsonFileAtomically(getActiveDataFile(), JSON.stringify(local, null, 2));
          } else {
            mirrorToLocalFile((local) => {
              if (category === 'charger') local.chargerSerials = remaining;
              else if (category === 'vehicle') local.vehicleSerials = remaining;
              else {
                const field =
                  COMPONENT_META_KEYS[category as FactoryComponentCategoryId].localSerialsField;
                local[field] = remaining;
              }
            });
          }
        }
        }
      })
    );

    // 2. Purge unserialed ledger stock across every branch for this category
    const purgeLedgersForCat = () =>
      supabaseMetaReadSnapshots.run(new Map(), async () => {
        await assertRemoteDbReadyIfConfigured();
        const [{ ledgersMap, columns }, serialsMap] = await Promise.all([
          getCategoryLedgersAndColumnsServer(category),
          category === 'battery'
            ? getAllSerials()
            : category === 'charger'
            ? await getAllChargerSerials()
            : category === 'vehicle'
            ? await getAllVehicleSerials()
            : await getAllComponentSerials(category as FactoryComponentCategoryId),
        ]);
        const origBatteryLedgersSnapshot =
          category === 'battery' ? deepCloneJson(ledgersMap || {}) : null;

      const activeByBranchCol = new Map<string, BatterySerialItem[]>();
      const realInwardCountByBranchColDate = new Map<string, number>();
      Object.values(serialsMap || {}).forEach((item) => {
        if (!item || isAutoGeneratedSerialItem(item)) return;
        const colId = resolveSerialModelColumnForCapacity(item, columns, category);

        // Protect historical inStock counts on every date where a real serial was inwarded (even if later dispatched)
        const seenInSlots = new Set<string>();
        if (Array.isArray(item.history)) {
          item.history.forEach((evt) => {
            if (!evt || (evt.type !== 'in' && evt.type !== 'repair_in')) return;
            const evtBranch = (
              isFactoryComponentCategory(category)
                ? FACTORY_BRANCH_ID
                : evt.branchId || item.branchId || DEFAULT_BRANCH_ID
            ).trim();
            const evtDate = (evt.date || item.inwardDate || '').trim();
            if (!evtDate) return;
            const slotKeyDate = `${evtBranch}::${colId}::${evtDate}`;
            if (!seenInSlots.has(slotKeyDate)) {
              seenInSlots.add(slotKeyDate);
              realInwardCountByBranchColDate.set(
                slotKeyDate,
                (realInwardCountByBranchColDate.get(slotKeyDate) || 0) + 1
              );
            }
          });
        }
        if (seenInSlots.size === 0 && item.inwardDate) {
          const bIdFallback = resolveSerialBranchIdServer(item, category);
          const slotKeyDate = `${bIdFallback}::${colId}::${item.inwardDate.trim()}`;
          realInwardCountByBranchColDate.set(
            slotKeyDate,
            (realInwardCountByBranchColDate.get(slotKeyDate) || 0) + 1
          );
        }

        if (item.status === 'dispatched') return;
        const bId = resolveSerialBranchIdServer(item, category);
        const slotKey = `${bId}::${colId}`;
        const list = activeByBranchCol.get(slotKey) || [];
        list.push(item);
        activeByBranchCol.set(slotKey, list);
      });

      const entriesByBranch = new Map<string, Array<[string, DayRecord]>>();
      Object.entries(ledgersMap || {}).forEach(([k, rec]) => {
        if (!rec || !rec.date) return;
        const bId = (rec.branchId || parseBatteryRecordKey(k).branchId || DEFAULT_BRANCH_ID).trim();
        const list = entriesByBranch.get(bId) || [];
        list.push([k, rec]);
        entriesByBranch.set(bId, list);
      });

      const changedRecords = new Map<string, DayRecord>();
      const baseColIds = Array.from(
        new Set([
          ...columns.map((c) => c.id),
          ...(category === 'battery' ? [LEAD_ACID_BATTERY_COL_ID] : []),
          'repair',
          'service',
        ])
      );
      const nowIso = new Date().toISOString();

      entriesByBranch.forEach((branchList, branchId) => {
        branchList.sort(([kA, a], [kB, b]) => {
          const cmp = toIsoDateServer(a.date).localeCompare(toIsoDateServer(b.date));
          if (cmp !== 0) return cmp;
          const aAuto = Boolean(a.isAutoGenerated);
          const bAuto = Boolean(b.isAutoGenerated);
          if (aAuto !== bAuto) return aAuto ? -1 : 1;
          const tsDiff = (Date.parse(a.lastModified || '') || 0) - (Date.parse(b.lastModified || '') || 0);
          if (tsDiff !== 0) return tsDiff;
          return kA.localeCompare(kB);
        });

        const latestIdx = branchList.length - 1;
        if (latestIdx < 0) return;

        const workingBranch: Array<[string, DayRecord]> = branchList.map(([k, r]) => [
          k,
          {
            ...r,
            stock: { ...(r.stock || {}) },
            inStock: { ...(r.inStock || {}) },
            inCause: { ...(r.inCause || {}) },
            outStock: { ...(r.outStock || {}) },
            outCause: { ...(r.outCause || {}) },
            colourLedger: r.colourLedger
              ? JSON.parse(JSON.stringify(r.colourLedger))
              : undefined,
          },
        ]);

        const latestRec = workingBranch[latestIdx][1];
        const allColsForBranch = Array.from(
          new Set([
            ...baseColIds,
            ...Object.keys(latestRec.stock || {}),
            ...Object.keys(latestRec.inStock || {}),
            ...Object.keys(latestRec.outStock || {}),
          ])
        );

        for (const colId of allColsForBranch) {
          const beforeClosing =
            Number(latestRec.stock?.[colId] || 0) +
            Number(latestRec.inStock?.[colId] || 0) +
            Number(latestRec.outStock?.[colId] || 0);
          const realActiveList = activeByBranchCol.get(`${branchId}::${colId}`) || [];
          const realActiveCount = realActiveList.length;

          if (beforeClosing <= realActiveCount) continue;

          const excess = beforeClosing - realActiveCount;
          let rem = excess;
          let blockedByProtectedSerial = false;
          const stagedEdits = new Map<number, { inStock?: number; clearInCause?: boolean; stock?: number }>();

          for (let i = latestIdx; i >= 0 && rem > 0; i--) {
            const [, rec] = workingBranch[i];
            const curIn = Math.max(0, Number(rec.inStock?.[colId] || 0));
            const protectedIn =
              realInwardCountByBranchColDate.get(`${branchId}::${colId}::${rec.date}`) || 0;
            const purgableIn = Math.max(0, curIn - protectedIn);
            const takeFromIn = Math.min(purgableIn, rem);
            if (takeFromIn > 0) {
              const nextInVal = curIn - takeFromIn;
              stagedEdits.set(i, {
                ...(stagedEdits.get(i) || {}),
                inStock: nextInVal,
                clearInCause: nextInVal === 0,
              });
              rem -= takeFromIn;
            }
            if (rem > 0 && curIn > purgableIn) {
              blockedByProtectedSerial = true;
            }
            if (rem > 0) {
              const curOpen = Math.max(0, Number(rec.stock?.[colId] || 0));
              const takeFromOpen = Math.min(curOpen, rem);
              stagedEdits.set(i, {
                ...(stagedEdits.get(i) || {}),
                stock: curOpen - takeFromOpen,
              });
              if (rec.hasManualOpeningOverride) {
                rem = 0;
              } else {
                rem = takeFromOpen;
              }
            }
          }

          // If walking back hit protected serial-backed historical inward stock (rem > 0 or blockedByProtectedSerial),
          // do NOT break the historical opening->inward chain.
          if (rem > 0 || blockedByProtectedSerial) {
            continue;
          }

          stagedEdits.forEach((patch, idx) => {
            const [k, rec] = workingBranch[idx];
            if (patch.inStock !== undefined) {
              rec.inStock[colId] = patch.inStock;
              if (patch.clearInCause) {
                if (colId === 'repair') rec.repairInCause = '';
                else delete rec.inCause[colId];
              }
            }
            if (patch.stock !== undefined) {
              rec.stock[colId] = patch.stock;
            }
            changedRecords.set(k, rec);
          });

          // Guarantee latestRec closing strictly equals realActiveCount
          const afterCheck =
            Number(latestRec.stock?.[colId] || 0) +
            Number(latestRec.inStock?.[colId] || 0) +
            Number(latestRec.outStock?.[colId] || 0);
          if (afterCheck !== realActiveCount) {
            latestRec.stock[colId] = realActiveCount;
            latestRec.inStock[colId] = 0;
            latestRec.outStock[colId] = 0;
            changedRecords.set(workingBranch[latestIdx][0], latestRec);
          }

          // Reconcile vehicle colourLedger on latestRec so colour closing matches active serial colours
          if (category === 'vehicle') {
            if (!latestRec.colourLedger) latestRec.colourLedger = {};
            const colMeta = columns.find((c) => c.id === colId);
            const fallbackClr = colMeta?.name || colId;
            const colourCounts = new Map<string, { label: string; count: number }>();
            realActiveList.forEach((s) => {
              const clrLabel = (s.batchNo || fallbackClr).trim() || fallbackClr;
              const norm = normalizeVehicleColourName(clrLabel);
              const cur = colourCounts.get(norm);
              if (cur) cur.count += 1;
              else colourCounts.set(norm, { label: clrLabel, count: 1 });
            });

            if (realActiveCount === 0) {
              const existingClrMap = latestRec.colourLedger[colId] || {};
              const zeroed: Record<string, { opening: number; in: number; out: number }> = {};
              Object.keys(existingClrMap).forEach((ck) => {
                zeroed[ck] = { opening: 0, in: 0, out: 0 };
              });
              latestRec.colourLedger[colId] = zeroed;
            } else {
              const nextClrMap: Record<string, { opening: number; in: number; out: number }> = {};
              const existingClrMap = latestRec.colourLedger[colId] || {};
              Object.keys(existingClrMap).forEach((ck) => {
                nextClrMap[ck] = { opening: 0, in: 0, out: 0 };
              });
              colourCounts.forEach(({ label, count }, norm) => {
                const matchKey =
                  Object.keys(existingClrMap).find((k) => normalizeVehicleColourName(k) === norm) ||
                  label;
                nextClrMap[matchKey] = { opening: count, in: 0, out: 0 };
              });
              latestRec.colourLedger[colId] = nextClrMap;
            }
            changedRecords.set(workingBranch[latestIdx][0], latestRec);
          }

          // Also sync any duplicate same-date records matching latestRec.date for this branch
          const latestIso = toIsoDateServer(latestRec.date);
          for (let i = 0; i < latestIdx; i++) {
            const [dupKey, dupRec] = workingBranch[i];
            if (toIsoDateServer(dupRec.date) === latestIso) {
              dupRec.stock[colId] = latestRec.stock[colId];
              dupRec.inStock[colId] = latestRec.inStock[colId];
              dupRec.outStock[colId] = latestRec.outStock[colId];
              if (category === 'vehicle' && latestRec.colourLedger?.[colId]) {
                if (!dupRec.colourLedger) dupRec.colourLedger = {};
                dupRec.colourLedger[colId] = JSON.parse(
                  JSON.stringify(latestRec.colourLedger[colId])
                );
              }
              changedRecords.set(dupKey, dupRec);
            }
          }

          purgedStockEntries.push({
            category,
            branchId,
            modelId: colId,
            beforeClosing,
            afterClosing: realActiveCount,
            purgedUnits: beforeClosing - realActiveCount,
          });
        }
      });

      if (changedRecords.size === 0) return;

      changedRecords.forEach((rec) => {
        rec.lastModified = nowIso;
      });

      if (category === 'battery') {
        const list = Array.from(changedRecords.entries()).map(([key, record]) => ({ key, record }));
        const expectedSnapshots = new Map<string, DayRecord | null>();
        list.forEach(({ key }) => {
          expectedSnapshots.set(
            key,
            origBatteryLedgersSnapshot && origBatteryLedgersSnapshot[key]
              ? deepCloneJson(origBatteryLedgersSnapshot[key])
              : null
          );
        });
        const owRes = await overwriteBatteryRecordsExact(
          list,
          `purgeSerialLessStock:battery:${list.length}`,
          {
            strictErrors: options?.strictErrors,
            deferBackup: Boolean(options?.deferEffects),
            deferLocalMirror: options?.deferLocalMirror,
            expectedSnapshots,
          }
        );
        if (options?.strictErrors && isRemoteDbConfigured() && !owRes.persistedToRemote) {
          throw new Error(owRes.remoteError || 'Failed to persist purged battery stock_records');
        }
      } else {
        const mergedLedgers = { ...ledgersMap };
        changedRecords.forEach((rec, key) => {
          mergedLedgers[key] = rec;
        });
        const metaKey =
          category === 'charger'
            ? 'charger_ledgers'
            : category === 'vehicle'
            ? 'vehicle_ledgers'
            : COMPONENT_META_KEYS[category as FactoryComponentCategoryId].ledgersKey;
        const metaExpected =
          supabaseMetaReadSnapshots.getStore()?.get(metaKey) ?? {
            exists: Object.keys(ledgersMap || {}).length > 0,
            data: Object.keys(ledgersMap || {}).length > 0 ? deepCloneJson(ledgersMap) : null,
          };
        const writeRes = await writeMetadataValue(
          metaKey,
          mergedLedgers,
          `purgeSerialLessStock:${category}:${changedRecords.size}`,
          {
            strictErrors: options?.strictErrors,
            deferBackup: Boolean(options?.deferEffects),
            expected: metaExpected,
          }
        );
        if (options?.strictErrors && isRemoteDbConfigured() && !writeRes.persistedToRemote) {
          throw new Error(writeRes.remoteError || `Failed to persist purged ${category} ledgers`);
        }
        if (!options?.deferLocalMirror && (!isStrictRemoteRequired() || writeRes.persistedToRemote)) {
          if (options?.strictErrors && !isRemoteDbConfigured()) {
            const local = readLocalFileStrictForReconciliation();
            if (category === 'charger') local.chargerLedgers = mergedLedgers;
            else if (category === 'vehicle') local.vehicleLedgers = mergedLedgers;
            else {
              const field =
                COMPONENT_META_KEYS[category as FactoryComponentCategoryId].localLedgersField;
              local[field] = mergedLedgers;
            }
            writeJsonFileAtomically(getActiveDataFile(), JSON.stringify(local, null, 2));
          } else {
            mirrorToLocalFile((local) => {
              if (category === 'charger') local.chargerLedgers = mergedLedgers;
              else if (category === 'vehicle') local.vehicleLedgers = mergedLedgers;
              else {
                const field =
                  COMPONENT_META_KEYS[category as FactoryComponentCategoryId].localLedgersField;
                local[field] = mergedLedgers;
              }
            });
          }
        }
      }
    });

    if (category === 'battery') {
      await purgeLedgersForCat();
    } else {
      const ledgerLockKey =
        category === 'charger'
          ? 'meta:charger_ledgers'
          : category === 'vehicle'
          ? 'meta:vehicle_ledgers'
          : `meta:${COMPONENT_META_KEYS[category as FactoryComponentCategoryId].ledgersKey}`;
      await withDbKeyLock(ledgerLockKey, purgeLedgersForCat);
    }
  }

  // 3. Strip synthetic placeholder serials from any pending branch transfer items
  let cleanedTransferItems = 0;
  await withDbKeyLock('meta:branch_transfers', () =>
    supabaseMetaReadSnapshots.run(new Map(), async () => {
      await assertRemoteDbReadyIfConfigured();
      const rawTransfers = await readRawBranchTransfers();
      const origTransfersExpected =
        supabaseMetaReadSnapshots.getStore()?.get('branch_transfers') ?? {
          exists: rawTransfers.length > 0,
          data: rawTransfers.length > 0 ? deepCloneJson(rawTransfers) : null,
        };
      let changed = false;
      const cleaned = rawTransfers.map((trf) => {
        if (!trf || !Array.isArray(trf.items)) return trf;
        const nextItems = trf.items.map((it) => {
          if (!it || it.received) return it;
          const origSerials = Array.isArray(it.serialNos) ? it.serialNos : [];
          const realSerials = origSerials.filter((s) => !isSyntheticSerialToken(s));
          const origDetails = Array.isArray(it.serialDetails) ? it.serialDetails : [];
          const realDetails = origDetails.filter((d) => !isSyntheticSerialToken(d?.serialNo || ''));
          if (realSerials.length !== origSerials.length || realDetails.length !== origDetails.length) {
            changed = true;
            cleanedTransferItems += 1;
            return {
              ...it,
              serialNos: realSerials,
              serialDetails: realDetails,
            };
          }
          return it;
        });
        return changed ? { ...trf, items: nextItems } : trf;
      });
      if (changed) {
        await saveBranchTransfersList(cleaned, {
          strictErrors: options?.strictErrors,
          deferBackup: Boolean(options?.deferEffects),
          expected: origTransfersExpected,
        });
      }
    })
  );

  if (
    !options?.deferEffects &&
    (removedSyntheticSerials.length > 0 ||
      purgedStockEntries.length > 0 ||
      cleanedTransferItems > 0)
  ) {
    if (!pgTxStorage.getStore()) {
      scheduleCloudSpaceBackup(`purgeSerialLessStock:${purgedStockEntries.length}`);
    }
    if (!options?.silentAudit) {
      await logAudit('PURGE_SERIAL_LESS_STOCK', {
        removedSyntheticCount: removedSyntheticSerials.length,
        purgedStockCount: purgedStockEntries.length,
        cleanedTransferItems,
        purgedStockEntries: purgedStockEntries.slice(0, 100),
      }).catch(() => {});
    }
    console.log(
      `[DBMS] Strict serial-stock purge complete — removedSynthetic=${removedSyntheticSerials.length}, purgedLedgers=${purgedStockEntries.length}, cleanedTransferItems=${cleanedTransferItems}`,
      purgedStockEntries
        .map((p) => `${p.category}:${p.branchId}:${p.modelId} (${p.beforeClosing}->${p.afterClosing})`)
        .join(', ')
    );
  }

  return { removedSyntheticSerials, purgedStockEntries, cleanedTransferItems };
}

function findMovementIndex(
  history: BatteryMovementEvent[],
  matcher: { eventId?: string; timestamp?: string; type?: string; date?: string }
): number {
  if (matcher.eventId) {
    const byId = history.findIndex((e) => e?.id === matcher.eventId);
    if (byId >= 0) return byId;
  }
  if (matcher.timestamp) {
    const byTsAndType = history.findIndex(
      (e) =>
        e?.timestamp === matcher.timestamp &&
        (!matcher.type || e?.type === matcher.type) &&
        (!matcher.date || e?.date === matcher.date)
    );
    if (byTsAndType >= 0) return byTsAndType;
    const byTs = history.findIndex((e) => e?.timestamp === matcher.timestamp);
    if (byTs >= 0) return byTs;
  }
  return -1;
}

export async function adminUpdateSerialMovement(input: {
  category?: StockCategoryId;
  serialNo: string;
  eventId?: string;
  originalTimestamp?: string;
  originalType?: string;
  originalDate?: string;
  updates: {
    serialNo?: string;
    modelId?: string;
    modelName?: string;
    batchNo?: string;
    chassisNo?: string;
    motorNo?: string;
    controllerNo?: string;
    currentHolderOrLocation?: string;
    date: string;
    type: BatteryMovementEvent['type'];
    branchId: string;
    partner?: string;
    vehicleOrLocation?: string;
    cause?: string;
    notes?: string;
    performedBy?: string;
  };
}): Promise<{
  category: StockCategoryId;
  item: BatterySerialItem;
  renamedFromSerialNo?: string;
  updatedRecords: DayRecord[];
  reconciledDeletedSerials?: string[];
  persistedToRemote: boolean;
  remoteError?: string;
}> {
  const category: StockCategoryId = VALID_ADMIN_STOCK_CATEGORIES.includes(
    input.category as StockCategoryId
  )
    ? (input.category as StockCategoryId)
    : 'battery';
  const serialNo = typeof input.serialNo === 'string' ? input.serialNo.trim() : '';
  if (!serialNo) throw new Error('Valid serialNo is required');

  const updates = input.updates;
  if (!updates || typeof updates !== 'object') {
    throw new Error('Updates payload is required');
  }
  const cleanDate = typeof updates.date === 'string' ? updates.date.trim() : '';
  if (!cleanDate) throw new Error('Date is required');
  if (!VALID_MOVEMENT_TYPES.includes(updates.type)) {
    throw new Error('Invalid movement type');
  }
  const cleanBranchId = typeof updates.branchId === 'string' ? updates.branchId.trim() : '';
  if (!BRANCHES.some((b) => b.id === cleanBranchId)) {
    throw new Error('Invalid branch selected');
  }

  const existing = await getSerialByCategory(category, serialNo);
  if (!existing) {
    throw new Error(`Serial "${serialNo}" not found in ${category}`);
  }
  const history = Array.isArray(existing.history) ? [...existing.history] : [];
  const idx = findMovementIndex(history, {
    eventId: input.eventId,
    timestamp: input.originalTimestamp,
    type: input.originalType,
    date: input.originalDate,
  });
  if (idx < 0) {
    throw new Error('Matching movement entry was not found');
  }

  const oldSerialNo = existing.serialNo;
  const requestedSerialNo =
    typeof updates.serialNo === 'string' ? updates.serialNo.trim().toUpperCase() : oldSerialNo;
  if (!requestedSerialNo) {
    throw new Error('Serial No. cannot be empty');
  }
  const isRenamed = requestedSerialNo !== oldSerialNo;
  if (isRenamed) {
    const collision = await getSerialByCategory(category, requestedSerialNo);
    if (collision && collision.serialNo.trim().toUpperCase() !== oldSerialNo.trim().toUpperCase()) {
      throw new Error(`Serial "${requestedSerialNo}" already exists in ${category}`);
    }
    if (collision && collision.serialNo !== oldSerialNo) {
      throw new Error(`Serial "${requestedSerialNo}" already exists in ${category}`);
    }
  }

  const { columns: categoryColumns } = await getCategoryLedgersAndColumnsServer(category);
  let nextModelId = existing.modelId;
  let nextModelName = existing.modelName;
  const reqModelId = typeof updates.modelId === 'string' ? updates.modelId.trim() : '';
  const reqModelName = typeof updates.modelName === 'string' ? updates.modelName.trim() : '';

  if (reqModelId || reqModelName) {
    if (reqModelId.toLowerCase() === 'repair') {
      nextModelId = 'repair';
      nextModelName = reqModelName || 'OLD / REPAIR';
    } else if (reqModelId.toLowerCase() === 'service') {
      nextModelId = 'service';
      nextModelName = reqModelName || 'SERVICE / OWN';
    } else {
      const matchedCol = categoryColumns.find(
        (c) =>
          (reqModelId && c.id.toLowerCase() === reqModelId.toLowerCase()) ||
          (reqModelName && c.name.toLowerCase() === reqModelName.toLowerCase())
      );
      if (matchedCol) {
        nextModelId = matchedCol.id;
        nextModelName = reqModelName || matchedCol.name;
      } else {
        nextModelId = reqModelId || existing.modelId;
        nextModelName = reqModelName || reqModelId || existing.modelName;
      }
    }
  }

  const nextBatchNo =
    updates.batchNo !== undefined
      ? updates.batchNo.trim() || undefined
      : existing.batchNo;
  const nextChassisNo =
    updates.chassisNo !== undefined
      ? updates.chassisNo.trim().toUpperCase() || undefined
      : existing.chassisNo;
  const nextMotorNo =
    updates.motorNo !== undefined
      ? updates.motorNo.trim().toUpperCase() || undefined
      : existing.motorNo;
  const nextControllerNo =
    updates.controllerNo !== undefined
      ? updates.controllerNo.trim().toUpperCase() || undefined
      : existing.controllerNo;
  const nextCurrentHolder =
    updates.currentHolderOrLocation !== undefined
      ? updates.currentHolderOrLocation.trim() || undefined
      : existing.currentHolderOrLocation;

  const targetEvt = history[idx];
  const oldBranchId = targetEvt.branchId || existing.branchId || DEFAULT_BRANCH_ID;
  const oldDate = targetEvt.date;
  const oldType = targetEvt.type;
  const oldModelId = existing.modelId;
  const oldModelName = existing.modelName;
  const oldBatchNo = existing.batchNo;
  const oldChassisNo = existing.chassisNo;
  const oldMotorNo = existing.motorNo;
  const oldControllerNo = existing.controllerNo;
  const oldTimestamp = targetEvt.timestamp;
  const oldCause = targetEvt.cause;
  const oldPartner = targetEvt.partner;
  const oldVehicleOrLocation = targetEvt.vehicleOrLocation;
  const oldPerformedBy = targetEvt.performedBy;

  const cleanPartner =
    updates.partner !== undefined ? updates.partner.trim() || undefined : targetEvt.partner;
  const cleanVehicleOrLocation =
    updates.vehicleOrLocation !== undefined
      ? updates.vehicleOrLocation.trim() || undefined
      : targetEvt.vehicleOrLocation;
  const cleanCause =
    typeof updates.cause === 'string' ? updates.cause.trim() : targetEvt.cause || '';
  const cleanNotes =
    updates.notes !== undefined ? updates.notes.trim() || undefined : targetEvt.notes;
  const cleanPerformedBy =
    typeof updates.performedBy === 'string'
      ? updates.performedBy.trim() || undefined
      : targetEvt.performedBy;

  history[idx] = {
    ...targetEvt,
    id: targetEvt.id || `evt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    date: cleanDate,
    type: updates.type,
    branchId: cleanBranchId,
    partner: cleanPartner,
    vehicleOrLocation: cleanVehicleOrLocation,
    cause: cleanCause,
    notes: cleanNotes,
    performedBy: cleanPerformedBy,
  };

  const updatedBase: BatterySerialItem = {
    ...existing,
    serialNo: requestedSerialNo,
    modelId: nextModelId,
    modelName: nextModelName,
    batchNo: nextBatchNo,
    chassisNo: nextChassisNo,
    motorNo: nextMotorNo,
    controllerNo: nextControllerNo,
    currentHolderOrLocation: nextCurrentHolder,
  };
  const recomputed = recomputeSerialFromHistory(updatedBase, history, 'admin');
  const saveRes = await overwriteSerialExact(category, recomputed);

  let deleteOldPersisted = true;
  let deleteOldError: string | undefined;
  if (isRenamed && (!isStrictRemoteRequired() || saveRes.persistedToRemote)) {
    let delRes: { success: boolean; persistedToRemote: boolean; remoteError?: string };
    if (category === 'battery') {
      delRes = await deleteSerial(oldSerialNo);
      if (!isStrictRemoteRequired() || delRes.persistedToRemote) {
        mirrorToLocalFile((local) => {
          if (local.serials && local.serials[oldSerialNo]) {
            delete local.serials[oldSerialNo];
          }
        });
      }
    } else if (category === 'charger') {
      delRes = await deleteChargerSerial(oldSerialNo);
    } else if (category === 'vehicle') {
      delRes = await deleteVehicleSerial(oldSerialNo);
    } else {
      const compCat: FactoryComponentCategoryId = isFactoryComponentCategory(category)
        ? category
        : 'chassis';
      delRes = await deleteComponentSerial(compCat, oldSerialNo);
    }
    deleteOldPersisted = delRes.persistedToRemote;
    deleteOldError = delRes.remoteError;
  }

  // Sync matching vehicle manufacturing logs if any vehicle/component serial metadata changed
  let mfgPersisted = true;
  let mfgError: string | undefined;
  if (
    category === 'vehicle' &&
    (!isStrictRemoteRequired() || saveRes.persistedToRemote)
  ) {
    try {
      const mfgLogs = await getAllManufacturingLogs();
      let mfgChanged = false;
      const nextMfgLogs: Record<string, ManufacturingRecord> = { ...mfgLogs };
      Object.entries(mfgLogs).forEach(([id, log]) => {
        if (!log) return;
        const matchesVehicle =
          log.vehicleSerialNo?.toUpperCase() === oldSerialNo.toUpperCase() ||
          (oldChassisNo && log.chassisNo?.toUpperCase() === oldChassisNo.toUpperCase());
        if (!matchesVehicle) return;
        mfgChanged = true;
        nextMfgLogs[id] = {
          ...log,
          modelId: nextModelId,
          modelName: nextModelName,
          colour: nextBatchNo || log.colour,
          vehicleSerialNo: requestedSerialNo,
          chassisNo: nextChassisNo || requestedSerialNo,
          motorNo: nextMotorNo ?? log.motorNo,
          controllerNo: nextControllerNo ?? log.controllerNo,
          ...(cleanNotes !== undefined ? { notes: cleanNotes } : {}),
        };
      });
      if (mfgChanged) {
        const mfgWrite = await writeMetadataValue(
          'manufacturing_logs',
          nextMfgLogs,
          `adminEditMfg:${requestedSerialNo}`
        );
        mfgPersisted = mfgWrite.persistedToRemote;
        mfgError = mfgWrite.remoteError;
        if (!isStrictRemoteRequired() || mfgWrite.persistedToRemote) {
          mirrorToLocalFile((local) => {
            local.manufacturingLogs = nextMfgLogs;
          });
        }
      }
    } catch {}
  }

  const ledgerNeedsSync =
    isRenamed ||
    oldDate !== cleanDate ||
    oldType !== updates.type ||
    oldBranchId !== cleanBranchId ||
    oldModelId !== nextModelId ||
    oldModelName !== nextModelName ||
    (category === 'vehicle' && (oldBatchNo || '') !== (nextBatchNo || '')) ||
    (oldChassisNo || '') !== (nextChassisNo || '') ||
    (oldMotorNo || '') !== (nextMotorNo || '') ||
    (oldControllerNo || '') !== (nextControllerNo || '') ||
    (oldPartner || '') !== (cleanPartner || '') ||
    (oldVehicleOrLocation || '') !== (cleanVehicleOrLocation || '') ||
    (oldCause || '') !== (cleanCause || '') ||
    (oldPerformedBy || '') !== (cleanPerformedBy || '');

  const updatedRecordMap = new Map<string, DayRecord>();
  let ledgerPersisted = true;
  let ledgerError: string | undefined;

  if (ledgerNeedsSync && (!isStrictRemoteRequired() || saveRes.persistedToRemote)) {
    const revRes = await reverseBranchLedgerDeltaServer({
      category,
      branchId: oldBranchId,
      date: oldDate,
      action: oldType,
      modelId: oldModelId,
      modelName: oldModelName,
      colour: category === 'vehicle' ? oldBatchNo : undefined,
      quantity: 1,
      serialNo: oldSerialNo,
      timestamp: oldTimestamp,
      cause: oldCause,
    });
    revRes.updatedRecords.forEach((rec) => {
      updatedRecordMap.set(`${rec.branchId || oldBranchId}__${rec.date}`, rec);
    });
    if (revRes.updatedRecords.length > 0 && !revRes.persistedToRemote) {
      ledgerPersisted = false;
      ledgerError = revRes.remoteError;
    }

    if (revRes.didReverseDelta) {
      const newDirection: 'in' | 'out' =
        updates.type === 'out' || updates.type === 'repair_out'
          ? 'out'
          : updates.type === 'in' || updates.type === 'repair_in'
          ? 'in'
          : revRes.removedTx && revRes.removedTx.quantity < 0
          ? 'out'
          : 'in';

      const applyRes = await applyBranchLedgerDeltaServer({
        category,
        branchId: cleanBranchId,
        date: cleanDate,
        action: updates.type,
        direction: newDirection,
        modelId: nextModelId,
        modelName: nextModelName,
        colour: category === 'vehicle' ? nextBatchNo : undefined,
        quantity: 1,
        serialNo: requestedSerialNo,
        chassisNo: nextChassisNo,
        motorNo: nextMotorNo,
        controllerNo: nextControllerNo,
        partner: cleanPartner || cleanVehicleOrLocation || undefined,
        cause: cleanCause || undefined,
        performedBy: cleanPerformedBy || 'admin',
        timestamp: history[idx].timestamp,
      });
      applyRes.updatedRecords.forEach((rec) => {
        updatedRecordMap.set(`${rec.branchId || cleanBranchId}__${rec.date}`, rec);
      });
      if (applyRes.updatedRecords.length > 0 && !applyRes.persistedToRemote) {
        ledgerPersisted = false;
        ledgerError = ledgerError || applyRes.remoteError;
      }
    }
  }

  const updatedRecords = Array.from(updatedRecordMap.values());
  const overallPersisted =
    saveRes.persistedToRemote &&
    (!isRenamed || deleteOldPersisted) &&
    mfgPersisted &&
    ledgerPersisted;
  const overallError = saveRes.remoteError || deleteOldError || mfgError || ledgerError;

  if (!isStrictRemoteRequired() || overallPersisted) {
    await logAudit('ADMIN_MOVEMENT_UPDATED', {
      category,
      serialNo: requestedSerialNo,
      ...(isRenamed ? { previousSerialNo: oldSerialNo } : {}),
      modelId: nextModelId,
      modelName: nextModelName,
      ...(nextBatchNo ? { batchNo: nextBatchNo } : {}),
      ...(nextChassisNo ? { chassisNo: nextChassisNo } : {}),
      ...(nextMotorNo ? { motorNo: nextMotorNo } : {}),
      ...(nextControllerNo ? { controllerNo: nextControllerNo } : {}),
      eventId: history[idx].id,
      date: cleanDate,
      type: updates.type,
      branchId: cleanBranchId,
      ledgerSyncedRecords: updatedRecords.length,
      performedBy: 'admin',
    });
  }

  const reconciled = await reconcileZeroStockAndExcessSerialsServer({
    categories: [category],
  }).catch(() => ({ removedCount: 0, removed: [] }));

  return {
    category,
    item: saveRes.item,
    ...(isRenamed ? { renamedFromSerialNo: oldSerialNo } : {}),
    updatedRecords,
    reconciledDeletedSerials: reconciled.removed.map((r) => r.serialNo),
    persistedToRemote: overallPersisted,
    remoteError: overallError,
  };
}

export async function adminDeleteSerialMovement(input: {
  category?: StockCategoryId;
  serialNo: string;
  eventId?: string;
  originalTimestamp?: string;
  originalType?: string;
  originalDate?: string;
}): Promise<{
  category: StockCategoryId;
  serialNo: string;
  deletedSerial: boolean;
  reconciledDeletedSerials?: string[];
  item?: BatterySerialItem;
  updatedRecords: DayRecord[];
  updatedChargerBoxes?: Record<string, ChargerBox>;
  persistedToRemote: boolean;
  remoteError?: string;
}> {
  const category: StockCategoryId = VALID_ADMIN_STOCK_CATEGORIES.includes(
    input.category as StockCategoryId
  )
    ? (input.category as StockCategoryId)
    : 'battery';
  const serialNo = typeof input.serialNo === 'string' ? input.serialNo.trim() : '';
  if (!serialNo) throw new Error('Valid serialNo is required');

  const existing = await getSerialByCategory(category, serialNo);
  if (!existing) {
    throw new Error(`Serial "${serialNo}" not found in ${category}`);
  }
  const history = Array.isArray(existing.history) ? [...existing.history] : [];
  const idx = findMovementIndex(history, {
    eventId: input.eventId,
    timestamp: input.originalTimestamp,
    type: input.originalType,
    date: input.originalDate,
  });
  if (idx < 0) {
    throw new Error('Matching movement entry was not found');
  }

  const removed = history[idx];
  const nextHistory = history.filter((_, i) => i !== idx);
  const removedBranchId = removed.branchId || existing.branchId || DEFAULT_BRANCH_ID;

  let serialPersisted = false;
  let serialRemoteError: string | undefined;
  let deletedSerial = false;
  let savedItem: BatterySerialItem | undefined;
  let updatedChargerBoxes: Record<string, ChargerBox> | undefined;

  if (nextHistory.length === 0) {
    let delRes: {
      success: boolean;
      persistedToRemote: boolean;
      remoteError?: string;
      updatedChargerBoxes?: Record<string, ChargerBox>;
    };
    if (category === 'battery') {
      delRes = await deleteSerial(existing.serialNo);
    } else if (category === 'charger') {
      delRes = await deleteChargerSerial(existing.serialNo);
    } else if (category === 'vehicle') {
      delRes = await deleteVehicleSerial(existing.serialNo);
    } else {
      const compCat: FactoryComponentCategoryId = isFactoryComponentCategory(category)
        ? category
        : 'chassis';
      delRes = await deleteComponentSerial(compCat, existing.serialNo);
    }
    deletedSerial = true;
    serialPersisted = delRes.persistedToRemote;
    serialRemoteError = delRes.remoteError;
    updatedChargerBoxes = delRes.updatedChargerBoxes;
  } else {
    const recomputed = recomputeSerialFromHistory(existing, nextHistory, 'admin');
    const saveRes = await overwriteSerialExact(category, recomputed);
    savedItem = saveRes.item;
    serialPersisted = saveRes.persistedToRemote;
    serialRemoteError = saveRes.remoteError;
  }

  let ledgerRes: {
    updatedRecords: DayRecord[];
    persistedToRemote: boolean;
    remoteError?: string;
  } = { updatedRecords: [], persistedToRemote: true };

  if (!isStrictRemoteRequired() || serialPersisted) {
    ledgerRes = await reverseBranchLedgerDeltaServer({
      category,
      branchId: removedBranchId,
      date: removed.date,
      action: removed.type,
      modelId: existing.modelId,
      modelName: existing.modelName,
      colour: category === 'vehicle' ? existing.batchNo : undefined,
      quantity: 1,
      serialNo: existing.serialNo,
      timestamp: removed.timestamp,
      cause: removed.cause,
    });
  }

  const reconciled = await reconcileZeroStockAndExcessSerialsServer({
    categories: [category],
    branchId: removedBranchId,
  }).catch(() => ({ removedCount: 0, removed: [] }));

  const persistedToRemote =
    serialPersisted && (ledgerRes.updatedRecords.length === 0 || ledgerRes.persistedToRemote);
  const remoteError = serialRemoteError || ledgerRes.remoteError;

  if (!isStrictRemoteRequired() || persistedToRemote) {
    await logAudit('ADMIN_MOVEMENT_DELETED', {
      category,
      serialNo: existing.serialNo,
      eventId: removed.id,
      date: removed.date,
      branchId: removedBranchId,
      deletedSerial,
      stockUndoneDays: ledgerRes.updatedRecords.length,
      performedBy: 'admin',
    });
  }

  return {
    category,
    serialNo: existing.serialNo,
    deletedSerial,
    reconciledDeletedSerials: reconciled.removed.map((r) => r.serialNo),
    ...(savedItem ? { item: savedItem } : {}),
    updatedRecords: ledgerRes.updatedRecords,
    ...(updatedChargerBoxes ? { updatedChargerBoxes } : {}),
    persistedToRemote,
    remoteError,
  };
}

export async function adminDeleteLedgerTransaction(input: {
  category?: StockCategoryId;
  branchId: string;
  date: string;
  txId: string;
}): Promise<{
  category: StockCategoryId;
  branchId: string;
  date: string;
  txId: string;
  updatedRecords: DayRecord[];
  serialUpdates: BatterySerialItem[];
  serialDeletions: string[];
  updatedChargerBoxes?: Record<string, ChargerBox>;
  persistedToRemote: boolean;
  remoteError?: string;
}> {
  const category: StockCategoryId = VALID_ADMIN_STOCK_CATEGORIES.includes(
    input.category as StockCategoryId
  )
    ? (input.category as StockCategoryId)
    : 'battery';
  const branchId = typeof input.branchId === 'string' ? input.branchId.trim() : '';
  const date = typeof input.date === 'string' ? input.date.trim() : '';
  const txId = typeof input.txId === 'string' ? input.txId.trim() : '';
  if (!branchId || !date || !txId) {
    throw new Error('category, branchId, date, and txId are required');
  }

  const { ledgersMap } = await getCategoryLedgersAndColumnsServer(category);
  const key = getBatteryRecordKey(branchId, date);
  const targetRec = ledgersMap[key];
  if (!targetRec) {
    throw new Error(`Ledger record not found for ${branchId} on ${date}`);
  }
  const tx = (targetRec.transactions || []).find((t) => t.id === txId);
  if (!tx) {
    throw new Error('Matching ledger transaction entry was not found');
  }

  const ledgerRes = await reverseBranchLedgerDeltaServer({
    category,
    branchId,
    date,
    action: tx.action,
    direction: tx.quantity < 0 ? 'out' : 'in',
    modelId: tx.modelId,
    modelName: tx.modelName,
    colour: tx.colour,
    quantity: Math.abs(Number(tx.quantity) || 0),
    txId,
    timestamp: tx.timestamp,
    cause: tx.cause,
  });

  const serialUpdates: BatterySerialItem[] = [];
  const serialDeletions: string[] = [];
  let updatedChargerBoxes: Record<string, ChargerBox> | undefined;
  let serialPersisted = true;
  let serialError: string | undefined;

  if (!isStrictRemoteRequired() || ledgerRes.persistedToRemote) {
    const matchTypes =
      tx.action === 'repair_in'
        ? ['repair_in', 'in']
        : tx.action === 'repair_out'
        ? ['repair_out', 'out']
        : tx.action === 'service'
        ? ['service', 'in', 'out']
        : tx.quantity < 0
        ? ['out', 'repair_out', 'service']
        : ['in', 'repair_in', 'service'];

    for (const sn of tx.serialNos || []) {
      const sRes = await removeSerialMovementEventForUndo(category, sn, {
        date: tx.date,
        branchId,
        types: matchTypes,
      });
      if (!sRes.persistedToRemote) {
        serialPersisted = false;
        if (sRes.remoteError) serialError = sRes.remoteError;
      }
      if (sRes.updatedChargerBoxes) {
        updatedChargerBoxes = sRes.updatedChargerBoxes;
      }
      if (sRes.deletedSerialNo) {
        serialDeletions.push(sRes.deletedSerialNo);
      } else if (sRes.updatedItem) {
        serialUpdates.push(sRes.updatedItem);
      }
    }
  }

  const reconciled = await reconcileZeroStockAndExcessSerialsServer({
    categories: [category],
    branchId,
  }).catch(() => ({ removedCount: 0, removed: [] }));
  reconciled.removed.forEach((r) => {
    if (!serialDeletions.includes(r.serialNo)) serialDeletions.push(r.serialNo);
  });

  const persistedToRemote = ledgerRes.persistedToRemote && serialPersisted;
  const remoteError = ledgerRes.remoteError || serialError;

  if (!isStrictRemoteRequired() || persistedToRemote) {
    await logAudit('ADMIN_TRANSACTION_DELETED', {
      category,
      branchId,
      date,
      txId,
      modelName: tx.modelName,
      quantity: tx.quantity,
      serialsAffected: (tx.serialNos || []).length,
      performedBy: 'admin',
    });
  }

  return {
    category,
    branchId,
    date,
    txId,
    updatedRecords: ledgerRes.updatedRecords,
    serialUpdates,
    serialDeletions,
    ...(updatedChargerBoxes ? { updatedChargerBoxes } : {}),
    persistedToRemote,
    remoteError,
  };
}

export async function adminDeleteBranchTransferWithUndo(
  transferId: string,
  actorLoginId?: string
): Promise<{
  deleted: BranchTransfer;
  category: StockCategoryId;
  transfers: BranchTransfer[];
  updatedRecords: DayRecord[];
  serialUpdates: BatterySerialItem[];
  serialDeletions: string[];
  updatedChargerBoxes?: Record<string, ChargerBox>;
  updatedChargerSerials?: Record<string, BatterySerialItem>;
  persistedToRemote: boolean;
  remoteError?: string;
}> {
  const cleanId = typeof transferId === 'string' ? transferId.trim() : '';
  if (!cleanId) throw createHttpError('Transfer ID is required', 400);
  const cleanActor = actorLoginId && actorLoginId.trim() ? actorLoginId.trim().toLowerCase() : 'admin';

  return withDbKeyLock('meta:branch_transfers', async () => {
  const existing = await getBranchTransfers();
  const target = existing.find((t) => t.id === cleanId);
  if (!target) {
    throw createHttpError('Transfer entry not found', 404);
  }

  const category: StockCategoryId = VALID_ADMIN_STOCK_CATEGORIES.includes(
    target.category as StockCategoryId
  )
    ? (target.category as StockCategoryId)
    : 'battery';

  // Full charger box transfers require atomic box + serial + ledger + transfer consistency
  if (target.isFullBoxTransfer || target.boxId) {
    if (
      target.status !== 'pending' ||
      (target.items || []).some((it) => it && (it.received || it.discarded))
    ) {
      throw createHttpError(
        'Received or partially processed full charger box transfers cannot be undone directly because completed box movements must remain consistent.',
        409
      );
    }

    const boxId = target.boxId || target.items?.[0]?.boxId || '';
    const nowIso = new Date().toISOString();
    const boxUndoRes = await withAtomicChargerBoxStore(
      'adminUndoPendingFullBoxTransfer',
      async (store) => {
        const box = store.chargerBoxes[boxId];
        if (!box) {
          throw createHttpError(
            `Charger box "${target.boxCode || boxId}" not found for transfer undo.`,
            409
          );
        }
        if (box.activeTransferId && box.activeTransferId !== target.id) {
          throw createHttpError(
            `Charger box ${box.boxCode} is linked to a different active transfer and cannot be undone.`,
            409
          );
        }
        if (box.status !== 'in_transit') {
          throw createHttpError(
            `Charger box ${box.boxCode} is no longer in transit (current status: ${box.status}).`,
            409
          );
        }

        const serialNos = (box.serialNos || []).map((s) => normalizeChargerSerial(s));
        const fromBranchName =
          BRANCHES.find((b) => b.id === target.fromBranchId)?.name || target.fromBranchName;
        const toBranchName =
          BRANCHES.find((b) => b.id === target.toBranchId)?.name || target.toBranchName;
        const causeStr = `Admin undo of pending full-box transfer ${target.id} (${box.boxCode}); restored ${serialNos.length} chargers to ${fromBranchName}`;

        const nextSerials = { ...store.chargerSerials };
        const updatedSerialList: BatterySerialItem[] = [];
        for (const sn of serialNos) {
          const prevSer = nextSerials[sn];
          if (!prevSer) continue;
          const hist: BatteryMovementEvent[] = Array.isArray(prevSer.history)
            ? [...prevSer.history]
            : [];
          hist.push({
            id: `evt_box_undo_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            timestamp: nowIso,
            date: target.date || getIndianTodayDateServer(),
            type: 'in',
            cause: causeStr,
            partner: toBranchName,
            vehicleOrLocation: fromBranchName,
            branchId: target.fromBranchId,
            performedBy: cleanActor,
          });
          const restored: BatterySerialItem = {
            ...prevSer,
            serialNo: sn,
            branchId: target.fromBranchId,
            boxId: box.id,
            boxCode: box.boxCode,
            status: 'in_stock',
            outwardDate: undefined,
            outwardCause: undefined,
            outwardPartner: undefined,
            lastUpdatedBy: cleanActor,
            currentHolderOrLocation: fromBranchName,
            history: hist,
          };
          nextSerials[sn] = restored;
          updatedSerialList.push(restored);
        }

        // Reverse source branch outward ledger delta on the transfer date without removing audit history
        const nextLedgers = { ...store.chargerLedgers };
        const ledgerDate = target.date || getIndianTodayDateServer();
        const ledgerKey = getBatteryRecordKey(target.fromBranchId, ledgerDate);
        const baseLedger = buildOrCarryForwardChargerLedger(
          nextLedgers,
          target.fromBranchId,
          ledgerDate,
          store.chargerColumns
        );
        const prevOut = Number(baseLedger.outStock?.[box.modelId] || 0);
        const updatedLedger: DayRecord = {
          ...baseLedger,
          date: ledgerDate,
          branchId: target.fromBranchId,
          outStock: {
            ...baseLedger.outStock,
            [box.modelId]: prevOut + serialNos.length,
          },
          lastModified: nowIso,
          lastModifiedBy: cleanActor,
          transactions: [
            ...(Array.isArray(baseLedger.transactions) ? baseLedger.transactions : []),
            {
              id: `tx_box_undo_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              timestamp: nowIso,
              date: ledgerDate,
              branchId: target.fromBranchId,
              category: 'charger' as const,
              action: 'in' as const,
              modelId: box.modelId,
              modelName: box.modelName,
              quantity: serialNos.length,
              cause: causeStr,
              partner: toBranchName,
              serialNos,
              performedBy: cleanActor,
            },
          ].slice(-500),
        };
        nextLedgers[ledgerKey] = updatedLedger;

        const candidateBox: ChargerBox = {
          ...box,
          status: 'full',
          activeTransferId: undefined,
          destinationBranchId: undefined,
          updatedAt: nowIso,
        };
        const summary = computeChargerBoxSummary(candidateBox, nextSerials);
        const updatedBox: ChargerBox = {
          ...candidateBox,
          status: summary.status,
        };
        const nextBoxes = { ...store.chargerBoxes, [box.id]: updatedBox };

        const undoTx: ChargerBoxTransaction = {
          id: `btx_undo_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          boxId: box.id,
          boxCode: box.boxCode,
          transactionType: 'box_transfer_reject',
          sourceBranchId: target.fromBranchId,
          destinationBranchId: target.toBranchId,
          referenceNumber: target.referenceNumber,
          transferId: target.id,
          partner: toBranchName,
          remarks: causeStr,
          serialNos,
          quantity: serialNos.length,
          date: ledgerDate,
          performedBy: cleanActor,
          status: 'completed',
          createdAt: nowIso,
        };
        const nextBoxTx = [undoTx, ...store.chargerBoxTransactions].slice(0, 1000);
        const nextTransfers = store.branchTransfers.filter((t) => t.id !== target.id);

        return {
          updates: [
            { key: 'charger_boxes', value: nextBoxes },
            { key: 'charger_box_transactions', value: nextBoxTx },
            { key: 'charger_serials', value: nextSerials },
            { key: 'charger_ledgers', value: nextLedgers },
            { key: 'branch_transfers', value: nextTransfers },
          ],
          value: {
            boxes: nextBoxes,
            boxTransactions: nextBoxTx,
            serials: nextSerials,
            updatedSerialList,
            ledgers: nextLedgers,
            updatedLedger,
            transfers: nextTransfers,
            boxId: box.id,
            boxCode: box.boxCode,
          },
        };
      }
    );

    if (isStrictRemoteRequired() && !boxUndoRes.persistedToRemote) {
      const activeTx = pgTxStorage.getStore();
      if (activeTx) activeTx.aborted = true;
      return {
        deleted: target,
        category,
        transfers: existing,
        updatedRecords: [],
        serialUpdates: [],
        serialDeletions: [],
        persistedToRemote: false,
        remoteError: boxUndoRes.remoteError || 'Remote database delete failed',
      };
    }

    try {
      await recordSyncTombstone('transfer', target.id, target.fromBranchId, 'charger');
    } catch (err: any) {
      if (isStrictRemoteRequired()) {
        const activeTx = pgTxStorage.getStore();
        if (activeTx) activeTx.aborted = true;
        return {
          deleted: target,
          category,
          transfers: existing,
          updatedRecords: [],
          serialUpdates: [],
          serialDeletions: [],
          persistedToRemote: false,
          remoteError: err?.message || 'Tombstone persistence failed',
        };
      }
    }

    if (!isStrictRemoteRequired() || boxUndoRes.persistedToRemote) {
      mirrorToLocalFile((local) => {
        local.chargerBoxes = boxUndoRes.value.boxes;
        local.chargerBoxTransactions = boxUndoRes.value.boxTransactions;
        local.chargerSerials = boxUndoRes.value.serials;
        local.chargerLedgers = boxUndoRes.value.ledgers;
        local.branchTransfers = boxUndoRes.value.transfers;
      });
      await logAudit('ADMIN_TRANSFER_DELETED_UNDO', {
        transferId: cleanId,
        category,
        fromBranchId: target.fromBranchId,
        toBranchId: target.toBranchId,
        date: target.date,
        isFullBoxTransfer: true,
        boxId: boxUndoRes.value.boxId,
        boxCode: boxUndoRes.value.boxCode,
        updatedLedgerDays: 1,
        performedBy: cleanActor,
      });
    }

    return {
      deleted: target,
      category,
      transfers: boxUndoRes.value.transfers,
      updatedRecords: [boxUndoRes.value.updatedLedger],
      serialUpdates: boxUndoRes.value.updatedSerialList,
      serialDeletions: [],
      updatedChargerBoxes: boxUndoRes.value.boxes,
      updatedChargerSerials: boxUndoRes.value.serials,
      persistedToRemote: boxUndoRes.persistedToRemote,
      remoteError: boxUndoRes.remoteError,
    };
  }

  const updatedMap = new Map<string, DayRecord>();
  const serialUpdatesMap = new Map<string, BatterySerialItem>();
  const serialDeletionsSet = new Set<string>();
  const processedReceiveSerials = new Set<string>();
  const processedSendSerials = new Set<string>();
  let allRemoteOk = true;
  let firstError: string | undefined;

  const { ledgersMap } = await getCategoryLedgersAndColumnsServer(category);

  for (const item of target.items || []) {
    const qty = Math.max(0, Math.floor(Number(item.quantity) || 0));
    if (qty <= 0) continue;

    // 1. If item was received on destination branch (and NOT discarded), undo destination IN stock & serial IN event
    if (item.received && !item.discarded && target.toBranchId) {
      let receiverDate = '';

      for (const sn of item.serialNos || []) {
        const ser =
          (await getSerialByCategory(category, sn.trim().toUpperCase())) ||
          (await getSerialByCategory(category, sn.trim()));
        const matchEvt = [...(ser?.history || [])]
          .reverse()
          .find(
            (e) =>
              (e.branchId || DEFAULT_BRANCH_ID) === target.toBranchId &&
              (e.type === 'in' || e.type === 'repair_in' || e.type === 'service') &&
              toIsoDateServer(e.date) >= toIsoDateServer(target.date)
          );
        if (matchEvt?.date) {
          receiverDate = matchEvt.date;
          break;
        }
      }

      if (!receiverDate) {
        const itemSerialSet = new Set((item.serialNos || []).map((s) => s.trim().toUpperCase()));
        const fromIso = toIsoDateServer(target.date);
        const branchCandidates = Object.values(ledgersMap)
          .filter(
            (r) =>
              (r.branchId || DEFAULT_BRANCH_ID) === target.toBranchId &&
              toIsoDateServer(r.date) >= fromIso
          )
          .sort((a, b) => toIsoDateServer(a.date).localeCompare(toIsoDateServer(b.date)));

        for (const rec of branchCandidates) {
          const hit = (rec.transactions || []).some((t) => {
            if (t.quantity <= 0) return false;
            if (itemSerialSet.size > 0 && (t.serialNos || []).some((s) => itemSerialSet.has(s.trim().toUpperCase()))) {
              return true;
            }
            const sameModel = t.modelId === item.modelId || t.modelName === item.modelName;
            const mentionsSource =
              typeof t.cause === 'string' &&
              target.fromBranchName &&
              t.cause.toLowerCase().includes(target.fromBranchName.toLowerCase());
            return sameModel && mentionsSource;
          });
          if (hit) {
            receiverDate = rec.date;
            break;
          }
        }
      }

      if (!receiverDate) {
        receiverDate = item.receivedAt
          ? formatIsoToIstDateServer(item.receivedAt)
          : target.receivedAt
          ? formatIsoToIstDateServer(target.receivedAt)
          : target.date;
      }

      const rcvAction =
        item.modelId === 'repair'
          ? 'repair_in'
          : item.modelId === 'service'
          ? 'service'
          : 'in';

      const rcvUndo = await reverseBranchLedgerDeltaServer({
        category,
        branchId: target.toBranchId,
        date: receiverDate,
        action: rcvAction,
        direction: 'in',
        modelId: item.modelId,
        modelName: item.modelName,
        colour: category === 'vehicle' ? item.batchNo : undefined,
        quantity: qty,
        cause: target.fromBranchName,
      });
      if (!rcvUndo.persistedToRemote) {
        allRemoteOk = false;
        if (!firstError && rcvUndo.remoteError) firstError = rcvUndo.remoteError;
      }
      rcvUndo.updatedRecords.forEach((r) => {
        updatedMap.set(getBatteryRecordKey(r.branchId || target.toBranchId, r.date), r);
      });

      for (const sn of item.serialNos || []) {
        const normSn = typeof sn === 'string' ? sn.trim().toUpperCase() : '';
        if (!normSn || processedReceiveSerials.has(normSn)) continue;
        processedReceiveSerials.add(normSn);
        const sRes = await removeSerialMovementEventForUndo(category, sn, {
          date: receiverDate,
          branchId: target.toBranchId,
          types: ['in', 'repair_in', 'service'],
        });
        if (!sRes.persistedToRemote) {
          allRemoteOk = false;
          if (!firstError && sRes.remoteError) firstError = sRes.remoteError;
        }
        if (sRes.deletedSerialNo) {
          serialDeletionsSet.add(sRes.deletedSerialNo);
          serialUpdatesMap.delete(sRes.deletedSerialNo);
        } else if (sRes.updatedItem && !serialDeletionsSet.has(sRes.updatedItem.serialNo)) {
          serialUpdatesMap.set(sRes.updatedItem.serialNo, sRes.updatedItem);
        }
      }
    }

    // 2. For normal dispatches (not a discard-return), undo sender OUT stock & serial OUT event
    if (!target.isDiscardReturn && target.fromBranchId) {
      const sendAction =
        item.modelId === 'repair'
          ? 'repair_out'
          : item.modelId === 'service'
          ? 'service'
          : 'out';

      const sendUndo = await reverseBranchLedgerDeltaServer({
        category,
        branchId: target.fromBranchId,
        date: target.date,
        action: sendAction,
        direction: 'out',
        modelId: item.modelId,
        modelName: item.modelName,
        colour: category === 'vehicle' ? item.batchNo : undefined,
        quantity: qty,
        cause: target.toBranchName,
      });
      if (!sendUndo.persistedToRemote) {
        allRemoteOk = false;
        if (!firstError && sendUndo.remoteError) firstError = sendUndo.remoteError;
      }
      sendUndo.updatedRecords.forEach((r) => {
        updatedMap.set(getBatteryRecordKey(r.branchId || target.fromBranchId, r.date), r);
      });

      for (const sn of item.serialNos || []) {
        const normSn = typeof sn === 'string' ? sn.trim().toUpperCase() : '';
        if (!normSn || processedSendSerials.has(normSn)) continue;
        processedSendSerials.add(normSn);
        const sRes = await removeSerialMovementEventForUndo(category, sn, {
          date: target.date,
          branchId: target.fromBranchId,
          types: ['out', 'repair_out', 'service'],
        });
        if (!sRes.persistedToRemote) {
          allRemoteOk = false;
          if (!firstError && sRes.remoteError) firstError = sRes.remoteError;
        }
        if (sRes.deletedSerialNo) {
          serialDeletionsSet.add(sRes.deletedSerialNo);
          serialUpdatesMap.delete(sRes.deletedSerialNo);
        } else if (sRes.updatedItem && !serialDeletionsSet.has(sRes.updatedItem.serialNo)) {
          serialUpdatesMap.set(sRes.updatedItem.serialNo, sRes.updatedItem);
        }
      }
    }
  }

  if (isStrictRemoteRequired() && !allRemoteOk) {
    const activeTx = pgTxStorage.getStore();
    if (activeTx) {
      activeTx.aborted = true;
    }
    return {
      deleted: target,
      category,
      transfers: existing,
      updatedRecords: [],
      serialUpdates: [],
      serialDeletions: [],
      persistedToRemote: false,
      remoteError: firstError || 'Remote database delete failed',
    };
  }

  const delTransferRes = await deleteBranchTransfer(cleanId, { internalAdminUndo: true });
  if (isStrictRemoteRequired() && !delTransferRes.persistedToRemote) {
    const activeTx = pgTxStorage.getStore();
    if (activeTx) {
      activeTx.aborted = true;
    }
    return {
      deleted: target,
      category,
      transfers: existing,
      updatedRecords: [],
      serialUpdates: [],
      serialDeletions: [],
      persistedToRemote: false,
      remoteError: delTransferRes.remoteError || firstError || 'Tombstone persistence failed',
    };
  }

  let reconciled: {
    removedCount: number;
    removed: Array<{ category: StockCategoryId; branchId: string; serialNo: string; modelId: string }>;
  } = { removedCount: 0, removed: [] };
  try {
    reconciled = await reconcileZeroStockAndExcessSerialsServer({
      categories: [category],
      confirmedByAdmin: true,
    });
  } catch (err: any) {
    if (err instanceof ConcurrentWriteConflictError) {
      throw err;
    }
    if (isStrictRemoteRequired()) {
      const activeTx = pgTxStorage.getStore();
      if (activeTx) {
        activeTx.aborted = true;
      }
      return {
        deleted: target,
        category,
        transfers: existing,
        updatedRecords: [],
        serialUpdates: [],
        serialDeletions: [],
        persistedToRemote: false,
        remoteError: err?.message || 'Tombstone persistence failed',
      };
    }
  }
  reconciled.removed.forEach((r) => {
    serialDeletionsSet.add(r.serialNo);
    serialUpdatesMap.delete(r.serialNo);
  });

  const persistedToRemote = delTransferRes.persistedToRemote && allRemoteOk;
  const remoteError = delTransferRes.remoteError || firstError;
  const updatedRecords = Array.from(updatedMap.values());

  if (!isStrictRemoteRequired() || persistedToRemote) {
    await logAudit('ADMIN_TRANSFER_DELETED_UNDO', {
      transferId: cleanId,
      category,
      fromBranchId: target.fromBranchId,
      toBranchId: target.toBranchId,
      date: target.date,
      updatedLedgerDays: updatedRecords.length,
      performedBy: cleanActor,
    });
  }

  return {
    deleted: target,
    category,
    transfers: delTransferRes.transfers,
    updatedRecords,
    serialUpdates: Array.from(serialUpdatesMap.values()),
    serialDeletions: Array.from(serialDeletionsSet),
    persistedToRemote,
    remoteError,
  };
  });
}

export async function adminUpdateBranchTransfer(input: {
  transferId: string;
  date: string;
  fromBranchId: string;
  toBranchId: string;
  status: 'pending' | 'partial' | 'received';
  category?: StockCategoryId;
  partner?: string;
  notes?: string;
  items?: Array<{ id?: string; modelId: string; modelName: string; quantity: number; received?: boolean }>;
}): Promise<{
  updated: BranchTransfer;
  transfers: BranchTransfer[];
  persistedToRemote: boolean;
  remoteError?: string;
}> {
  const transferId = typeof input.transferId === 'string' ? input.transferId.trim() : '';
  if (!transferId) throw new Error('transferId is required');

  const fromBranch = BRANCHES.find((b) => b.id === input.fromBranchId);
  const toBranch = BRANCHES.find((b) => b.id === input.toBranchId);
  if (!fromBranch || !toBranch) throw new Error('Valid source and destination branches are required');
  if (fromBranch.id === toBranch.id) {
    throw new Error('From branch and To branch must be different');
  }
  const cleanDate = typeof input.date === 'string' ? input.date.trim() : '';
  if (!cleanDate) throw new Error('Date is required');
  if (!['pending', 'partial', 'received'].includes(input.status)) {
    throw new Error('Invalid transfer status');
  }

  return withDbKeyLock('meta:branch_transfers', async () => {
    await assertRemoteDbReadyIfConfigured();
    const existing = await getBranchTransfers();
    const idx = existing.findIndex((t) => t.id === transferId);
    if (idx < 0) {
      throw new Error('Transfer entry not found');
    }

    const current = existing[idx];
    const nextCategory =
      input.category && ALL_FACTORY_CATEGORIES.includes(input.category)
        ? input.category
        : current.category;

    let nextItems: BranchTransferItem[] = current.items || [];
    if (Array.isArray(input.items) && input.items.length > 0) {
      nextItems = input.items.map((it, i) => {
        const qty = Number(it.quantity);
        if (!it.modelName?.trim() || !Number.isFinite(qty) || qty <= 0) {
          throw new Error('Each transfer item must have a model name and positive quantity');
        }
        const matchedPrev = current.items.find((p) => p.id === it.id);
        return {
          ...(matchedPrev || {}),
          id: it.id || matchedPrev?.id || `item_${Date.now()}_${i}`,
          modelId: String(it.modelId || matchedPrev?.modelId || it.modelName).trim(),
          modelName: String(it.modelName).trim(),
          quantity: Math.floor(qty),
          received: input.status === 'received' ? true : input.status === 'pending' ? false : Boolean(it.received ?? matchedPrev?.received),
        };
      });
    } else if (input.status === 'received') {
      nextItems = nextItems.map((it) => ({
        ...it,
        received: true,
        receivedAt: it.receivedAt || new Date().toISOString(),
      }));
    } else if (input.status === 'pending') {
      nextItems = nextItems.map((it) => ({
        ...it,
        received: false,
        receivedAt: undefined,
      }));
    }

    const updated: BranchTransfer = {
      ...current,
      date: cleanDate,
      fromBranchId: fromBranch.id,
      fromBranchName: fromBranch.name,
      toBranchId: toBranch.id,
      toBranchName: toBranch.name,
      category: nextCategory,
      status: input.status,
      partner: typeof input.partner === 'string' ? input.partner.trim() || undefined : current.partner,
      notes: typeof input.notes === 'string' ? input.notes.trim() || undefined : current.notes,
      items: nextItems,
      receivedAt:
        input.status === 'received'
          ? current.receivedAt || new Date().toISOString()
          : input.status === 'pending'
          ? undefined
          : current.receivedAt,
    };

    const nextList = [...existing];
    nextList[idx] = updated;
    const saveRes = await saveBranchTransfersList(nextList);

    if (!isStrictRemoteRequired() || saveRes.persistedToRemote) {
      await logAudit('ADMIN_TRANSFER_UPDATED', {
        transferId,
        fromBranchId: updated.fromBranchId,
        toBranchId: updated.toBranchId,
        status: updated.status,
        date: updated.date,
        performedBy: 'admin',
      });
    }

    return {
      updated,
      transfers: nextList,
      persistedToRemote: saveRes.persistedToRemote,
      remoteError: saveRes.remoteError,
    };
  });
}

export async function factoryResetAllData(): Promise<{
  success: boolean;
  resetEpoch: string;
  todayIST: string;
  branchesInitialized: number;
  cloudSpace?: CloudinaryBackupResult;
}> {
  await assertRemoteDbReadyIfConfigured();

  const todayIST = getIndianTodayDateServer();
  const resetEpoch = new Date().toISOString();

  const freshRecords: Record<string, DayRecord> = {};
  const freshChargerLedgers: Record<string, DayRecord> = {};
  const freshVehicleLedgers: Record<string, DayRecord> = {};
  for (const branch of BRANCHES) {
    const rec = buildEmptyServerDayRecord(todayIST, branch.id, DEFAULT_BATTERY_COLUMNS, resetEpoch, true, true);
    rec.notes = `Fresh register started on ${todayIST} (Factory Reset)`;
    freshRecords[getBatteryRecordKey(branch.id, todayIST)] = rec;

    const chgRec = buildEmptyServerDayRecord(todayIST, branch.id, DEFAULT_CHARGER_COLUMNS, resetEpoch, true);
    chgRec.notes = `Fresh register started on ${todayIST} (Factory Reset)`;
    freshChargerLedgers[getBatteryRecordKey(branch.id, todayIST)] = chgRec;

    const vehRec = buildEmptyServerDayRecord(todayIST, branch.id, DEFAULT_VEHICLE_COLUMNS, resetEpoch, true);
    vehRec.notes = `Fresh register started on ${todayIST} (Factory Reset)`;
    freshVehicleLedgers[getBatteryRecordKey(branch.id, todayIST)] = vehRec;
  }

  const prevLocal = isStrictRemoteRequired() ? ({} as Partial<DatabaseState>) : readLocalFile();

  const freshState: DatabaseState = {
    records: freshRecords,
    columns: DEFAULT_BATTERY_COLUMNS,
    teamMembers: DEFAULT_TEAM_MEMBERS,
    serials: {},
    chargerLedgers: freshChargerLedgers,
    chargerColumns: DEFAULT_CHARGER_COLUMNS,
    chargerSerials: {},
    chargerBoxes: {},
    chargerBoxTransactions: [],
    vehicleLedgers: freshVehicleLedgers,
    vehicleColumns: DEFAULT_VEHICLE_COLUMNS,
    vehicleSerials: {},
    chassisLedgers: {
      [getBatteryRecordKey(FACTORY_BRANCH_ID, todayIST)]: buildEmptyServerDayRecord(
        todayIST,
        FACTORY_BRANCH_ID,
        DEFAULT_CHASSIS_COLUMNS,
        resetEpoch,
        true
      ),
    },
    chassisColumns: DEFAULT_CHASSIS_COLUMNS,
    chassisSerials: {},
    motorLedgers: {
      [getBatteryRecordKey(FACTORY_BRANCH_ID, todayIST)]: buildEmptyServerDayRecord(
        todayIST,
        FACTORY_BRANCH_ID,
        DEFAULT_MOTOR_COLUMNS,
        resetEpoch,
        true
      ),
    },
    motorColumns: DEFAULT_MOTOR_COLUMNS,
    motorSerials: {},
    controllerLedgers: {
      [getBatteryRecordKey(FACTORY_BRANCH_ID, todayIST)]: buildEmptyServerDayRecord(
        todayIST,
        FACTORY_BRANCH_ID,
        DEFAULT_CONTROLLER_COLUMNS,
        resetEpoch,
        true
      ),
    },
    controllerColumns: DEFAULT_CONTROLLER_COLUMNS,
    controllerSerials: {},
    manufacturingLogs: {},
    chargerRecords: {},
    vehicleRecords: {},
    branchTransfers: [],
    resetEpoch,
    resetDateIST: todayIST,
    adminCredentials: prevLocal.adminCredentials,
    branchCredentials: prevLocal.branchCredentials,
    sessionSecrets: prevLocal.sessionSecrets,
    revokedAdminTokens: prevLocal.revokedAdminTokens,
    apiRateLimits: prevLocal.apiRateLimits,
    logs: [
      {
        action: 'FACTORY_RESET',
        timestamp: resetEpoch,
        details: `Factory reset all stock data and history; starting fresh from ${todayIST}`,
      },
    ],
  };

  if (isPostgresConnected && pgPool || (isSupabaseReady && supabaseClient)) {
    try {
      const stockRecordsPayload = Object.entries(freshRecords).map(([date, data]) => ({ date, data }));
      const metaPairsPayload: Array<[string, any]> = [
        ['columns', DEFAULT_BATTERY_COLUMNS],
        ['team_members', DEFAULT_TEAM_MEMBERS],
        ['charger_ledgers', freshChargerLedgers],
        ['charger_columns', DEFAULT_CHARGER_COLUMNS],
        ['charger_serials', {}],
        ['charger_boxes', {}],
        ['charger_box_transactions', []],
        ['vehicle_ledgers', freshVehicleLedgers],
        ['vehicle_columns', DEFAULT_VEHICLE_COLUMNS],
        ['vehicle_serials', {}],
        ['chassis_ledgers', freshState.chassisLedgers],
        ['chassis_columns', DEFAULT_CHASSIS_COLUMNS],
        ['chassis_serials', {}],
        ['motor_ledgers', freshState.motorLedgers],
        ['motor_columns', DEFAULT_MOTOR_COLUMNS],
        ['motor_serials', {}],
        ['controller_ledgers', freshState.controllerLedgers],
        ['controller_columns', DEFAULT_CONTROLLER_COLUMNS],
        ['controller_serials', {}],
        ['manufacturing_logs', {}],
        ['charger_records', {}],
        ['vehicle_records', {}],
        ['branch_transfers', []],
        ['system_meta', { resetEpoch, resetDateIST: todayIST }],
      ];
      const metadataEntries = metaPairsPayload.map(([key, data]) => ({ key, data }));
      await callRemoteRpc('rpc_factory_reset_all', {
        resetEpoch,
        todayIST,
        stockRecords: stockRecordsPayload,
        metadataEntries,
      });
      lastVerifiedAt = new Date().toISOString();
      supabaseLastError = '';
    } catch (err: any) {
      if (err instanceof ConcurrentWriteConflictError) {
        throw err;
      }
      const msg = markRemoteDbFailure(isPostgresConnected ? 'postgresql' : 'supabase', err);
      throw new RemoteDbUnavailableError(`Factory reset failed: ${msg}`);
    }
  }

  currentResetEpoch = resetEpoch;
  currentResetDateIST = todayIST;
  writeLocalFile(freshState);

  const freshSnapshot = {
    version: 1,
    app: 'battery-stock-register',
    reason: 'factory_reset',
    exportedAt: resetEpoch,
    resetEpoch,
    stats: {
      records: Object.keys(freshRecords).length,
      serials: 0,
      chargerLedgers: Object.keys(freshChargerLedgers).length,
      chargerSerials: 0,
      chargerBoxes: 0,
      chargerBoxTransactions: 0,
      vehicleLedgers: Object.keys(freshVehicleLedgers).length,
      vehicleSerials: 0,
      chargers: 0,
      vehicles: 0,
      transfers: 0,
    },
    state: {
      records: freshRecords,
      columns: DEFAULT_BATTERY_COLUMNS,
      teamMembers: DEFAULT_TEAM_MEMBERS,
      serials: {},
      chargerLedgers: freshChargerLedgers,
      chargerColumns: DEFAULT_CHARGER_COLUMNS,
      chargerSerials: {},
      chargerBoxes: {},
      chargerBoxTransactions: [],
      vehicleLedgers: freshVehicleLedgers,
      vehicleColumns: DEFAULT_VEHICLE_COLUMNS,
      vehicleSerials: {},
      chargerRecords: {},
      vehicleRecords: {},
      branchTransfers: [],
    },
  };
  const freshExcelBuffer = buildStockDatabaseExcelBuffer(freshSnapshot.state);
  const freshSerialExcelBuffer = buildSerialHistoryExcelBuffer(freshSnapshot.state);
  const cloudSpace = await purgeAndResetCloudSpace(
    freshSnapshot,
    freshExcelBuffer,
    freshSerialExcelBuffer
  );

  return {
    success: true,
    resetEpoch,
    todayIST,
    branchesInitialized: BRANCHES.length,
    cloudSpace,
  };
}

export async function factoryResetBranchData(branchId: string): Promise<{
  success: boolean;
  scope: 'branch';
  branchId: string;
  branchName: string;
  todayIST: string;
  resetEpoch?: string;
  summary: string;
}> {
  const cleanBranchId = typeof branchId === 'string' ? branchId.trim() : '';
  const branch = BRANCHES.find((b) => b.id === cleanBranchId);
  if (!branch) {
    throw new Error('Valid branchId is required');
  }

  await assertRemoteDbReadyIfConfigured();

  const todayIST = getIndianTodayDateServer();
  const nowIso = new Date().toISOString();
  const freshKey = getBatteryRecordKey(cleanBranchId, todayIST);
  const isFactory = cleanBranchId === FACTORY_BRANCH_ID;

  const [
    allRecords,
    batteryCols,
    allSerials,
    allChargerLedgers,
    chargerCols,
    allChargerSerials,
    allChargerRecords,
    allVehicleLedgers,
    vehicleCols,
    allVehicleSerials,
    allVehicleRecords,
    branchTransfers,
    chassisCols,
    motorCols,
    controllerCols,
  ] = await Promise.all([
    getAllRecords(),
    getColumns(),
    getAllSerials(),
    getAllChargerLedgers(),
    getChargerColumns(),
    getAllChargerSerials(),
    getChargerRecords(),
    getAllVehicleLedgers(),
    getVehicleColumns(),
    getAllVehicleSerials(),
    getVehicleRecords(),
    getBranchTransfers(),
    isFactory ? getComponentColumns('chassis').catch(() => DEFAULT_CHASSIS_COLUMNS) : Promise.resolve(DEFAULT_CHASSIS_COLUMNS),
    isFactory ? getComponentColumns('motor').catch(() => DEFAULT_MOTOR_COLUMNS) : Promise.resolve(DEFAULT_MOTOR_COLUMNS),
    isFactory ? getComponentColumns('controller').catch(() => DEFAULT_CONTROLLER_COLUMNS) : Promise.resolve(DEFAULT_CONTROLLER_COLUMNS),
  ]);

  const activeBatteryCols = batteryCols.length > 0 ? batteryCols : DEFAULT_BATTERY_COLUMNS;
  const activeChargerCols = chargerCols.length > 0 ? chargerCols : DEFAULT_CHARGER_COLUMNS;
  const activeVehicleCols = vehicleCols.length > 0 ? vehicleCols : DEFAULT_VEHICLE_COLUMNS;

  const freshBatteryRec = buildEmptyServerDayRecord(todayIST, cleanBranchId, activeBatteryCols, nowIso, true, true);
  freshBatteryRec.notes = `Fresh register started on ${todayIST} (Branch Factory Reset: ${branch.name})`;

  const freshChargerRec = buildEmptyServerDayRecord(todayIST, cleanBranchId, activeChargerCols, nowIso, true);
  freshChargerRec.notes = `Fresh register started on ${todayIST} (Branch Factory Reset: ${branch.name})`;

  const freshVehicleRec = buildEmptyServerDayRecord(todayIST, cleanBranchId, activeVehicleCols, nowIso, true);
  freshVehicleRec.notes = `Fresh register started on ${todayIST} (Branch Factory Reset: ${branch.name})`;

  const recordKeysToDelete: string[] = [];
  const nextRecords: Record<string, DayRecord> = {};
  Object.entries(allRecords).forEach(([k, rec]) => {
    const recBranch = rec?.branchId || parseBatteryRecordKey(k).branchId;
    if (recBranch === cleanBranchId) {
      recordKeysToDelete.push(k);
    } else {
      nextRecords[k] = rec;
    }
  });
  nextRecords[freshKey] = freshBatteryRec;

  const serialKeysToDelete: string[] = [];
  const nextSerials: Record<string, BatterySerialItem> = {};
  Object.entries(allSerials).forEach(([k, s]) => {
    const sBranch = s?.branchId || DEFAULT_BRANCH_ID;
    if (sBranch === cleanBranchId) {
      serialKeysToDelete.push(k);
    } else {
      nextSerials[k] = s;
    }
  });

  const nextChargerLedgers: Record<string, DayRecord> = {};
  Object.entries(allChargerLedgers).forEach(([k, rec]) => {
    const recBranch = rec?.branchId || parseBatteryRecordKey(k).branchId;
    if (recBranch !== cleanBranchId) nextChargerLedgers[k] = rec;
  });
  nextChargerLedgers[freshKey] = freshChargerRec;

  const nextChargerSerials: Record<string, BatterySerialItem> = {};
  Object.entries(allChargerSerials).forEach(([k, s]) => {
    if ((s?.branchId || DEFAULT_BRANCH_ID) !== cleanBranchId) nextChargerSerials[k] = s;
  });

  const nextChargerRecords: Record<string, any> = {};
  Object.entries(allChargerRecords).forEach(([k, v]) => {
    if (!k.startsWith(`${cleanBranchId}::`)) nextChargerRecords[k] = v;
  });

  const nextVehicleLedgers: Record<string, DayRecord> = {};
  Object.entries(allVehicleLedgers).forEach(([k, rec]) => {
    const recBranch = rec?.branchId || parseBatteryRecordKey(k).branchId;
    if (recBranch !== cleanBranchId) nextVehicleLedgers[k] = rec;
  });
  nextVehicleLedgers[freshKey] = freshVehicleRec;

  const nextVehicleSerials: Record<string, BatterySerialItem> = {};
  Object.entries(allVehicleSerials).forEach(([k, s]) => {
    if ((s?.branchId || DEFAULT_BRANCH_ID) !== cleanBranchId) nextVehicleSerials[k] = s;
  });

  const nextVehicleRecords: Record<string, any> = {};
  Object.entries(allVehicleRecords).forEach(([k, v]) => {
    if (!k.startsWith(`${cleanBranchId}::`)) nextVehicleRecords[k] = v;
  });

  const nextTransfers = branchTransfers.filter(
    (t) => t.fromBranchId !== cleanBranchId && t.toBranchId !== cleanBranchId
  );

  const freshChassisLedgers = isFactory
    ? {
        [freshKey]: buildEmptyServerDayRecord(
          todayIST,
          FACTORY_BRANCH_ID,
          chassisCols.length > 0 ? chassisCols : DEFAULT_CHASSIS_COLUMNS,
          nowIso,
          true
        ),
      }
    : null;
  const freshMotorLedgers = isFactory
    ? {
        [freshKey]: buildEmptyServerDayRecord(
          todayIST,
          FACTORY_BRANCH_ID,
          motorCols.length > 0 ? motorCols : DEFAULT_MOTOR_COLUMNS,
          nowIso,
          true
        ),
      }
    : null;
  const freshControllerLedgers = isFactory
    ? {
        [freshKey]: buildEmptyServerDayRecord(
          todayIST,
          FACTORY_BRANCH_ID,
          controllerCols.length > 0 ? controllerCols : DEFAULT_CONTROLLER_COLUMNS,
          nowIso,
          true
        ),
      }
    : null;

  const metaPairs: Array<[string, any]> = [
    ['charger_ledgers', nextChargerLedgers],
    ['charger_serials', nextChargerSerials],
    ['charger_records', nextChargerRecords],
    ['vehicle_ledgers', nextVehicleLedgers],
    ['vehicle_serials', nextVehicleSerials],
    ['vehicle_records', nextVehicleRecords],
    ['branch_transfers', nextTransfers],
  ];
  if (isFactory) {
    metaPairs.push(
      ['chassis_ledgers', freshChassisLedgers],
      ['chassis_serials', {}],
      ['motor_ledgers', freshMotorLedgers],
      ['motor_serials', {}],
      ['controller_ledgers', freshControllerLedgers],
      ['controller_serials', {}],
      ['manufacturing_logs', {}]
    );
  }

  if (isPostgresConnected && pgPool || (isSupabaseReady && supabaseClient)) {
    try {
      await callRemoteRpc('rpc_factory_reset_branch', {
        branchId: cleanBranchId,
        branchName: branch.name,
        todayIST,
        freshKey,
        isFactory,
        nowIso,
        freshBatteryRecord: freshBatteryRec,
        freshChargerRecord: freshChargerRec,
        freshVehicleRecord: freshVehicleRec,
        freshChassisLedgers: freshChassisLedgers || {},
        freshMotorLedgers: freshMotorLedgers || {},
        freshControllerLedgers: freshControllerLedgers || {},
      });
      lastVerifiedAt = new Date().toISOString();
      supabaseLastError = '';
    } catch (err: any) {
      if (err instanceof ConcurrentWriteConflictError) {
        throw err;
      }
      const msg = markRemoteDbFailure(isPostgresConnected ? 'postgresql' : 'supabase', err);
      throw new RemoteDbUnavailableError(`Branch factory reset failed: ${msg}`);
    }
  }

  mirrorToLocalFile((local) => {
    local.records = nextRecords;
    local.serials = nextSerials;
    local.chargerLedgers = nextChargerLedgers;
    local.chargerSerials = nextChargerSerials;
    local.chargerRecords = nextChargerRecords;
    local.vehicleLedgers = nextVehicleLedgers;
    local.vehicleSerials = nextVehicleSerials;
    local.vehicleRecords = nextVehicleRecords;
    local.branchTransfers = nextTransfers;
    if (isFactory) {
      local.chassisLedgers = freshChassisLedgers || {};
      local.chassisSerials = {};
      local.motorLedgers = freshMotorLedgers || {};
      local.motorSerials = {};
      local.controllerLedgers = freshControllerLedgers || {};
      local.controllerSerials = {};
      local.manufacturingLogs = {};
    }
  });
  await logAudit('FACTORY_RESET_BRANCH', {
    branchId: cleanBranchId,
    branchName: branch.name,
    todayIST,
    timestamp: nowIso,
  });
  scheduleCloudSpaceBackup(`factoryResetBranch:${cleanBranchId}`);

  return {
    success: true,
    scope: 'branch',
    branchId: cleanBranchId,
    branchName: branch.name,
    todayIST,
    resetEpoch: currentResetEpoch || undefined,
    summary: `Branch "${branch.name}" factory reset — fresh register started from ${todayIST}`,
  };
}

export async function factoryResetCategoryData(category: StockCategoryId): Promise<{
  success: boolean;
  scope: 'category';
  category: StockCategoryId;
  todayIST: string;
  resetEpoch?: string;
  summary: string;
}> {
  if (!ALL_FACTORY_CATEGORIES.includes(category)) {
    throw new Error('Valid item stock category is required');
  }

  await assertRemoteDbReadyIfConfigured();

  const todayIST = getIndianTodayDateServer();
  const nowIso = new Date().toISOString();
  const catLabel = getCategoryMeta(category).label;
  const branchTransfers = await getBranchTransfers();
  const nextTransfers = branchTransfers.filter(
    (t) => (t.category || 'battery') !== category
  );

  const metaPairs: Array<[string, any]> = [['branch_transfers', nextTransfers]];
  let freshBatteryRecords: Record<string, DayRecord> | null = null;
  let freshChargerLedgers: Record<string, DayRecord> | null = null;
  let freshVehicleLedgers: Record<string, DayRecord> | null = null;
  let freshComponentLedgers: Record<string, DayRecord> | null = null;

  if (category === 'battery') {
    freshBatteryRecords = {};
    for (const b of BRANCHES) {
      const rec = buildEmptyServerDayRecord(todayIST, b.id, DEFAULT_BATTERY_COLUMNS, nowIso, true, true);
      rec.notes = `Fresh register started on ${todayIST} (${catLabel} Stock Factory Reset)`;
      freshBatteryRecords[getBatteryRecordKey(b.id, todayIST)] = rec;
    }
    metaPairs.push(['columns', DEFAULT_BATTERY_COLUMNS]);
  } else if (category === 'charger') {
    freshChargerLedgers = {};
    for (const b of BRANCHES) {
      const rec = buildEmptyServerDayRecord(todayIST, b.id, DEFAULT_CHARGER_COLUMNS, nowIso, true);
      rec.notes = `Fresh register started on ${todayIST} (${catLabel} Stock Factory Reset)`;
      freshChargerLedgers[getBatteryRecordKey(b.id, todayIST)] = rec;
    }
    metaPairs.push(
      ['charger_ledgers', freshChargerLedgers],
      ['charger_columns', DEFAULT_CHARGER_COLUMNS],
      ['charger_serials', {}],
      ['charger_boxes', {}],
      ['charger_box_transactions', []],
      ['charger_records', {}]
    );
  } else if (category === 'vehicle') {
    freshVehicleLedgers = {};
    for (const b of BRANCHES) {
      const rec = buildEmptyServerDayRecord(todayIST, b.id, DEFAULT_VEHICLE_COLUMNS, nowIso, true);
      rec.notes = `Fresh register started on ${todayIST} (${catLabel} Stock Factory Reset)`;
      freshVehicleLedgers[getBatteryRecordKey(b.id, todayIST)] = rec;
    }
    metaPairs.push(
      ['vehicle_ledgers', freshVehicleLedgers],
      ['vehicle_columns', DEFAULT_VEHICLE_COLUMNS],
      ['vehicle_serials', {}],
      ['vehicle_records', {}],
      ['manufacturing_logs', {}]
    );
  } else {
    const cfg = COMPONENT_META_KEYS[category as FactoryComponentCategoryId];
    const rec = buildEmptyServerDayRecord(todayIST, FACTORY_BRANCH_ID, cfg.defaultColumns, nowIso, true);
    rec.notes = `Fresh register started on ${todayIST} (${catLabel} Stock Factory Reset)`;
    freshComponentLedgers = {
      [getBatteryRecordKey(FACTORY_BRANCH_ID, todayIST)]: rec,
    };
    metaPairs.push(
      [cfg.ledgersKey, freshComponentLedgers],
      [cfg.columnsKey, cfg.defaultColumns],
      [cfg.serialsKey, {}]
    );
  }

  if (isPostgresConnected && pgPool || (isSupabaseReady && supabaseClient)) {
    try {
      const metadataEntries = metaPairs
        .filter(([key]) => key !== 'branch_transfers')
        .map(([key, data]) => ({ key, data }));
      await callRemoteRpc('rpc_factory_reset_category', {
        category,
        todayIST,
        nowIso,
        freshBatteryRecords: category === 'battery' && freshBatteryRecords ? Object.entries(freshBatteryRecords).map(([date, data]) => ({ date, data })) : [],
        metadataEntries,
      });
      lastVerifiedAt = new Date().toISOString();
      supabaseLastError = '';
    } catch (err: any) {
      if (err instanceof ConcurrentWriteConflictError) {
        throw err;
      }
      const msg = markRemoteDbFailure(isPostgresConnected ? 'postgresql' : 'supabase', err);
      throw new RemoteDbUnavailableError(`${catLabel} factory reset failed: ${msg}`);
    }
  }

  mirrorToLocalFile((local) => {
    local.branchTransfers = nextTransfers;
    if (category === 'battery' && freshBatteryRecords) {
      local.records = freshBatteryRecords;
      local.columns = DEFAULT_BATTERY_COLUMNS;
      local.serials = {};
    } else if (category === 'charger' && freshChargerLedgers) {
      local.chargerLedgers = freshChargerLedgers;
      local.chargerColumns = DEFAULT_CHARGER_COLUMNS;
      local.chargerSerials = {};
      local.chargerBoxes = {};
      local.chargerBoxTransactions = [];
      local.chargerRecords = {};
    } else if (category === 'vehicle' && freshVehicleLedgers) {
      local.vehicleLedgers = freshVehicleLedgers;
      local.vehicleColumns = DEFAULT_VEHICLE_COLUMNS;
      local.vehicleSerials = {};
      local.vehicleRecords = {};
      local.manufacturingLogs = {};
    } else if (freshComponentLedgers) {
      const cfg = COMPONENT_META_KEYS[category as FactoryComponentCategoryId];
      local[cfg.localLedgersField] = freshComponentLedgers;
      local[cfg.localColumnsField] = cfg.defaultColumns;
      local[cfg.localSerialsField] = {};
    }
  });
  await logAudit('FACTORY_RESET_CATEGORY', {
    category,
    todayIST,
    timestamp: nowIso,
  });
  scheduleCloudSpaceBackup(`factoryResetCategory:${category}`);

  return {
    success: true,
    scope: 'category',
    category,
    todayIST,
    resetEpoch: currentResetEpoch || undefined,
    summary: `${catLabel} stock factory reset — fresh register started from ${todayIST}`,
  };
}

// =========================================================================
// Admin Authentication Credentials (scrypt + env ADMIN_PASSCODE override)
// =========================================================================

export const MIN_ADMIN_PASSWORD_LENGTH = 10;

export class AuthStoreUnavailableError extends Error {
  statusCode = 503;
  constructor(message = 'Authentication security store is temporarily unavailable') {
    super(message);
    this.name = 'AuthStoreUnavailableError';
  }
}

export function hashTokenJti(jti: string): string {
  return crypto.createHash('sha256').update(jti, 'utf8').digest('hex');
}

async function runWithLocalAuthFileMutex<T>(fn: () => Promise<T> | T): Promise<T> {
  if (localJsonLockStorage.getStore()) {
    return await fn();
  }
  const prevFile = localJsonWriteQueue;
  let releaseFile!: () => void;
  const fileGate = new Promise<void>((resolve) => {
    releaseFile = resolve;
  });
  localJsonWriteQueue = prevFile.catch(() => undefined).then(() => fileGate);
  await prevFile.catch(() => undefined);
  try {
    return await localJsonLockStorage.run(true, async () => await fn());
  } finally {
    releaseFile();
  }
}

function hashPasswordWithScrypt(password: string, saltHex: string): string {
  return crypto.scryptSync(password, saltHex, 64).toString('hex');
}

function constantTimeCompareStrings(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Strict credential reader used for session verification.
 * Fails closed (throws AuthStoreUnavailableError) when a configured remote DB
 * cannot be queried, rather than silently returning null or falling back to local files.
 */
export async function getStoredAdminCredentialsStrict(): Promise<AdminCredentialsRecord | null> {
  if (isPostgresConnected && pgPool) {
    try {
      const res = await pgQueryWithRetry(
        "SELECT data FROM battery_metadata WHERE key = 'admin_credentials'"
      );
      if (res.rows.length > 0 && res.rows[0].data) {
        const parsed =
          typeof res.rows[0].data === 'string'
            ? JSON.parse(res.rows[0].data)
            : res.rows[0].data;
        if (parsed?.passwordHash && parsed?.salt) return parsed as AdminCredentialsRecord;
      }
      return null;
    } catch (err: any) {
      throw new AuthStoreUnavailableError(
        `Failed to verify admin session credentials in PostgreSQL: ${err?.message || err}`
      );
    }
  }

  if (isSupabaseReady && supabaseClient) {
    try {
      const { data, error } = await supabaseClient
        .from('battery_metadata')
        .select('data')
        .eq('key', 'admin_credentials')
        .maybeSingle();
      if (error) throw error;
      if (data?.data) {
        const parsed = typeof data.data === 'string' ? JSON.parse(data.data) : data.data;
        if (parsed?.passwordHash && parsed?.salt) return parsed as AdminCredentialsRecord;
      }
      return null;
    } catch (err: any) {
      throw new AuthStoreUnavailableError(
        `Failed to verify admin session credentials in Supabase: ${err?.message || err}`
      );
    }
  }

  if (isStrictRemoteRequired() || isRemoteDbConfigured()) {
    throw new AuthStoreUnavailableError('Remote authentication store is unavailable');
  }

  const local = readLocalFile();
  if (local.adminCredentials?.passwordHash && local.adminCredentials?.salt) {
    return local.adminCredentials;
  }
  return null;
}

async function getStoredAdminCredentials(): Promise<AdminCredentialsRecord | null> {
  if (isPostgresConnected && pgPool) {
    try {
      const res = await pgQueryWithRetry(
        "SELECT data FROM battery_metadata WHERE key = 'admin_credentials'"
      );
      if (res.rows.length > 0 && res.rows[0].data) {
        const parsed =
          typeof res.rows[0].data === 'string'
            ? JSON.parse(res.rows[0].data)
            : res.rows[0].data;
        if (parsed?.passwordHash && parsed?.salt) return parsed as AdminCredentialsRecord;
      }
    } catch (err) {
      console.error('[DBMS] PG getStoredAdminCredentials error:', err);
    }
  }

  if (isSupabaseReady && supabaseClient) {
    try {
      const { data, error } = await supabaseClient
        .from('battery_metadata')
        .select('data')
        .eq('key', 'admin_credentials')
        .maybeSingle();
      if (!error && data?.data) {
        const parsed = typeof data.data === 'string' ? JSON.parse(data.data) : data.data;
        if (parsed?.passwordHash && parsed?.salt) return parsed as AdminCredentialsRecord;
      }
    } catch (err) {
      console.error('[DBMS] Supabase getStoredAdminCredentials error:', err);
    }
  }

  if (isStrictRemoteRequired() || isRemoteDbConfigured()) {
    return null;
  }

  const local = readLocalFile();
  if (local.adminCredentials?.passwordHash && local.adminCredentials?.salt) {
    return local.adminCredentials;
  }
  return null;
}

/**
 * Persists a revoked admin token JTI hash (never stores the plaintext token or raw JTI).
 * Works across restarts and multiple backend instances.
 * Fails closed (throws AuthStoreUnavailableError) if the persistent store cannot be written.
 */
export async function revokeAdminTokenPersistent(
  jti: string,
  expiresAtMs: number,
  reason = 'logout'
): Promise<void> {
  if (!jti || typeof jti !== 'string') {
    throw new Error('Invalid token identifier');
  }
  const jtiHash = hashTokenJti(jti);
  const safeExpiresMs =
    Number.isFinite(expiresAtMs) && expiresAtMs > Date.now()
      ? expiresAtMs
      : Date.now() + 12 * 60 * 60 * 1000;
  const expiresAtIso = new Date(safeExpiresMs).toISOString();
  const safeReason = String(reason || 'logout').trim().slice(0, 40) || 'logout';

  if (isPostgresConnected && pgPool) {
    try {
      await pgQueryWithRetry(
        `INSERT INTO public.admin_revoked_tokens (jti_hash, expires_at, reason, revoked_at)
         VALUES ($1, $2::timestamptz, $3, NOW())
         ON CONFLICT (jti_hash) DO UPDATE
           SET expires_at = GREATEST(public.admin_revoked_tokens.expires_at, EXCLUDED.expires_at),
               reason = EXCLUDED.reason,
               revoked_at = EXCLUDED.revoked_at`,
        [jtiHash, expiresAtIso, safeReason]
      );
      await pgQueryWithRetry(
        `DELETE FROM public.admin_revoked_tokens
         WHERE jti_hash IN (
           SELECT jti_hash FROM public.admin_revoked_tokens
           WHERE expires_at < NOW()
           ORDER BY expires_at ASC
           LIMIT 100
         )`
      ).catch(() => {});
      return;
    } catch (err: any) {
      throw new AuthStoreUnavailableError(
        `Failed to persist admin token revocation in PostgreSQL: ${err?.message || err}`
      );
    }
  }

  if (isSupabaseReady && supabaseClient) {
    try {
      const { error } = await supabaseClient.rpc('rpc_revoke_admin_token', {
        p_jti_hash: jtiHash,
        p_expires_at: expiresAtIso,
        p_reason: safeReason,
      });
      if (error) throw error;
      return;
    } catch (err: any) {
      throw new AuthStoreUnavailableError(
        `Failed to persist admin token revocation in Supabase: ${err?.message || err}`
      );
    }
  }

  if (isStrictRemoteRequired() || isRemoteDbConfigured()) {
    throw new AuthStoreUnavailableError('Remote revocation store is unavailable');
  }

  await runWithLocalAuthFileMutex(() => {
    const local = readLocalFile();
    const now = Date.now();
    const nextMap: Record<string, string> = {};
    const existing = local.revokedAdminTokens || {};
    for (const [k, expIso] of Object.entries(existing)) {
      const parsed = Date.parse(expIso);
      if (Number.isFinite(parsed) && parsed > now) {
        nextMap[k] = expIso;
      }
    }
    nextMap[jtiHash] = expiresAtIso;
    local.revokedAdminTokens = nextMap;
    writeLocalFile(local);
  });
}

/**
 * Checks whether an admin token JTI hash is persistently revoked.
 * Fails closed (throws AuthStoreUnavailableError) if the persistent check cannot complete.
 */
export async function isAdminTokenRevokedPersistent(jti: string): Promise<boolean> {
  if (!jti || typeof jti !== 'string') {
    return true;
  }
  const jtiHash = hashTokenJti(jti);

  if (isPostgresConnected && pgPool) {
    try {
      const res = await pgQueryWithRetry(
        `SELECT 1 FROM public.admin_revoked_tokens
         WHERE jti_hash = $1 AND expires_at > NOW()
         LIMIT 1`,
        [jtiHash]
      );
      return Boolean(res.rows && res.rows.length > 0);
    } catch (err: any) {
      throw new AuthStoreUnavailableError(
        `Failed to verify admin token revocation in PostgreSQL: ${err?.message || err}`
      );
    }
  }

  if (isSupabaseReady && supabaseClient) {
    try {
      const { data, error } = await supabaseClient.rpc('rpc_check_admin_token_revoked', {
        p_jti_hash: jtiHash,
      });
      if (error) throw error;
      if (!data || typeof data.revoked !== 'boolean') {
        throw new Error('Malformed revocation check response');
      }
      return data.revoked;
    } catch (err: any) {
      throw new AuthStoreUnavailableError(
        `Failed to verify admin token revocation in Supabase: ${err?.message || err}`
      );
    }
  }

  if (isStrictRemoteRequired() || isRemoteDbConfigured()) {
    throw new AuthStoreUnavailableError('Remote revocation store is unavailable');
  }

  const local = readLocalFile();
  const entry = local.revokedAdminTokens?.[jtiHash];
  if (!entry) return false;
  const parsed = Date.parse(entry);
  return Number.isFinite(parsed) && parsed > Date.now();
}

/**
 * Atomically checks and increments a persistent distributed rate-limit bucket.
 * Survives restarts and coordinates across multiple backend instances.
 */
export async function consumePersistentRateLimit(
  bucketKey: string,
  windowMs: number,
  maxRequests: number
): Promise<{ allowed: boolean; count: number; retryAfterSeconds: number; resetAt: string }> {
  const safeKey = String(bucketKey || '').slice(0, 160);
  const safeWindowMs = Math.max(1000, Math.min(86400000, Math.floor(windowMs)));
  const safeMax = Math.max(1, Math.min(10000, Math.floor(maxRequests)));

  if (isPostgresConnected && pgPool) {
    try {
      const res = await pgQueryWithRetry(
        `INSERT INTO public.api_rate_limits (bucket_key, window_count, reset_at, updated_at)
         VALUES ($1, 1, NOW() + ($2::bigint * interval '1 millisecond'), NOW())
         ON CONFLICT (bucket_key) DO UPDATE
           SET window_count = CASE
                 WHEN public.api_rate_limits.reset_at <= NOW() THEN 1
                 ELSE public.api_rate_limits.window_count + 1
               END,
               reset_at = CASE
                 WHEN public.api_rate_limits.reset_at <= NOW()
                   THEN NOW() + ($2::bigint * interval '1 millisecond')
                 ELSE public.api_rate_limits.reset_at
               END,
               updated_at = NOW()
         RETURNING window_count, reset_at,
           GREATEST(1, CEIL(EXTRACT(EPOCH FROM (reset_at - NOW()))))::int AS retry_after_seconds`,
        [safeKey, safeWindowMs]
      );
      const row = res.rows[0];
      const count = Number(row?.window_count || 1);
      const retryAfterSeconds = Math.max(1, Number(row?.retry_after_seconds || 1));
      const resetAt = row?.reset_at
        ? new Date(row.reset_at).toISOString()
        : new Date(Date.now() + safeWindowMs).toISOString();
      return {
        allowed: count <= safeMax,
        count,
        retryAfterSeconds,
        resetAt,
      };
    } catch (err: any) {
      throw new AuthStoreUnavailableError(
        `Failed to evaluate persistent rate limit in PostgreSQL: ${err?.message || err}`
      );
    }
  }

  if (isSupabaseReady && supabaseClient) {
    try {
      const { data, error } = await supabaseClient.rpc('rpc_check_rate_limit', {
        p_bucket_key: safeKey,
        p_window_ms: safeWindowMs,
        p_max_requests: safeMax,
      });
      if (error) throw error;
      if (!data || typeof data.allowed !== 'boolean') {
        throw new Error('Malformed rate limit response');
      }
      return {
        allowed: data.allowed,
        count: Number(data.count || 1),
        retryAfterSeconds: Math.max(1, Number(data.retryAfterSeconds || 1)),
        resetAt: String(data.resetAt || new Date(Date.now() + safeWindowMs).toISOString()),
      };
    } catch (err: any) {
      throw new AuthStoreUnavailableError(
        `Failed to evaluate persistent rate limit in Supabase: ${err?.message || err}`
      );
    }
  }

  if (isStrictRemoteRequired() || isRemoteDbConfigured()) {
    throw new AuthStoreUnavailableError('Remote rate limit store is unavailable');
  }

  return await runWithLocalAuthFileMutex(() => {
    const now = Date.now();
    const local = readLocalFile();
    const buckets: Record<string, { count: number; resetAt: number }> = {};
    for (const [k, v] of Object.entries(local.apiRateLimits || {})) {
      if (v && Number.isFinite(v.resetAt) && v.resetAt > now) {
        buckets[k] = { count: Number(v.count || 0), resetAt: Number(v.resetAt) };
      }
    }
    let entry = buckets[safeKey];
    if (!entry || entry.resetAt <= now) {
      entry = { count: 1, resetAt: now + safeWindowMs };
    } else {
      entry = { count: entry.count + 1, resetAt: entry.resetAt };
    }
    buckets[safeKey] = entry;
    local.apiRateLimits = buckets;
    writeLocalFile(local);
    const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    return {
      allowed: entry.count <= safeMax,
      count: entry.count,
      retryAfterSeconds,
      resetAt: new Date(entry.resetAt).toISOString(),
    };
  });
}

async function persistAdminCredentials(creds: AdminCredentialsRecord): Promise<void> {
  await assertRemoteDbReadyIfConfigured();

  let persisted = false;
  if (isPostgresConnected && pgPool) {
    try {
      await pgQueryWithRetry(
        `INSERT INTO battery_metadata (key, data, updated_at)
         VALUES ('admin_credentials', $1, NOW())
         ON CONFLICT (key) DO UPDATE SET data = $1, updated_at = NOW()`,
        [JSON.stringify(creds)]
      );
      persisted = true;
    } catch (err: any) {
      const msg = markRemoteDbFailure('postgresql', err);
      throw new RemoteDbUnavailableError(`Failed to save admin credentials: ${msg}`);
    }
  } else if (isSupabaseReady && supabaseClient) {
    try {
      const { error } = await supabaseClient.from('battery_metadata').upsert(
        {
          key: 'admin_credentials',
          data: creds,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'key' }
      );
      if (error) throw error;
      persisted = true;
    } catch (err: any) {
      const msg = markRemoteDbFailure('supabase', err);
      throw new RemoteDbUnavailableError(`Failed to save admin credentials: ${msg}`);
    }
  }

  if (!isStrictRemoteRequired() || persisted) {
    mirrorToLocalFile((local) => {
      local.adminCredentials = creds;
    });
  }
}

async function syncEnvAdminPasscodeToDb(): Promise<void> {
  try {
    const envPasscode = cleanPasscodeEnvValue(process.env.ADMIN_PASSCODE);
    if (!envPasscode) return;

    const existing = await getStoredAdminCredentials();
    if (existing?.passwordHash && existing?.salt) {
      const computedHash = hashPasswordWithScrypt(envPasscode, existing.salt);
      const bufA = Buffer.from(computedHash, 'hex');
      const bufB = Buffer.from(existing.passwordHash, 'hex');
      if (bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB)) {
        // Ensure local mirror also holds the DB credential
        mirrorToLocalFile((local) => {
          local.adminCredentials = existing;
        });
        return;
      }
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = hashPasswordWithScrypt(envPasscode, salt);
    const creds: AdminCredentialsRecord = {
      passwordHash,
      salt,
      adminLabel: existing?.adminLabel || 'Piyush Shivhare (Owner & Admin)',
      claimedAt: existing?.claimedAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      sessionVersion: existing?.sessionVersion ?? 1,
      sessionsInvalidatedAt: existing?.sessionsInvalidatedAt ?? 0,
    };
    await persistAdminCredentials(creds);
    console.log('[DBMS] Synced scrypt-hashed admin credentials to database');
  } catch (err: any) {
    console.warn('[DBMS] Could not sync env admin credentials to DB:', err?.message || err);
  }
}

export async function getAdminConfigStatus(): Promise<{
  configuredViaEnv: boolean;
  claimed: boolean;
  adminLabel: string;
}> {
  const envPasscode = cleanPasscodeEnvValue(process.env.ADMIN_PASSCODE);
  if (envPasscode) {
    return {
      configuredViaEnv: true,
      claimed: true,
      adminLabel: 'Owner & Admin (Environment Secret)',
    };
  }
  const stored = await getStoredAdminCredentials();
  return {
    configuredViaEnv: false,
    claimed: Boolean(stored?.passwordHash),
    adminLabel: stored?.adminLabel || 'Piyush Shivhare (Owner & Admin)',
  };
}

export async function claimFirstRunAdminPassword(
  password: string,
  adminLabel?: string
): Promise<{ success: boolean; adminLabel: string; sessionVersion: number }> {
  const envPasscode = cleanPasscodeEnvValue(process.env.ADMIN_PASSCODE);
  if (envPasscode) {
    throw new Error('Admin password is already managed via ADMIN_PASSCODE environment secret');
  }
  const existing = await getStoredAdminCredentials();
  if (existing?.passwordHash) {
    throw new Error('Admin password has already been claimed');
  }
  if (typeof password !== 'string' || password.length < MIN_ADMIN_PASSWORD_LENGTH) {
    throw new Error(`Admin password must be at least ${MIN_ADMIN_PASSWORD_LENGTH} characters long`);
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const passwordHash = hashPasswordWithScrypt(password, salt);
  const label =
    typeof adminLabel === 'string' && adminLabel.trim()
      ? adminLabel.trim().slice(0, 80)
      : 'Piyush Shivhare (Owner & Admin)';

  const creds: AdminCredentialsRecord = {
    passwordHash,
    salt,
    adminLabel: label,
    claimedAt: new Date().toISOString(),
    sessionVersion: 1,
    sessionsInvalidatedAt: 0,
  };

  await persistAdminCredentials(creds);
  await logAudit('ADMIN_PASSWORD_CLAIMED', {
    adminLabel: label,
    claimedAt: creds.claimedAt,
    sessionVersion: 1,
  });

  return { success: true, adminLabel: label, sessionVersion: 1 };
}

export async function verifyAdminPassword(password: string): Promise<{
  valid: boolean;
  mode: 'env' | 'claimed' | 'unclaimed';
  adminLabel: string;
  sessionVersion: number;
}> {
  if (typeof password !== 'string' || !password) {
    return { valid: false, mode: 'unclaimed', adminLabel: 'Owner & Admin', sessionVersion: 0 };
  }

  const envPasscode = cleanPasscodeEnvValue(process.env.ADMIN_PASSCODE);
  if (envPasscode) {
    const valid = constantTimeCompareStrings(password, envPasscode);
    return {
      valid,
      mode: 'env',
      adminLabel: 'Owner & Admin (Secret)',
      sessionVersion: 0,
    };
  }

  const stored = await getStoredAdminCredentials();
  if (!stored?.passwordHash || !stored?.salt) {
    return { valid: false, mode: 'unclaimed', adminLabel: 'Owner & Admin', sessionVersion: 0 };
  }

  const computedHash = hashPasswordWithScrypt(password, stored.salt);
  const hashBufA = Buffer.from(computedHash, 'hex');
  const hashBufB = Buffer.from(stored.passwordHash, 'hex');
  const valid =
    hashBufA.length === hashBufB.length && crypto.timingSafeEqual(hashBufA, hashBufB);

  return {
    valid,
    mode: 'claimed',
    adminLabel: stored.adminLabel || 'Owner & Admin',
    sessionVersion: Number(stored.sessionVersion || 1),
  };
}

export async function changeClaimedAdminPassword(
  currentPassword: string,
  newPassword: string,
  callerToken?: { jti?: string; exp?: number }
): Promise<{ success: boolean; sessionVersion: number; sessionsInvalidatedAt: number }> {
  const envPasscode = cleanPasscodeEnvValue(process.env.ADMIN_PASSCODE);
  if (envPasscode) {
    throw new Error('Cannot change password here while ADMIN_PASSCODE environment secret is active');
  }
  if (typeof currentPassword !== 'string' || !currentPassword) {
    throw new Error('Current admin password is incorrect');
  }
  if (typeof newPassword !== 'string' || newPassword.length < MIN_ADMIN_PASSWORD_LENGTH) {
    throw new Error(`New admin password must be at least ${MIN_ADMIN_PASSWORD_LENGTH} characters long`);
  }

  const existing = await getStoredAdminCredentialsStrict();
  if (!existing?.passwordHash || !existing?.salt) {
    throw new Error('Current admin password is incorrect');
  }
  const checkHash = hashPasswordWithScrypt(currentPassword, existing.salt);
  const checkA = Buffer.from(checkHash, 'hex');
  const checkB = Buffer.from(existing.passwordHash, 'hex');
  const validCurrent = checkA.length === checkB.length && crypto.timingSafeEqual(checkA, checkB);
  if (!validCurrent) {
    throw new Error('Current admin password is incorrect');
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const passwordHash = hashPasswordWithScrypt(newPassword, salt);
  const nowMs = Date.now();
  const nextSessionVersion = Number(existing.sessionVersion || 1) + 1;
  const newCreds: AdminCredentialsRecord = {
    passwordHash,
    salt,
    adminLabel: existing.adminLabel || 'Piyush Shivhare (Owner & Admin)',
    claimedAt: existing.claimedAt || new Date(nowMs).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
    sessionVersion: nextSessionVersion,
    sessionsInvalidatedAt: nowMs,
  };
  const callerJtiHash = callerToken?.jti ? hashTokenJti(callerToken.jti) : null;
  const callerExpiresIso = callerJtiHash
    ? new Date(
        callerToken?.exp && Number.isFinite(callerToken.exp) && callerToken.exp > nowMs
          ? callerToken.exp
          : nowMs + 12 * 60 * 60 * 1000
      ).toISOString()
    : null;

  if (isPostgresConnected && pgPool) {
    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '5s'");
      // Canonical lock order (deadlock-free DAG with P0-4.3):
      //   Rank 0: shared system:maintenance (blocks/times out during exclusive reset/restore)
      //   Rank 1: exclusive auth:admin_credentials (serializes concurrent password changes)
      //   Rank 2: row lock FOR UPDATE on battery_metadata WHERE key = 'admin_credentials'
      await ensurePgSharedMaintenanceLock(client, null, 'admin_credentials');
      await client.query(
        'SELECT pg_advisory_xact_lock($1::bigint)',
        [hashLockKeyToBigInt('auth:admin_credentials')]
      );
      const lockedRes = await client.query(
        "SELECT data FROM public.battery_metadata WHERE key = 'admin_credentials' FOR UPDATE"
      );
      if (!lockedRes.rows.length || !lockedRes.rows[0].data) {
        const conflict: any = new Error('Admin credentials were concurrently modified');
        conflict.statusCode = 409;
        throw conflict;
      }
      const lockedData =
        typeof lockedRes.rows[0].data === 'string'
          ? JSON.parse(lockedRes.rows[0].data)
          : lockedRes.rows[0].data;
      if (lockedData?.passwordHash !== existing.passwordHash) {
        const conflict: any = new Error('Admin credentials were concurrently modified');
        conflict.statusCode = 409;
        throw conflict;
      }
      const txNextVersion = Number(lockedData?.sessionVersion || 1) + 1;
      const txCreds: AdminCredentialsRecord = {
        ...newCreds,
        sessionVersion: txNextVersion,
      };
      await client.query(
        `UPDATE public.battery_metadata
         SET data = $1, updated_at = NOW()
         WHERE key = 'admin_credentials'`,
        [JSON.stringify(txCreds)]
      );
      if (callerJtiHash && callerExpiresIso) {
        await client.query(
          `INSERT INTO public.admin_revoked_tokens (jti_hash, expires_at, reason, revoked_at)
           VALUES ($1, $2::timestamptz, 'password_change', NOW())
           ON CONFLICT (jti_hash) DO UPDATE
             SET expires_at = GREATEST(public.admin_revoked_tokens.expires_at, EXCLUDED.expires_at),
                 reason = EXCLUDED.reason,
                 revoked_at = EXCLUDED.revoked_at`,
          [callerJtiHash, callerExpiresIso]
        );
      }
      await client.query(
        `INSERT INTO public.audit_logs (action, details)
         VALUES ('ADMIN_PASSWORD_CHANGED', $1)`,
        [
          JSON.stringify({
            timestamp: txCreds.updatedAt,
            sessionVersion: txNextVersion,
            sessionsInvalidated: true,
          }),
        ]
      );
      await client.query('COMMIT');
      return {
        success: true,
        sessionVersion: txNextVersion,
        sessionsInvalidatedAt: nowMs,
      };
    } catch (err: any) {
      try {
        await client.query('ROLLBACK');
      } catch {}
      maybeRethrowPgConflictError(err, 'admin_credentials');
      if (err?.statusCode === 409) throw err;
      throw new AuthStoreUnavailableError(
        `Failed to change admin password and invalidate sessions: ${err?.message || err}`
      );
    } finally {
      client.release();
    }
  }

  if (isSupabaseReady && supabaseClient) {
    try {
      const { data, error } = await supabaseClient.rpc('rpc_change_admin_password_and_revoke', {
        p_expected_hash: existing.passwordHash,
        p_new_creds: newCreds,
        p_caller_jti_hash: callerJtiHash,
        p_caller_expires_at: callerExpiresIso,
      });
      if (error) {
        if (
          error.code === '40001' ||
          error.code === '55P03' ||
          /MAINTENANCE_LOCK_ACTIVE|lock timeout/i.test(`${error.details || ''} ${error.message || ''}`)
        ) {
          const isMaintenance =
            error.code === '55P03' ||
            /MAINTENANCE_LOCK_ACTIVE|lock timeout/i.test(`${error.details || ''} ${error.message || ''}`);
          const conflict: any = new Error(
            isMaintenance
              ? 'Maintenance operation is currently in progress (admin_credentials). Refresh and retry shortly.'
              : 'Admin credentials were concurrently modified'
          );
          conflict.statusCode = 409;
          throw conflict;
        }
        throw error;
      }
      return {
        success: true,
        sessionVersion: Number(data?.sessionVersion || nextSessionVersion),
        sessionsInvalidatedAt: Number(data?.sessionsInvalidatedAt || nowMs),
      };
    } catch (err: any) {
      if (err?.statusCode === 409) throw err;
      throw new AuthStoreUnavailableError(
        `Failed to change admin password and invalidate sessions: ${err?.message || err}`
      );
    }
  }

  if (isStrictRemoteRequired() || isRemoteDbConfigured()) {
    throw new AuthStoreUnavailableError('Remote authentication store is unavailable');
  }

  return await runWithLocalAuthFileMutex(() => {
    const local = readLocalFile();
    const live = local.adminCredentials;
    if (!live?.passwordHash || live.passwordHash !== existing.passwordHash) {
      const conflict: any = new Error('Admin credentials were concurrently modified');
      conflict.statusCode = 409;
      throw conflict;
    }
    const localNextVersion = Number(live.sessionVersion || 1) + 1;
    const localCreds: AdminCredentialsRecord = {
      ...newCreds,
      sessionVersion: localNextVersion,
    };
    local.adminCredentials = localCreds;
    if (callerJtiHash && callerExpiresIso) {
      const nextRevoked: Record<string, string> = {};
      for (const [k, expIso] of Object.entries(local.revokedAdminTokens || {})) {
        const parsed = Date.parse(expIso);
        if (Number.isFinite(parsed) && parsed > nowMs) {
          nextRevoked[k] = expIso;
        }
      }
      nextRevoked[callerJtiHash] = callerExpiresIso;
      local.revokedAdminTokens = nextRevoked;
    }
    local.logs = Array.isArray(local.logs) ? local.logs : [];
    local.logs.unshift({
      action: 'ADMIN_PASSWORD_CHANGED',
      timestamp: localCreds.updatedAt,
      details: {
        timestamp: localCreds.updatedAt,
        sessionVersion: localNextVersion,
        sessionsInvalidated: true,
      },
    });
    if (local.logs.length > 500) local.logs = local.logs.slice(0, 500);
    writeLocalFile(local);
    return {
      success: true,
      sessionVersion: localNextVersion,
      sessionsInvalidatedAt: nowMs,
    };
  });
}

// =========================================================================
// Persistent Session Signing Secrets (DB-backed fallback when env secrets unset)
// =========================================================================

export interface SessionSigningSecrets {
  adminSecret: string;
  branchSecret: string;
}

let cachedSessionSigningSecrets: SessionSigningSecrets | null = null;
let sessionSigningSecretsPromise: Promise<SessionSigningSecrets> | null = null;

export async function getSessionSigningSecrets(): Promise<SessionSigningSecrets> {
  const envAdminSecret = cleanPasscodeEnvValue(process.env.ADMIN_SESSION_SECRET);
  const envBranchSecret = cleanPasscodeEnvValue(process.env.BRANCH_SESSION_SECRET);
  if (envAdminSecret && envBranchSecret) {
    return { adminSecret: envAdminSecret, branchSecret: envBranchSecret };
  }

  if (cachedSessionSigningSecrets) {
    return {
      adminSecret: envAdminSecret || cachedSessionSigningSecrets.adminSecret,
      branchSecret: envBranchSecret || cachedSessionSigningSecrets.branchSecret,
    };
  }

  if (sessionSigningSecretsPromise) {
    const resolved = await sessionSigningSecretsPromise;
    return {
      adminSecret: envAdminSecret || resolved.adminSecret,
      branchSecret: envBranchSecret || resolved.branchSecret,
    };
  }

  sessionSigningSecretsPromise = (async (): Promise<SessionSigningSecrets> => {
    const loadFromStore = async (): Promise<{ adminSecret?: string; branchSecret?: string } | null> => {
      if (isPostgresConnected && pgPool) {
        try {
          const res = await pgQueryWithRetry(
            "SELECT data FROM battery_metadata WHERE key = 'session_signing_secrets'"
          );
          if (res.rows.length > 0 && res.rows[0].data) {
            return typeof res.rows[0].data === 'string'
              ? JSON.parse(res.rows[0].data)
              : res.rows[0].data;
          }
        } catch (err) {
          console.warn('[DBMS] PG read session_signing_secrets warning:', err);
        }
      } else if (isSupabaseReady && supabaseClient) {
        try {
          const { data, error } = await supabaseClient
            .from('battery_metadata')
            .select('data')
            .eq('key', 'session_signing_secrets')
            .maybeSingle();
          if (!error && data?.data) {
            return typeof data.data === 'string' ? JSON.parse(data.data) : data.data;
          }
        } catch (err) {
          console.warn('[DBMS] Supabase read session_signing_secrets warning:', err);
        }
      }
      if (!isStrictRemoteRequired()) {
        const local = readLocalFile();
        if (local.sessionSecrets?.adminSecret && local.sessionSecrets?.branchSecret) {
          return local.sessionSecrets;
        }
      }
      return null;
    };

    const existing = await loadFromStore();
    if (existing?.adminSecret && existing?.branchSecret) {
      cachedSessionSigningSecrets = {
        adminSecret: existing.adminSecret,
        branchSecret: existing.branchSecret,
      };
      return cachedSessionSigningSecrets;
    }

    const generated = {
      adminSecret: crypto.randomBytes(32).toString('hex'),
      branchSecret: crypto.randomBytes(32).toString('hex'),
      updatedAt: new Date().toISOString(),
    };

    if (isPostgresConnected && pgPool) {
      try {
        await pgQueryWithRetry(
          `INSERT INTO battery_metadata (key, data, updated_at)
           VALUES ('session_signing_secrets', $1, NOW())
           ON CONFLICT (key) DO NOTHING`,
          [JSON.stringify(generated)]
        );
        const reloaded = await loadFromStore();
        if (reloaded?.adminSecret && reloaded?.branchSecret) {
          cachedSessionSigningSecrets = {
            adminSecret: reloaded.adminSecret,
            branchSecret: reloaded.branchSecret,
          };
          return cachedSessionSigningSecrets;
        }
      } catch (err) {
        console.warn('[DBMS] PG persist session_signing_secrets warning:', err);
      }
    } else if (isSupabaseReady && supabaseClient) {
      try {
        await supabaseClient
          .from('battery_metadata')
          .upsert(
            {
              key: 'session_signing_secrets',
              data: generated,
              updated_at: generated.updatedAt,
            },
            { onConflict: 'key', ignoreDuplicates: true }
          );
        const reloaded = await loadFromStore();
        if (reloaded?.adminSecret && reloaded?.branchSecret) {
          cachedSessionSigningSecrets = {
            adminSecret: reloaded.adminSecret,
            branchSecret: reloaded.branchSecret,
          };
          return cachedSessionSigningSecrets;
        }
      } catch (err) {
        console.warn('[DBMS] Supabase persist session_signing_secrets warning:', err);
      }
    }

    if (!isStrictRemoteRequired()) {
      mirrorToLocalFile((local) => {
        local.sessionSecrets = generated;
      });
    }

    cachedSessionSigningSecrets = {
      adminSecret: generated.adminSecret,
      branchSecret: generated.branchSecret,
    };
    return cachedSessionSigningSecrets;
  })();

  try {
    const resolved = await sessionSigningSecretsPromise;
    return {
      adminSecret: envAdminSecret || resolved.adminSecret,
      branchSecret: envBranchSecret || resolved.branchSecret,
    };
  } finally {
    sessionSigningSecretsPromise = null;
  }
}

// =========================================================================
// Branch & Master Access Credentials (scrypt-hashed, DB + Codebase + GitHub Sync)
// =========================================================================

let cachedBranchCredentials: Record<string, BranchCredentialRecord> | null = null;
let cachedBranchCredentialsAt = 0;
let branchCredentialsInFlight: Promise<Record<string, BranchCredentialRecord>> | null = null;
const BRANCH_CREDENTIALS_CACHE_TTL_MS = 5000;

function readBranchCredentialsDiskFile(): Record<string, BranchCredentialRecord> {
  try {
    if (fs.existsSync(BRANCH_CREDENTIALS_FILE)) {
      const raw = fs.readFileSync(BRANCH_CREDENTIALS_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const map = parsed.credentials && typeof parsed.credentials === 'object'
          ? parsed.credentials
          : parsed;
        if (map && typeof map === 'object') {
          return map as Record<string, BranchCredentialRecord>;
        }
      }
    }
  } catch (err) {
    console.warn('[DBMS] Could not read branch-credentials.json:', err);
  }
  return {};
}

function writeBranchCredentialsDiskFile(credsMap: Record<string, BranchCredentialRecord>): string {
  const payload = {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    credentials: credsMap,
  };
  const serialized = JSON.stringify(payload, null, 2);
  try {
    fs.writeFileSync(BRANCH_CREDENTIALS_FILE, serialized, 'utf-8');
  } catch (err) {
    console.warn('[DBMS] Could not write branch-credentials.json:', err);
  }
  return serialized;
}

function sanitizeAllowedBranchIds(
  rawBranchIds?: unknown,
  fallbackBranchId?: string | null
): string[] {
  const validSet = new Set<string>();
  const validIds = new Set(BRANCHES.map((b) => b.id));
  if (Array.isArray(rawBranchIds)) {
    for (const item of rawBranchIds) {
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (validIds.has(trimmed)) {
          validSet.add(trimmed);
        }
      }
    }
  }
  if (validSet.size === 0 && typeof fallbackBranchId === 'string') {
    const trimmedFallback = fallbackBranchId.trim();
    if (validIds.has(trimmedFallback)) {
      validSet.add(trimmedFallback);
    }
  }
  return BRANCHES.filter((b) => validSet.has(b.id)).map((b) => b.id);
}

function sanitizeAllowedCategories(
  raw?: unknown,
  fallbackAll = true,
  branchIdsOrId?: string | string[] | null
): StockCategoryId[] {
  const isFactory = Array.isArray(branchIdsOrId)
    ? branchIdsOrId.includes(FACTORY_BRANCH_ID)
    : branchIdsOrId === FACTORY_BRANCH_ID;
  const pool = isFactory ? ALL_FACTORY_CATEGORIES : ALL_STOCK_CATEGORIES;
  if (!Array.isArray(raw)) {
    return fallbackAll ? [...pool] : [];
  }
  const valid = new Set<StockCategoryId>();
  for (const item of raw) {
    if (
      item === 'battery' ||
      item === 'charger' ||
      item === 'vehicle' ||
      (isFactory && (item === 'chassis' || item === 'motor' || item === 'controller'))
    ) {
      valid.add(item);
    }
  }
  if (isFactory && valid.has('vehicle')) {
    valid.add('chassis');
    valid.add('motor');
    valid.add('controller');
  }
  const list = pool.filter((cat) => valid.has(cat));
  if (list.length === 0 && fallbackAll) {
    return [...pool];
  }
  return list;
}

function resolveAccountMetaFromRecord(
  loginId: string,
  rec?: BranchCredentialRecord
): BranchLoginAccountMeta | null {
  if (rec?.deleted) return null;
  const builtIn = BRANCH_LOGIN_ACCOUNTS.find((a) => a.loginId === loginId);
  if (builtIn) {
    const allowedCategories =
      builtIn.role === 'master'
        ? [...ALL_FACTORY_CATEGORIES]
        : sanitizeAllowedCategories(rec?.allowedCategories, true, builtIn.allowedBranchIds);
    return {
      ...builtIn,
      allowedCategories,
      label: rec?.label || builtIn.label,
      isBuiltIn: true,
    };
  }

  if (!rec) return null;
  const resolvedBranchIds = sanitizeAllowedBranchIds(rec.allowedBranchIds, rec.branchId);
  if (resolvedBranchIds.length === 0) return null;
  const matchedBranches = resolvedBranchIds
    .map((id) => BRANCHES.find((b) => b.id === id))
    .filter((b): b is NonNullable<typeof b> => Boolean(b));
  const primaryBranch = matchedBranches[0];
  if (!primaryBranch) return null;

  const allowedCategories = sanitizeAllowedCategories(rec.allowedCategories, true, resolvedBranchIds);
  const shortSummary =
    matchedBranches.length > 1
      ? matchedBranches.map((b) => b.shortName).join(' + ')
      : primaryBranch.shortName;
  const defaultLabel =
    matchedBranches.length > 1
      ? `${shortSummary} (${loginId})`
      : `${primaryBranch.name} (${loginId})`;

  return {
    loginId,
    role: 'branch',
    branchId: primaryBranch.id,
    allowedBranchIds: resolvedBranchIds,
    allowedCategories,
    label: rec.label || defaultLabel,
    shortLabel: shortSummary,
    isBuiltIn: false,
  };
}

function mergeCredentialMaps(
  base: Record<string, BranchCredentialRecord>,
  incoming?: Record<string, BranchCredentialRecord> | null
): boolean {
  if (!incoming || typeof incoming !== 'object') return false;
  let changed = false;
  for (const [rawId, rec] of Object.entries(incoming)) {
    const loginId = rawId.trim().toLowerCase();
    const isTombstone = Boolean(rec?.deleted);
    if (!rec || (!isTombstone && (!rec.passwordHash || !rec.salt))) continue;
    const existing = base[loginId];
    const recVer = Number(rec.version || 1);
    const existingVer = Number(existing?.version || 0);
    const recTs = parseTs(rec.updatedAt);
    const existingTs = parseTs(existing?.updatedAt);
    if (!existing || recVer > existingVer || (recVer === existingVer && recTs > existingTs)) {
      const mergedAllowedBranches = Array.isArray(rec.allowedBranchIds)
        ? sanitizeAllowedBranchIds(rec.allowedBranchIds, rec.branchId)
        : undefined;
      base[loginId] = {
        loginId,
        passwordHash: isTombstone ? '' : rec.passwordHash,
        salt: isTombstone ? '' : rec.salt,
        isCustomPassword: Boolean(rec.isCustomPassword),
        version: recVer,
        updatedAt: rec.updatedAt || new Date().toISOString(),
        ...(rec.role ? { role: rec.role } : {}),
        ...(rec.branchId !== undefined ? { branchId: rec.branchId } : {}),
        ...(mergedAllowedBranches && mergedAllowedBranches.length > 0
          ? { allowedBranchIds: mergedAllowedBranches }
          : {}),
        ...(Array.isArray(rec.allowedCategories)
          ? {
              allowedCategories: sanitizeAllowedCategories(
                rec.allowedCategories,
                !isTombstone,
                mergedAllowedBranches && mergedAllowedBranches.length > 0
                  ? mergedAllowedBranches
                  : rec.branchId
              ),
            }
          : {}),
        ...(rec.label ? { label: rec.label } : {}),
        ...(rec.isBuiltIn !== undefined ? { isBuiltIn: Boolean(rec.isBuiltIn) } : {}),
        ...(isTombstone ? { deleted: true } : {}),
      };
      changed = true;
    }
  }
  return changed;
}

async function ensureBranchCredentialsMap(
  options?: { forceRefresh?: boolean }
): Promise<Record<string, BranchCredentialRecord>> {
  const forceRefresh = Boolean(options?.forceRefresh);
  if (
    !forceRefresh &&
    cachedBranchCredentials &&
    Date.now() - cachedBranchCredentialsAt < BRANCH_CREDENTIALS_CACHE_TTL_MS
  ) {
    return cachedBranchCredentials;
  }

  if (branchCredentialsInFlight && !forceRefresh) {
    return branchCredentialsInFlight;
  }

  const runLoad = async (): Promise<Record<string, BranchCredentialRecord>> => {
    const merged: Record<string, BranchCredentialRecord> = {};
    if (cachedBranchCredentials) {
      mergeCredentialMaps(merged, cachedBranchCredentials);
    }

    // 1. Merge disk codebase credential file
    mergeCredentialMaps(merged, readBranchCredentialsDiskFile());

    // 2. Merge local cache mirror only when running without remote DB
    if (!hasRemoteDbEnvConfigured()) {
      const local = readLocalFile();
      mergeCredentialMaps(merged, local.branchCredentials || {});
    }

    // 3. Merge remote DB if connected
    if (isPostgresConnected && pgPool) {
      try {
        const res = await pgQueryWithRetry(
          "SELECT data FROM battery_metadata WHERE key = 'branch_credentials'"
        );
        if (res.rows.length > 0 && res.rows[0].data) {
          const parsed =
            typeof res.rows[0].data === 'string'
              ? JSON.parse(res.rows[0].data)
              : res.rows[0].data;
          mergeCredentialMaps(merged, parsed);
        }
      } catch (err) {
        console.warn('[DBMS] PG read branch_credentials warning:', err);
      }
    } else if (isSupabaseReady && supabaseClient) {
      try {
        const { data, error } = await supabaseClient
          .from('battery_metadata')
          .select('data')
          .eq('key', 'branch_credentials')
          .maybeSingle();
        if (!error && data?.data) {
          const parsed = typeof data.data === 'string' ? JSON.parse(data.data) : data.data;
          mergeCredentialMaps(merged, parsed);
        }
      } catch (err) {
        console.warn('[DBMS] Supabase read branch_credentials warning:', err);
      }
    }

    const rawPasscode = cleanPasscodeEnvValue(process.env.DEFAULT_BRANCH_PASSCODE);
    if (!rawPasscode && isProductionRuntime()) {
      throw new Error('CRITICAL SECURITY: DEFAULT_BRANCH_PASSCODE environment variable is not configured in production. Startup aborted.');
    }
    const initialPasscode = rawPasscode || 'VolmoSecure2026!';
    const now = new Date().toISOString();
    let bootstrapped = false;
    for (const acct of BRANCH_LOGIN_ACCOUNTS) {
      const existing = merged[acct.loginId];
      if (existing?.deleted) {
        continue;
      }
      if (!existing) {
        const salt = crypto.randomBytes(16).toString('hex');
        merged[acct.loginId] = {
          loginId: acct.loginId,
          passwordHash: hashPasswordWithScrypt(initialPasscode, salt),
          salt,
          isCustomPassword: false,
          version: 1,
          updatedAt: now,
          role: acct.role,
          branchId: acct.branchId,
          allowedCategories: [...acct.allowedCategories],
          label: acct.label,
          isBuiltIn: true,
          deleted: false,
        };
        bootstrapped = true;
      }
    }

    cachedBranchCredentials = merged;
    cachedBranchCredentialsAt = Date.now();
    if (bootstrapped || !fs.existsSync(BRANCH_CREDENTIALS_FILE)) {
      writeBranchCredentialsDiskFile(merged);
      mirrorToLocalFile((state) => {
        state.branchCredentials = merged;
      });
      if (isPostgresConnected && pgPool) {
        pgQueryWithRetry(
          `INSERT INTO battery_metadata (key, data, updated_at)
           VALUES ('branch_credentials', $1, NOW())
           ON CONFLICT (key) DO UPDATE SET data = $1, updated_at = NOW()`,
          [JSON.stringify(merged)]
        ).catch(() => {});
      } else if (isSupabaseReady && supabaseClient) {
        supabaseClient
          .from('battery_metadata')
          .upsert(
            { key: 'branch_credentials', data: merged, updated_at: now },
            { onConflict: 'key' }
          )
          .then(() => {}, () => {});
      }
    }

    return merged;
  };

  branchCredentialsInFlight = runLoad();
  try {
    return await branchCredentialsInFlight;
  } finally {
    branchCredentialsInFlight = null;
  }
}

async function persistBranchCredentialsMap(
  credsMap: Record<string, BranchCredentialRecord>,
  commitMessage: string
): Promise<GitHubCommitResult> {
  await assertRemoteDbReadyIfConfigured();

  let persistedToRemote = false;
  if (isPostgresConnected && pgPool) {
    try {
      await pgQueryWithRetry(
        `INSERT INTO battery_metadata (key, data, updated_at)
         VALUES ('branch_credentials', $1, NOW())
         ON CONFLICT (key) DO UPDATE SET data = $1, updated_at = NOW()`,
        [JSON.stringify(credsMap)]
      );
      persistedToRemote = true;
    } catch (err: any) {
      const msg = markRemoteDbFailure('postgresql', err);
      throw new RemoteDbUnavailableError(`Failed to save branch credentials to PostgreSQL: ${msg}`);
    }
  } else if (isSupabaseReady && supabaseClient) {
    try {
      const { error } = await supabaseClient.from('battery_metadata').upsert(
        {
          key: 'branch_credentials',
          data: credsMap,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'key' }
      );
      if (error) throw error;
      persistedToRemote = true;
    } catch (err: any) {
      const msg = markRemoteDbFailure('supabase', err);
      throw new RemoteDbUnavailableError(`Failed to save branch credentials to Supabase: ${msg}`);
    }
  }

  cachedBranchCredentials = credsMap;
  cachedBranchCredentialsAt = Date.now();
  const serializedFile = writeBranchCredentialsDiskFile(credsMap);

  if (!isStrictRemoteRequired() || persistedToRemote) {
    mirrorToLocalFile((local) => {
      local.branchCredentials = credsMap;
    });
  }

  scheduleCloudSpaceBackup('branch_credentials_updated', 1500);
  return commitHashedCredentialsToGitHub(
    'data/branch-credentials.json',
    serializedFile,
    commitMessage
  );
}

export async function getBranchCredentialVersion(loginId: string): Promise<number> {
  const normalized = loginId.trim().toLowerCase();
  const map = await ensureBranchCredentialsMap();
  return map[normalized]?.version || 1;
}

export async function getBranchCredentialMeta(loginId: string): Promise<{
  active: boolean;
  version: number;
  account: BranchLoginAccountMeta | null;
}> {
  const normalized = loginId.trim().toLowerCase();
  const map = await ensureBranchCredentialsMap();
  const rec = map[normalized];
  if (!rec || rec.deleted) {
    return { active: false, version: rec?.version || 1, account: null };
  }
  const account = resolveAccountMetaFromRecord(normalized, rec);
  return {
    active: Boolean(account),
    version: rec.version || 1,
    account,
  };
}

export async function verifyBranchLoginPassword(
  rawLoginId: string,
  password: string
): Promise<{
  valid: boolean;
  account?: BranchLoginAccountMeta;
  version?: number;
}> {
  const loginId = typeof rawLoginId === 'string' ? rawLoginId.trim().toLowerCase() : '';
  if (!loginId || typeof password !== 'string' || !password) {
    return { valid: false };
  }

  const map = await ensureBranchCredentialsMap({ forceRefresh: true });
  const rec = map[loginId];
  if (!rec || rec.deleted || !rec.passwordHash || !rec.salt) {
    return { valid: false };
  }

  const account = resolveAccountMetaFromRecord(loginId, rec);
  if (!account) {
    return { valid: false };
  }

  const computedHash = hashPasswordWithScrypt(password, rec.salt);
  const bufA = Buffer.from(computedHash, 'hex');
  const bufB = Buffer.from(rec.passwordHash, 'hex');
  const valid = bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);

  return valid ? { valid: true, account, version: rec.version } : { valid: false };
}

export async function getBranchCredentialsSummary(): Promise<{
  credentials: BranchCredentialSummary[];
  githubStatus: ReturnType<typeof getGitHubSyncStatus>;
}> {
  const map = await ensureBranchCredentialsMap();
  const builtInIds = new Set(BRANCH_LOGIN_ACCOUNTS.map((a) => a.loginId));
  const credentials: BranchCredentialSummary[] = [];

  for (const acct of BRANCH_LOGIN_ACCOUNTS) {
    const rec = map[acct.loginId];
    const resolved = resolveAccountMetaFromRecord(acct.loginId, rec) || acct;
    credentials.push({
      loginId: resolved.loginId,
      role: resolved.role,
      branchId: resolved.branchId,
      allowedBranchIds: resolved.allowedBranchIds,
      allowedCategories: resolved.allowedCategories,
      label: resolved.label,
      isBuiltIn: true,
      isCustomPassword: Boolean(rec?.isCustomPassword),
      version: rec?.version || 1,
      updatedAt: rec?.updatedAt || new Date().toISOString(),
    });
  }

  const customSummaries: BranchCredentialSummary[] = [];
  for (const [id, rec] of Object.entries(map)) {
    if (builtInIds.has(id) || rec.deleted) continue;
    const resolved = resolveAccountMetaFromRecord(id, rec);
    if (!resolved) continue;
    customSummaries.push({
      loginId: resolved.loginId,
      role: resolved.role,
      branchId: resolved.branchId,
      allowedBranchIds: resolved.allowedBranchIds,
      allowedCategories: resolved.allowedCategories,
      label: resolved.label,
      isBuiltIn: false,
      isCustomPassword: Boolean(rec.isCustomPassword),
      version: rec.version || 1,
      updatedAt: rec.updatedAt || new Date().toISOString(),
    });
  }

  customSummaries.sort((a, b) => {
    const numA = BRANCHES.find((br) => br.id === a.branchId)?.number || 99;
    const numB = BRANCHES.find((br) => br.id === b.branchId)?.number || 99;
    if (numA !== numB) return numA - numB;
    return a.loginId.localeCompare(b.loginId);
  });

  return {
    credentials: [...credentials, ...customSummaries],
    githubStatus: getGitHubSyncStatus(),
  };
}

export async function updateBranchLoginPassword(
  rawLoginId: string,
  newPassword: string
): Promise<{
  summary: BranchCredentialSummary;
  githubSync: GitHubCommitResult;
}> {
  return withDbKeyLock('meta:branch_credentials', async () => {
    const loginId = typeof rawLoginId === 'string' ? rawLoginId.trim().toLowerCase() : '';
    const map = { ...(await ensureBranchCredentialsMap()) };
    const prev = map[loginId];
    const account = resolveAccountMetaFromRecord(loginId, prev);
    if (!account || prev?.deleted) {
      throw new Error('Unknown branch or master login ID');
    }
    if (typeof newPassword !== 'string' || newPassword.length < 4) {
      throw new Error('Password must be at least 4 characters long');
    }

    const nextVersion = (prev?.version || 1) + 1;
    const now = new Date().toISOString();
    const salt = crypto.randomBytes(16).toString('hex');

    map[loginId] = {
      loginId,
      passwordHash: hashPasswordWithScrypt(newPassword, salt),
      salt,
      isCustomPassword: true,
      version: nextVersion,
      updatedAt: now,
      role: account.role,
      branchId: account.branchId,
      ...(account.allowedBranchIds.length > 0
        ? { allowedBranchIds: [...account.allowedBranchIds] }
        : {}),
      allowedCategories: [...account.allowedCategories],
      label: account.label,
      isBuiltIn: Boolean(account.isBuiltIn),
    };

    const githubSync = await persistBranchCredentialsMap(
      map,
      `security: rotate hashed credential for ${loginId} (v${nextVersion})`
    );

    await logAudit('ADMIN_BRANCH_PASSWORD_UPDATED', {
      loginId,
      label: account.label,
      version: nextVersion,
      githubSynced: githubSync.synced,
      timestamp: now,
    });

    return {
      summary: {
        loginId: account.loginId,
        role: account.role,
        branchId: account.branchId,
        allowedBranchIds: account.allowedBranchIds,
        allowedCategories: [...account.allowedCategories],
        label: account.label,
        isBuiltIn: Boolean(account.isBuiltIn),
        isCustomPassword: true,
        version: nextVersion,
        updatedAt: now,
      },
      githubSync,
    };
  });
}

export async function bulkUpdateBranchLoginPasswords(
  updates: Array<{ loginId: string; newPassword: string }>
): Promise<{
  updatedIds: string[];
  credentials: BranchCredentialSummary[];
  githubSync: GitHubCommitResult;
}> {
  if (!Array.isArray(updates) || updates.length === 0) {
    throw new Error('At least one password update is required');
  }

  return withDbKeyLock('meta:branch_credentials', async () => {
    const map = { ...(await ensureBranchCredentialsMap()) };
    const now = new Date().toISOString();
    const updatedIds: string[] = [];

    for (const item of updates) {
      const loginId = typeof item?.loginId === 'string' ? item.loginId.trim().toLowerCase() : '';
      const prev = map[loginId];
      const account = resolveAccountMetaFromRecord(loginId, prev);
      if (!account || prev?.deleted) {
        throw new Error(`Unknown login ID: ${item?.loginId}`);
      }
      if (typeof item?.newPassword !== 'string' || item.newPassword.length < 4) {
        throw new Error(`Password for ${loginId} must be at least 4 characters long`);
      }

      const nextVersion = (prev?.version || 1) + 1;
      const salt = crypto.randomBytes(16).toString('hex');
      map[loginId] = {
        loginId,
        passwordHash: hashPasswordWithScrypt(item.newPassword, salt),
        salt,
        isCustomPassword: true,
        version: nextVersion,
        updatedAt: now,
        role: account.role,
        branchId: account.branchId,
        ...(account.allowedBranchIds.length > 0
          ? { allowedBranchIds: [...account.allowedBranchIds] }
          : {}),
        allowedCategories: [...account.allowedCategories],
        label: account.label,
        isBuiltIn: Boolean(account.isBuiltIn),
      };
      updatedIds.push(loginId);
    }

    const githubSync = await persistBranchCredentialsMap(
      map,
      `security: rotate hashed credentials for [${updatedIds.join(', ')}]`
    );

    await logAudit('ADMIN_BRANCH_PASSWORDS_BULK_UPDATED', {
      updatedIds,
      githubSynced: githubSync.synced,
      timestamp: now,
    });

    const { credentials } = await getBranchCredentialsSummary();
    return {
      updatedIds,
      credentials,
      githubSync,
    };
  });
}

export async function createBranchLoginUser(input: {
  loginId: string;
  branchId?: string;
  allowedBranchIds?: string[];
  label?: string;
  password: string;
  allowedCategories: StockCategoryId[];
}): Promise<{
  summary: BranchCredentialSummary;
  githubSync: GitHubCommitResult;
}> {
  return withDbKeyLock('meta:branch_credentials', async () => {
    const loginId = typeof input?.loginId === 'string' ? input.loginId.trim().toLowerCase() : '';
    if (!/^[a-z0-9][a-z0-9._-]{1,39}$/.test(loginId)) {
      throw new Error('Login ID must be 2–40 characters (letters, numbers, dot, underscore, or hyphen).');
    }

    const resolvedBranchIds = sanitizeAllowedBranchIds(input?.allowedBranchIds, input?.branchId);
    if (resolvedBranchIds.length === 0) {
      throw new Error('Please select at least one valid branch.');
    }

    const matchedBranches = resolvedBranchIds
      .map((id) => BRANCHES.find((b) => b.id === id))
      .filter((b): b is NonNullable<typeof b> => Boolean(b));
    const primaryBranch = matchedBranches[0];
    if (!primaryBranch) {
      throw new Error('Please select a valid branch.');
    }

    if (typeof input?.password !== 'string' || input.password.length < 4) {
      throw new Error('Password must be at least 4 characters long.');
    }

    const allowedCategories = sanitizeAllowedCategories(
      input?.allowedCategories,
      false,
      resolvedBranchIds
    );
    if (allowedCategories.length === 0) {
      throw new Error('Select at least one stock category permission (Battery, Charger, or Vehicle).');
    }

    const map = { ...(await ensureBranchCredentialsMap()) };
    const builtIn = BRANCH_LOGIN_ACCOUNTS.find((a) => a.loginId === loginId);
    if (builtIn) {
      throw new Error(`"${loginId}" is a built-in system ID. Choose another Login ID.`);
    }

    const existing = map[loginId];
    if (existing && !existing.deleted) {
      throw new Error(`Login ID "${loginId}" already exists.`);
    }

    const now = new Date().toISOString();
    const nextVersion = (existing?.version || 0) + 1;
    const salt = crypto.randomBytes(16).toString('hex');
    const branchSummaryLabel =
      matchedBranches.length > 1
        ? matchedBranches.map((b) => b.shortName).join(' + ')
        : primaryBranch.shortName;
    const cleanLabel =
      typeof input.label === 'string' && input.label.trim()
        ? `${branchSummaryLabel} — ${input.label.trim().slice(0, 60)}`
        : matchedBranches.length > 1
        ? `${branchSummaryLabel} (${loginId})`
        : `${primaryBranch.name} (${loginId})`;

    map[loginId] = {
      loginId,
      passwordHash: hashPasswordWithScrypt(input.password, salt),
      salt,
      isCustomPassword: true,
      version: nextVersion,
      updatedAt: now,
      role: 'branch',
      branchId: primaryBranch.id,
      allowedBranchIds: resolvedBranchIds,
      allowedCategories,
      label: cleanLabel,
      isBuiltIn: false,
    };

    const githubSync = await persistBranchCredentialsMap(
      map,
      `security: create branch user ${loginId} for [${resolvedBranchIds.join(', ')}]`
    );

    await logAudit('ADMIN_BRANCH_USER_CREATED', {
      loginId,
      branchId: primaryBranch.id,
      allowedBranchIds: resolvedBranchIds,
      allowedCategories,
      label: cleanLabel,
      githubSynced: githubSync.synced,
      timestamp: now,
    });

    return {
      summary: {
        loginId,
        role: 'branch',
        branchId: primaryBranch.id,
        allowedBranchIds: resolvedBranchIds,
        allowedCategories,
        label: cleanLabel,
        isBuiltIn: false,
        isCustomPassword: true,
        version: nextVersion,
        updatedAt: now,
      },
      githubSync,
    };
  });
}

export async function updateBranchUserPermissions(input: {
  loginId: string;
  allowedBranchIds?: string[];
  allowedCategories: StockCategoryId[];
  label?: string;
}): Promise<{
  summary: BranchCredentialSummary;
  githubSync: GitHubCommitResult;
}> {
  return withDbKeyLock('meta:branch_credentials', async () => {
    const loginId = typeof input?.loginId === 'string' ? input.loginId.trim().toLowerCase() : '';
    const map = { ...(await ensureBranchCredentialsMap()) };
    const prev = map[loginId];
    const account = resolveAccountMetaFromRecord(loginId, prev);
    if (!account || prev?.deleted) {
      throw new Error('Unknown branch or master login ID');
    }

    if (account.role === 'master') {
      throw new Error('Master administrator account always retains access to all stock categories.');
    }

    let nextAllowedBranchIds = account.allowedBranchIds;
    if (input.allowedBranchIds !== undefined) {
      if (account.isBuiltIn) {
        const sanitizedIncoming = sanitizeAllowedBranchIds(input.allowedBranchIds);
        const sameAsBuiltIn =
          sanitizedIncoming.length === account.allowedBranchIds.length &&
          sanitizedIncoming.every((id, idx) => id === account.allowedBranchIds[idx]);
        if (!sameAsBuiltIn) {
          throw new Error('Built-in branch login IDs (1–5) stay assigned to their fixed branch. Create a custom user for multi-branch access.');
        }
      } else {
        const sanitizedIncoming = sanitizeAllowedBranchIds(input.allowedBranchIds);
        if (sanitizedIncoming.length === 0) {
          throw new Error('At least one valid branch must remain assigned to this user.');
        }
        nextAllowedBranchIds = sanitizedIncoming;
      }
    }

    const nextPrimaryBranchId = nextAllowedBranchIds[0] || account.branchId;
    const allowedCategories = sanitizeAllowedCategories(
      input?.allowedCategories,
      false,
      nextAllowedBranchIds
    );
    if (allowedCategories.length === 0) {
      throw new Error('At least one stock category permission must remain enabled.');
    }

    const now = new Date().toISOString();
    const nextVersion = (prev?.version || 1) + 1;
    let updatedLabel =
      typeof input.label === 'string' && input.label.trim()
        ? input.label.trim().slice(0, 80)
        : account.label;

    if (!account.isBuiltIn && input.allowedBranchIds !== undefined && !(typeof input.label === 'string' && input.label.trim())) {
      const matchedBranches = nextAllowedBranchIds
        .map((id) => BRANCHES.find((b) => b.id === id))
        .filter((b): b is NonNullable<typeof b> => Boolean(b));
      const branchSummaryLabel =
        matchedBranches.length > 1
          ? matchedBranches.map((b) => b.shortName).join(' + ')
          : matchedBranches[0]?.shortName || nextPrimaryBranchId || '';
      const dashIdx = account.label.indexOf(' — ');
      if (dashIdx !== -1) {
        const customRolePart = account.label.slice(dashIdx + 3).trim();
        updatedLabel = customRolePart ? `${branchSummaryLabel} — ${customRolePart}` : `${branchSummaryLabel} (${loginId})`;
      } else if (account.label.endsWith(`(${loginId})`)) {
        updatedLabel =
          matchedBranches.length > 1
            ? `${branchSummaryLabel} (${loginId})`
            : `${matchedBranches[0]?.name || branchSummaryLabel} (${loginId})`;
      }
    }

    map[loginId] = {
      ...prev,
      loginId,
      version: nextVersion,
      updatedAt: now,
      role: account.role,
      branchId: nextPrimaryBranchId,
      allowedBranchIds: nextAllowedBranchIds,
      allowedCategories,
      label: updatedLabel,
      isBuiltIn: Boolean(account.isBuiltIn),
    };

    const githubSync = await persistBranchCredentialsMap(
      map,
      `security: update access for ${loginId} [branches: ${nextAllowedBranchIds.join(', ')} | cats: ${allowedCategories.join(', ')}]`
    );

    await logAudit('ADMIN_BRANCH_USER_PERMISSIONS_UPDATED', {
      loginId,
      allowedBranchIds: nextAllowedBranchIds,
      allowedCategories,
      label: updatedLabel,
      version: nextVersion,
      githubSynced: githubSync.synced,
      timestamp: now,
    });

    return {
      summary: {
        loginId: account.loginId,
        role: account.role,
        branchId: nextPrimaryBranchId,
        allowedBranchIds: nextAllowedBranchIds,
        allowedCategories,
        label: updatedLabel,
        isBuiltIn: Boolean(account.isBuiltIn),
        isCustomPassword: Boolean(prev.isCustomPassword),
        version: nextVersion,
        updatedAt: now,
      },
      githubSync,
    };
  });
}

export async function deleteBranchLoginUser(rawLoginId: string): Promise<{
  deletedLoginId: string;
  githubSync: GitHubCommitResult;
}> {
  return withDbKeyLock('meta:branch_credentials', async () => {
    const loginId = typeof rawLoginId === 'string' ? rawLoginId.trim().toLowerCase() : '';
    if (BRANCH_LOGIN_ACCOUNTS.some((a) => a.loginId === loginId)) {
      throw new Error(`Built-in login "${loginId}" cannot be deleted.`);
    }

    const map = { ...(await ensureBranchCredentialsMap()) };
    const prev = map[loginId];
    if (!prev || prev.deleted) {
      throw new Error(`User "${loginId}" does not exist.`);
    }

    const now = new Date().toISOString();
    const nextVersion = (prev.version || 1) + 1;
    map[loginId] = {
      loginId,
      passwordHash: '',
      salt: '',
      isCustomPassword: false,
      version: nextVersion,
      updatedAt: now,
      branchId: prev.branchId,
      isBuiltIn: false,
      deleted: true,
    };

    const githubSync = await persistBranchCredentialsMap(
      map,
      `security: remove custom branch user ${loginId}`
    );

    await logAudit('ADMIN_BRANCH_USER_DELETED', {
      loginId,
      branchId: prev.branchId,
      githubSynced: githubSync.synced,
      timestamp: now,
    });

    return { deletedLoginId: loginId, githubSync };
  });
}

// =========================================================================
// Audit Logs & Full Backend Data Analysis Engine
// =========================================================================

export async function getAuditLogs(limit = 50): Promise<
  Array<{ id?: number | string; action: string; details?: any; timestamp: string }>
> {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  await assertRemoteDbReadyIfConfigured();

  if (isPostgresConnected && pgPool) {
    try {
      const res = await pgQueryWithRetry(
        'SELECT id, action, details, created_at FROM audit_logs ORDER BY created_at DESC LIMIT $1',
        [safeLimit]
      );
      return res.rows.map((r) => ({
        id: r.id,
        action: r.action,
        details: typeof r.details === 'string' ? JSON.parse(r.details) : r.details,
        timestamp:
          r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      }));
    } catch (err: any) {
      const msg = markRemoteDbFailure('postgresql', err);
      console.error('[DBMS] PG getAuditLogs error:', msg);
      if (isStrictRemoteRequired()) {
        throw new RemoteDbUnavailableError(msg || 'PostgreSQL getAuditLogs failed');
      }
    }
  }

  if (isSupabaseReady && supabaseClient) {
    try {
      const { data, error } = await supabaseClient
        .from('audit_logs')
        .select('id, action, details, created_at')
        .order('created_at', { ascending: false })
        .limit(safeLimit);
      if (!error && Array.isArray(data)) {
        return data.map((r: any) => ({
          id: r.id,
          action: r.action,
          details: typeof r.details === 'string' ? JSON.parse(r.details) : r.details,
          timestamp: r.created_at,
        }));
      }
      if (error) {
        const msg = markRemoteDbFailure('supabase', error);
        if (isStrictRemoteRequired()) {
          throw new RemoteDbUnavailableError(msg || 'Supabase getAuditLogs failed');
        }
      }
    } catch (err: any) {
      if (err instanceof RemoteDbUnavailableError) throw err;
      const msg = markRemoteDbFailure('supabase', err);
      console.error('[DBMS] Supabase getAuditLogs error:', msg);
      if (isStrictRemoteRequired()) {
        throw new RemoteDbUnavailableError(msg || 'Supabase getAuditLogs failed');
      }
    }
  }

  if (isStrictRemoteRequired()) {
    throw new RemoteDbUnavailableError('Supabase database is disconnected.');
  }

  const local = readLocalFile();
  return (local.logs || []).slice(0, safeLimit).map((l: any, idx: number) => ({
    id: `local_${idx}`,
    action: l.action || 'LOG',
    details: l.details || l.date || undefined,
    timestamp: l.timestamp || new Date().toISOString(),
  }));
}

function toIsoDateServer(ddmmyyyy?: string): string {
  if (!ddmmyyyy) return '';
  const parts = String(ddmmyyyy).split('-');
  if (parts.length !== 3) return String(ddmmyyyy);
  return `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
}

export async function getBackendAnalyticsSnapshot() {
  const [
    records,
    columns,
    teamMembers,
    serialsMap,
    chargerSerialsMap,
    vehicleSerialsMap,
    chassisSerialsMap,
    motorSerialsMap,
    controllerSerialsMap,
    chargerLedgers,
    chargerColumns,
    vehicleLedgers,
    vehicleColumns,
    chargerRecords,
    vehicleRecords,
    chassisLedgers,
    motorLedgers,
    controllerLedgers,
    chassisColumns,
    motorColumns,
    controllerColumns,
    branchTransfers,
    auditLogs,
    cloudBackups,
  ] = await Promise.all([
    getAllRecords(),
    getColumns(),
    getTeamMembers(),
    getAllSerials(),
    getAllChargerSerials(),
    getAllVehicleSerials(),
    getAllComponentSerials('chassis'),
    getAllComponentSerials('motor'),
    getAllComponentSerials('controller'),
    getAllChargerLedgers(),
    getChargerColumns(),
    getAllVehicleLedgers(),
    getVehicleColumns(),
    getChargerRecords(),
    getVehicleRecords(),
    getAllComponentLedgers('chassis'),
    getAllComponentLedgers('motor'),
    getAllComponentLedgers('controller'),
    getComponentColumns('chassis').catch(() => DEFAULT_CHASSIS_COLUMNS),
    getComponentColumns('motor').catch(() => DEFAULT_MOTOR_COLUMNS),
    getComponentColumns('controller').catch(() => DEFAULT_CONTROLLER_COLUMNS),
    getBranchTransfers(),
    getAuditLogs(50),
    listCloudSpaceBackups().catch(() => ({
      cloudinaryConfigured: false,
      backups: [],
    })),
  ]);

  const dbStatus = getDbStatus();
  const serialList = Object.values(serialsMap);
  const allCols = (columns.length > 0 ? columns : DEFAULT_BATTERY_COLUMNS).filter(
    (c) => !isStandaloneBatteryColumn(c)
  );
  const allChargerCols = chargerColumns.length > 0 ? chargerColumns : DEFAULT_CHARGER_COLUMNS;
  const allVehicleCols = vehicleColumns.length > 0 ? vehicleColumns : DEFAULT_VEHICLE_COLUMNS;
  const allChassisCols = chassisColumns.length > 0 ? chassisColumns : DEFAULT_CHASSIS_COLUMNS;
  const allMotorCols = motorColumns.length > 0 ? motorColumns : DEFAULT_MOTOR_COLUMNS;
  const allControllerCols =
    controllerColumns.length > 0 ? controllerColumns : DEFAULT_CONTROLLER_COLUMNS;

  let localDbBytes = 0;
  try {
    if (fs.existsSync(DATA_FILE)) {
      localDbBytes = fs.statSync(DATA_FILE).size;
    }
  } catch {}

  const serialStatusCounts = {
    in_stock: 0,
    dispatched: 0,
    in_repair: 0,
    service_standby: 0,
  };
  serialList.forEach((s) => {
    if (s.status === 'in_stock') serialStatusCounts.in_stock += 1;
    else if (s.status === 'dispatched') serialStatusCounts.dispatched += 1;
    else if (s.status === 'in_repair') serialStatusCounts.in_repair += 1;
    else if (s.status === 'service_standby') serialStatusCounts.service_standby += 1;
  });

  // Group records by branch
  const recordsByBranch = new Map<string, DayRecord[]>();
  BRANCHES.forEach((b) => recordsByBranch.set(b.id, []));

  Object.entries(records).forEach(([key, rec]) => {
    if (!rec || !rec.date) return;
    const parsed = parseBatteryRecordKey(key);
    const branchId = rec.branchId || parsed.branchId || DEFAULT_BRANCH_ID;
    const list = recordsByBranch.get(branchId) || [];
    list.push({ ...rec, branchId });
    recordsByBranch.set(branchId, list);
  });

  // Helper to compute totals for one record (mirrors calculateRecordTotals)
  const computeTotals = (rec: DayRecord, colsToUse: BatteryColumn[] = allCols) => {
    let open = 0;
    let inQty = 0;
    let outQty = 0;
    let close = 0;
    const closingByCol: Record<string, number> = {};
    colsToUse
      .filter((col) => !isStandaloneBatteryColumn(col))
      .forEach((col) => {
        const o = Number(rec.stock?.[col.id] || 0);
        const i = Number(rec.inStock?.[col.id] || 0);
        const ou = Number(rec.outStock?.[col.id] || 0);
        const c = o + i + ou;
        closingByCol[col.id] = c;
        open += o;
        inQty += i;
        outQty += ou;
        close += c;
      });
    const rOpen = Number(rec.stock?.['repair'] || 0);
    const rIn = Number(rec.inStock?.['repair'] || 0);
    const rOut = Number(rec.outStock?.['repair'] || 0);
    const rClose = rOpen + rIn + rOut;
    closingByCol['repair'] = rClose;

    const sOpen = Number(rec.stock?.['service'] || 0);
    const sIn = Number(rec.inStock?.['service'] || 0);
    const sOut = Number(rec.outStock?.['service'] || 0);
    const sClose = sOpen + sIn + sOut;
    closingByCol['service'] = sClose;

    const lOpen = Number(rec.stock?.[LEAD_ACID_BATTERY_COL_ID] || 0);
    const lIn = Number(rec.inStock?.[LEAD_ACID_BATTERY_COL_ID] || 0);
    const lOut = Number(rec.outStock?.[LEAD_ACID_BATTERY_COL_ID] || 0);
    const lClose = lOpen + lIn + lOut;
    closingByCol[LEAD_ACID_BATTERY_COL_ID] = lClose;

    return {
      open,
      inQty,
      outQty,
      close,
      repairIn: rIn,
      repairOut: rOut,
      repairClose: rClose,
      serviceIn: sIn,
      serviceOut: sOut,
      serviceClose: sClose,
      leadAcidIn: lIn,
      leadAcidOut: lOut,
      leadAcidClose: lClose,
      closingByCol,
    };
  };

  // Compute Charger & Vehicle closing totals per branch (from latest composite key per branch)
  const computeSecondaryLatest = (mapObj: Record<string, any>) => {
    const latestByBranch = new Map<string, { iso: string; totalClosing: number; entries: number }>();
    Object.values(mapObj || {}).forEach((entry: any) => {
      if (!entry || !entry.branchId) return;
      const iso = toIsoDateServer(entry.date);
      const items = entry.items || {};
      let sum = 0;
      Object.values(items).forEach((row: any) => {
        if (row && typeof row === 'object') {
          const closing =
            Number(row.opening || 0) +
            Number(row.inward ?? row.in ?? 0) +
            Number(row.outward ?? row.out ?? 0);
          sum += Math.max(0, closing);
        } else if (typeof row === 'number') {
          sum += Math.max(0, row);
        }
      });
      const prev = latestByBranch.get(entry.branchId);
      if (!prev || iso >= prev.iso) {
        latestByBranch.set(entry.branchId, {
          iso,
          totalClosing: sum,
          entries: (prev?.entries || 0) + 1,
        });
      } else {
        prev.entries += 1;
      }
    });
    return latestByBranch;
  };

  const chargerLedgerLatestByBranch = new Map<
    string,
    { iso: string; lastModified: string; totalClosing: number }
  >();
  Object.entries(chargerLedgers || {}).forEach(([key, rec]) => {
    if (!rec || !rec.date) return;
    const parsed = parseBatteryRecordKey(key);
    const bId = rec.branchId || parsed.branchId || DEFAULT_BRANCH_ID;
    const iso = toIsoDateServer(rec.date);
    const lastModified = String(rec.lastModified || '');
    const t = computeTotals(rec, allChargerCols);
    const totalClosing = Math.max(0, t.close + t.repairClose + t.serviceClose);
    const prev = chargerLedgerLatestByBranch.get(bId);
    if (!prev || iso > prev.iso || (iso === prev.iso && lastModified >= prev.lastModified)) {
      chargerLedgerLatestByBranch.set(bId, { iso, lastModified, totalClosing });
    }
  });

  const vehicleLedgerLatestByBranch = new Map<
    string,
    { iso: string; lastModified: string; totalClosing: number }
  >();
  Object.entries(vehicleLedgers || {}).forEach(([key, rec]) => {
    if (!rec || !rec.date) return;
    const parsed = parseBatteryRecordKey(key);
    const bId = rec.branchId || parsed.branchId || DEFAULT_BRANCH_ID;
    const iso = toIsoDateServer(rec.date);
    const lastModified = String(rec.lastModified || '');
    const t = computeTotals(rec, allVehicleCols);
    const totalClosing = Math.max(0, t.close + t.repairClose + t.serviceClose);
    const prev = vehicleLedgerLatestByBranch.get(bId);
    if (!prev || iso > prev.iso || (iso === prev.iso && lastModified >= prev.lastModified)) {
      vehicleLedgerLatestByBranch.set(bId, { iso, lastModified, totalClosing });
    }
  });

  const chargerLatestByBranch = computeSecondaryLatest(chargerRecords);
  const vehicleLatestByBranch = computeSecondaryLatest(vehicleRecords);

  // Per-branch analytics + overview totals
  let totalStandardClosing = 0;
  let totalLeadAcidClosing = 0;
  let totalRepairClosing = 0;
  let totalServiceClosing = 0;
  let cumulativeInward = 0;
  let cumulativeOutward = 0;
  let totalUnserializedGap = 0;
  let activeBranchesWithData = 0;

  const latestRecordByBranch = new Map<string, { rec: DayRecord; totals: ReturnType<typeof computeTotals> }>();

  const branchAnalytics = BRANCHES.map((branch) => {
    const recs = (recordsByBranch.get(branch.id) || []).sort((a, b) =>
      toIsoDateServer(a.date).localeCompare(toIsoDateServer(b.date))
    );
    if (recs.length > 0) activeBranchesWithData += 1;

    let branchCumIn = 0;
    let branchCumOut = 0;
    recs.forEach((r) => {
      const t = computeTotals(r);
      branchCumIn += t.inQty + t.leadAcidIn + t.repairIn + t.serviceIn;
      branchCumOut +=
        Math.abs(t.outQty) +
        Math.abs(t.leadAcidOut) +
        Math.abs(t.repairOut) +
        Math.abs(t.serviceOut);
    });

    cumulativeInward += branchCumIn;
    cumulativeOutward += branchCumOut;

    const latestRec = recs.length > 0 ? recs[recs.length - 1] : null;
    const latestTotals = latestRec ? computeTotals(latestRec) : null;

    if (latestRec && latestTotals) {
      latestRecordByBranch.set(branch.id, { rec: latestRec, totals: latestTotals });
      totalStandardClosing += latestTotals.close;
      totalLeadAcidClosing += latestTotals.leadAcidClose;
      totalRepairClosing += latestTotals.repairClose;
      totalServiceClosing += latestTotals.serviceClose;
    }

    const branchSerials = serialList.filter(
      (s) => (s.branchId || DEFAULT_BRANCH_ID) === branch.id
    );
    const sInStock = branchSerials.filter((s) => s.status === 'in_stock').length;
    const sDispatched = branchSerials.filter((s) => s.status === 'dispatched').length;
    const sInRepair = branchSerials.filter((s) => s.status === 'in_repair').length;
    const sStandby = branchSerials.filter((s) => s.status === 'service_standby').length;

    const branchPhysicalTotal =
      (latestTotals?.close || 0) +
      (latestTotals?.leadAcidClose || 0) +
      (latestTotals?.repairClose || 0) +
      (latestTotals?.serviceClose || 0);
    const branchTrackedAvailable = sInStock + sInRepair + sStandby;
    const unserializedGap = Math.max(0, branchPhysicalTotal - branchTrackedAvailable);
    totalUnserializedGap += unserializedGap;

    const incomingPending = branchTransfers.filter(
      (t) => t.toBranchId === branch.id && t.status !== 'received'
    );
    const incomingPendingUnits = incomingPending.reduce(
      (sum, t) =>
        sum +
        (t.items || [])
          .filter((it) => !it.received)
          .reduce((s2, it) => s2 + (it.quantity || 0), 0),
      0
    );
    const outgoingTransfersCount = branchTransfers.filter(
      (t) => t.fromBranchId === branch.id
    ).length;

    const hasChargerLedger = chargerLedgerLatestByBranch.has(branch.id);
    const chargerLedgerTotal = chargerLedgerLatestByBranch.get(branch.id)?.totalClosing || 0;
    const chargerLegacyTotal = chargerLatestByBranch.get(branch.id)?.totalClosing || 0;
    const hasVehicleLedger = vehicleLedgerLatestByBranch.has(branch.id);
    const vehicleLedgerTotal = vehicleLedgerLatestByBranch.get(branch.id)?.totalClosing || 0;
    const vehicleLegacyTotal = vehicleLatestByBranch.get(branch.id)?.totalClosing || 0;

    return {
      branchId: branch.id,
      branchNumber: branch.number,
      branchName: branch.name,
      shortName: branch.shortName,
      code: branch.code,
      ledgerDaysCount: recs.length,
      firstDate: recs[0]?.date || null,
      latestDate: latestRec?.date || null,
      lastModified: latestRec?.lastModified || null,
      latestOpening: latestTotals?.open || 0,
      latestIn: latestTotals?.inQty || 0,
      latestOut: latestTotals?.outQty || 0,
      latestClosing: latestTotals?.close || 0,
      latestRepairClosing: latestTotals?.repairClose || 0,
      latestServiceClosing: latestTotals?.serviceClose || 0,
      latestLeadAcidClosing: latestTotals?.leadAcidClose || 0,
      cumulativeIn: branchCumIn,
      cumulativeOut: branchCumOut,
      serialsInStock: sInStock,
      serialsDispatched: sDispatched,
      serialsInRepair: sInRepair,
      serialsServiceStandby: sStandby,
      serialsTotal: branchSerials.length,
      unserializedGap,
      incomingPendingTransfers: incomingPending.length,
      incomingPendingUnits,
      outgoingTransfersCount,
      chargerClosingTotal: hasChargerLedger ? chargerLedgerTotal : chargerLegacyTotal,
      vehicleClosingTotal: hasVehicleLedger ? vehicleLedgerTotal : vehicleLegacyTotal,
    };
  });

  // Model-wise analytics across all 5 branches
  const modelCatalog: Array<{ id: string; name: string; isSpecial: boolean }> = [
    ...allCols.map((c) => ({ id: c.id, name: c.name, isSpecial: false })),
    { id: LEAD_ACID_BATTERY_COL_ID, name: 'LEAD ACID BATTERY', isSpecial: true },
    { id: 'repair', name: 'OLD BATTERY FOR REPAIR', isSpecial: true },
    { id: 'service', name: 'SERVICE BATTERY', isSpecial: true },
  ];

  const modelAnalytics = modelCatalog.map((model) => {
    let currentClosingQty = 0;
    const branchStockBreakdown: Record<string, number> = {};

    BRANCHES.forEach((b) => {
      const latest = latestRecordByBranch.get(b.id);
      const qty = latest ? Number(latest.totals.closingByCol[model.id] || 0) : 0;
      branchStockBreakdown[b.id] = qty;
      currentClosingQty += qty;
    });

    let cumulativeInQty = 0;
    let cumulativeOutQty = 0;
    Object.values(records).forEach((rec) => {
      if (!rec) return;
      cumulativeInQty += Number(rec.inStock?.[model.id] || 0);
      cumulativeOutQty += Math.abs(Number(rec.outStock?.[model.id] || 0));
    });

    const matchingSerials = serialList.filter(
      (s) =>
        s.modelId === model.id ||
        s.modelName === model.name ||
        s.batchNo === model.name ||
        (model.id === LEAD_ACID_BATTERY_COL_ID &&
          isLeadAcidBatteryColumn({ id: s.modelId, name: s.modelName })) ||
        (model.id === 'service' && s.modelName.toUpperCase().includes('SERVICE'))
    );
    const inStockSerials = matchingSerials.filter((s) => s.status === 'in_stock').length;
    const dispatchedSerials = matchingSerials.filter((s) => s.status === 'dispatched').length;
    const inRepairSerials = matchingSerials.filter((s) => s.status === 'in_repair').length;
    const serviceStandbySerials = matchingSerials.filter(
      (s) => s.status === 'service_standby'
    ).length;

    const trackedAvailable =
      model.id === 'repair'
        ? inStockSerials + inRepairSerials
        : model.id === 'service'
        ? inStockSerials + serviceStandbySerials
        : inStockSerials;

    const unserializedGap = Math.max(0, currentClosingQty - trackedAvailable);
    const stockStatus: 'healthy' | 'low' | 'empty' =
      currentClosingQty <= 0 ? 'empty' : currentClosingQty <= 2 ? 'low' : 'healthy';

    return {
      modelId: model.id,
      modelName: model.name,
      isSpecial: model.isSpecial,
      currentClosingQty,
      cumulativeInQty,
      cumulativeOutQty,
      branchStockBreakdown,
      inStockSerials,
      dispatchedSerials,
      inRepairSerials,
      serviceStandbySerials,
      totalSerials: matchingSerials.length,
      unserializedGap,
      stockStatus,
    };
  });

  // Daily activity trend across all branches (chronological, last 30 active days)
  const dailyMap = new Map<
    string,
    {
      date: string;
      isoDate: string;
      totalIn: number;
      totalOut: number;
      closingBalance: number;
      branches: Set<string>;
    }
  >();

  Object.entries(records).forEach(([key, rec]) => {
    if (!rec || !rec.date) return;
    const parsed = parseBatteryRecordKey(key);
    const branchId = rec.branchId || parsed.branchId || DEFAULT_BRANCH_ID;
    const isoDate = toIsoDateServer(rec.date);
    const t = computeTotals(rec);
    const existing = dailyMap.get(rec.date) || {
      date: rec.date,
      isoDate,
      totalIn: 0,
      totalOut: 0,
      closingBalance: 0,
      branches: new Set<string>(),
    };
    existing.totalIn += t.inQty + t.leadAcidIn + t.repairIn + t.serviceIn;
    existing.totalOut +=
      Math.abs(t.outQty) +
      Math.abs(t.leadAcidOut) +
      Math.abs(t.repairOut) +
      Math.abs(t.serviceOut);
    existing.closingBalance += t.close + t.leadAcidClose + t.repairClose + t.serviceClose;
    existing.branches.add(branchId);
    dailyMap.set(rec.date, existing);
  });

  const dailyTrend = Array.from(dailyMap.values())
    .sort((a, b) => a.isoDate.localeCompare(b.isoDate))
    .slice(-30)
    .map((d) => ({
      date: d.date,
      isoDate: d.isoDate,
      totalIn: d.totalIn,
      totalOut: d.totalOut,
      closingBalance: d.closingBalance,
      activeBranchesCount: d.branches.size,
    }));

  // Partner / Customer / Dealer analysis + Complete Serial Movement History across all categories
  const partnerMap = new Map<
    string,
    { name: string; inCount: number; outCount: number; totalMovements: number }
  >();
  const recentMovements: Array<{
    eventId?: string;
    category: StockCategoryId;
    serialNo: string;
    modelId: string;
    modelName: string;
    batchNo?: string;
    chassisNo?: string;
    motorNo?: string;
    controllerNo?: string;
    currentHolderOrLocation?: string;
    type: string;
    date: string;
    branchId: string;
    branchName: string;
    partner?: string;
    vehicleOrLocation?: string;
    cause?: string;
    notes?: string;
    performedBy?: string;
    timestamp: string;
  }> = [];

  const categorySerialLists: Array<{
    category: StockCategoryId;
    list: BatterySerialItem[];
  }> = [
    { category: 'battery', list: serialList },
    { category: 'charger', list: Object.values(chargerSerialsMap || {}) },
    { category: 'vehicle', list: Object.values(vehicleSerialsMap || {}) },
    { category: 'chassis', list: Object.values(chassisSerialsMap || {}) },
    { category: 'motor', list: Object.values(motorSerialsMap || {}) },
    { category: 'controller', list: Object.values(controllerSerialsMap || {}) },
  ];

  categorySerialLists.forEach(({ category, list }) => {
    list.forEach((s) => {
      const bId = s.branchId || DEFAULT_BRANCH_ID;
      const branchName = BRANCHES.find((b) => b.id === bId)?.shortName || bId;
      (s.history || []).forEach((evt) => {
        const evtBranchId = evt.branchId || bId;
        const evtBranchName =
          BRANCHES.find((b) => b.id === evtBranchId)?.shortName || branchName;
        recentMovements.push({
          eventId: evt.id,
          category,
          serialNo: s.serialNo,
          modelId: s.modelId,
          modelName: s.modelName,
          batchNo: s.batchNo,
          chassisNo: s.chassisNo,
          motorNo: s.motorNo,
          controllerNo: s.controllerNo,
          currentHolderOrLocation: s.currentHolderOrLocation,
          type: evt.type,
          date: evt.date,
          branchId: evtBranchId,
          branchName: evtBranchName,
          partner: evt.partner,
          vehicleOrLocation: evt.vehicleOrLocation,
          cause: evt.cause,
          notes: evt.notes,
          performedBy: evt.performedBy,
          timestamp: evt.timestamp,
        });

        if (category === 'battery') {
          const partnerKey = (evt.partner || evt.vehicleOrLocation || '').trim();
          if (partnerKey) {
            const cur = partnerMap.get(partnerKey.toLowerCase()) || {
              name: partnerKey,
              inCount: 0,
              outCount: 0,
              totalMovements: 0,
            };
            if (evt.type === 'out' || evt.type === 'repair_out') cur.outCount += 1;
            else cur.inCount += 1;
            cur.totalMovements += 1;
            partnerMap.set(partnerKey.toLowerCase(), cur);
          }
        }
      });
    });
  });

  recentMovements.sort((a, b) => {
    const tsDiff = parseTs(b.timestamp) - parseTs(a.timestamp);
    if (tsDiff !== 0) return tsDiff;
    return toIsoDateServer(b.date).localeCompare(toIsoDateServer(a.date));
  });

  const topPartners = Array.from(partnerMap.values())
    .sort((a, b) => b.totalMovements - a.totalMovements)
    .slice(0, 15);

  const transfersSummary = {
    total: branchTransfers.length,
    pending: branchTransfers.filter((t) => t.status === 'pending').length,
    partial: branchTransfers.filter((t) => t.status === 'partial').length,
    received: branchTransfers.filter((t) => t.status === 'received').length,
    pendingUnits: branchTransfers
      .filter((t) => t.status !== 'received')
      .reduce(
        (sum, t) =>
          sum +
          (t.items || [])
            .filter((it) => !it.received)
            .reduce((s2, it) => s2 + (it.quantity || 0), 0),
        0
      ),
  };

  const totalChargerModelsLatest = branchAnalytics.reduce(
    (sum, b) => sum + (b.chargerClosingTotal || 0),
    0
  );
  const totalVehicleModelsLatest = branchAnalytics.reduce(
    (sum, b) => sum + (b.vehicleClosingTotal || 0),
    0
  );

  const recentTransactions: Array<{
    id: string;
    category: StockCategoryId;
    branchId: string;
    branchName: string;
    date: string;
    action: string;
    modelId: string;
    modelName: string;
    colour?: string;
    quantity: number;
    partner?: string;
    cause?: string;
    serialNos?: string[];
    performedBy?: string;
    timestamp: string;
  }> = [];

  const categoryLedgerMaps: Array<{
    category: StockCategoryId;
    map: Record<string, DayRecord>;
  }> = [
    { category: 'battery', map: records || {} },
    { category: 'charger', map: chargerLedgers || {} },
    { category: 'vehicle', map: vehicleLedgers || {} },
    { category: 'chassis', map: chassisLedgers || {} },
    { category: 'motor', map: motorLedgers || {} },
    { category: 'controller', map: controllerLedgers || {} },
  ];

  categoryLedgerMaps.forEach(({ category, map }) => {
    Object.entries(map).forEach(([key, rec]) => {
      if (!rec || !Array.isArray(rec.transactions) || rec.transactions.length === 0) return;
      const parsed = parseBatteryRecordKey(key);
      const bId = rec.branchId || parsed.branchId || DEFAULT_BRANCH_ID;
      const bName = BRANCHES.find((b) => b.id === bId)?.shortName || bId;
      rec.transactions.forEach((tx) => {
        if (!tx || !tx.id) return;
        recentTransactions.push({
          id: tx.id,
          category: (tx.category as StockCategoryId) || category,
          branchId: tx.branchId || bId,
          branchName:
            BRANCHES.find((b) => b.id === (tx.branchId || bId))?.shortName || bName,
          date: tx.date || rec.date,
          action: tx.action,
          modelId: tx.modelId,
          modelName: tx.modelName,
          colour: tx.colour,
          quantity: Number(tx.quantity || 0),
          partner: tx.partner,
          cause: tx.cause,
          serialNos: Array.isArray(tx.serialNos) ? tx.serialNos : undefined,
          performedBy: tx.performedBy,
          timestamp: tx.timestamp || rec.lastModified || '',
        });
      });
    });
  });

  recentTransactions.sort((a, b) => {
    const tsDiff = parseTs(b.timestamp) - parseTs(a.timestamp);
    if (tsDiff !== 0) return tsDiff;
    return toIsoDateServer(b.date).localeCompare(toIsoDateServer(a.date));
  });

  return {
    generatedAt: new Date().toISOString(),
    todayIST: getIndianTodayDateServer(),
    dbStatus,
    overview: {
      totalLedgers: Object.keys(records).length,
      activeBranchesWithData,
      totalStandardClosing,
      totalLeadAcidClosing,
      totalRepairClosing,
      totalServiceClosing,
      totalGrandBatteryClosing:
        totalStandardClosing + totalLeadAcidClosing + totalRepairClosing + totalServiceClosing,
      cumulativeInward,
      cumulativeOutward,
      totalTrackedSerials: serialList.length,
      serialStatusCounts,
      totalUnserializedGap,
      totalChargerModelsLatest,
      totalVehicleModelsLatest,
      transfersSummary,
      teamCount: teamMembers.length,
      auditLogCount: auditLogs.length,
    },
    branchAnalytics,
    modelAnalytics,
    dailyTrend,
    topPartners,
    recentMovements,
    recentTransactions,
    recentTransfers: branchTransfers,
    auditLogs,
    rawBackendSummary: {
      recordsCount: Object.keys(records).length,
      serialsCount: serialList.length,
      chargersCount: Object.keys(chargerLedgers).length || Object.keys(chargerRecords).length,
      vehiclesCount: Object.keys(vehicleLedgers).length || Object.keys(vehicleRecords).length,
      transfersCount: branchTransfers.length,
      columnsCount: allCols.length,
      teamMembersCount: teamMembers.length,
      localDbBytes,
      cloudinaryBackupsCount: cloudBackups.backups?.length || 0,
      columns: allCols,
      categoryColumns: {
        battery: allCols,
        charger: allChargerCols,
        vehicle: allVehicleCols,
        chassis: allChassisCols,
        motor: allMotorCols,
        controller: allControllerCols,
      },
      teamMembers,
    },
  };
}

// =========================================================================
// Persistent Monthly Backup Meta, Distributed Lock, Tombstones & Delta Sync
// =========================================================================

async function readBackupScheduleMeta(): Promise<BackupScheduleMeta> {
  try {
    const data = await readMetadataMap<any>('backup_meta');
    if (data && typeof data === 'object') {
      cachedBackupMeta = data as BackupScheduleMeta;
      return cachedBackupMeta;
    }
    const local = readLocalFile() as any;
    if (local?.backupMeta && typeof local.backupMeta === 'object') {
      cachedBackupMeta = local.backupMeta as BackupScheduleMeta;
    }
  } catch {
    // Keep cached copy if DB temporarily unreachable
  }
  return cachedBackupMeta;
}

async function writeBackupScheduleMeta(
  meta: BackupScheduleMeta,
  options?: { throwOnError?: boolean }
): Promise<void> {
  try {
    if (isPostgresConnected && pgPool) {
      await pgQueryWithRetry(
        `INSERT INTO battery_metadata (key, data, updated_at)
         VALUES ('backup_meta', $1, NOW())
         ON CONFLICT (key) DO UPDATE SET data = $1, updated_at = NOW()`,
        [JSON.stringify(meta)]
      );
      cachedBackupMeta = meta;
      return;
    }
    if (isSupabaseReady && supabaseClient) {
      recordDbQuery(false);
      const { error } = await supabaseClient.from('battery_metadata').upsert(
        {
          key: 'backup_meta',
          data: meta,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'key' }
      );
      if (error) throw error;
      cachedBackupMeta = meta;
      return;
    }
    mirrorToLocalFile((local: any) => {
      local.backupMeta = meta;
    });
    cachedBackupMeta = meta;
  } catch (err: any) {
    console.warn('[CloudSpace] Could not persist backup_meta:', err?.message || err);
    if (options?.throwOnError) {
      throw err;
    }
  }
}

async function renewMonthlyBackupLock(): Promise<void> {
  if (!isLocalBackupRunActive) return;
  const nowMs = Date.now();
  const expiresIso = new Date(nowMs + BACKUP_LOCK_LEASE_MS).toISOString();
  try {
    if (isPostgresConnected && pgPool) {
      await pgQueryWithRetry(
        `UPDATE battery_metadata
         SET data = jsonb_set(data, '{lock,expiresAt}', to_jsonb($1::text), true),
             updated_at = NOW()
         WHERE key = 'backup_meta'
           AND data->'lock'->>'ownerId' = $2`,
        [expiresIso, BACKUP_INSTANCE_ID]
      );
      return;
    }
    if (isSupabaseReady && supabaseClient) {
      const { error: rpcErr } = await supabaseClient.rpc('rpc_renew_backup_lock', {
        p_owner_id: BACKUP_INSTANCE_ID,
        p_lease_ms: BACKUP_LOCK_LEASE_MS,
      });
      if (!rpcErr) return;
      const rpcCode = String((rpcErr as any)?.code || '');
      if (rpcCode !== 'PGRST202' && rpcCode !== '42883') {
        throw rpcErr;
      }
    }
    const meta = await readBackupScheduleMeta();
    if (meta.lock?.ownerId === BACKUP_INSTANCE_ID) {
      await writeBackupScheduleMeta({
        ...meta,
        lock: { ...meta.lock, expiresAt: expiresIso },
      });
    }
  } catch {
    // Non-fatal; next tick retries renewal
  }
}

async function acquireMonthlyBackupLock(): Promise<boolean> {
  if (isLocalBackupRunActive) return false;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(nowMs + BACKUP_LOCK_LEASE_MS).toISOString();

  // Atomic lock acquisition on direct PostgreSQL
  if (isPostgresConnected && pgPool) {
    try {
      const nextLock = { ownerId: BACKUP_INSTANCE_ID, acquiredAt: nowIso, expiresAt: expiresIso };
      const res = await pgQueryWithRetry(
        `INSERT INTO battery_metadata (key, data, updated_at)
         VALUES ('backup_meta', $1::jsonb, NOW())
         ON CONFLICT (key) DO UPDATE
           SET data = jsonb_set(COALESCE(battery_metadata.data, '{}'::jsonb), '{lock}', $2::jsonb, true),
               updated_at = NOW()
         WHERE (battery_metadata.data->'lock'->>'expiresAt') IS NULL
            OR (battery_metadata.data->'lock'->>'expiresAt')::timestamptz < NOW()
            OR (battery_metadata.data->'lock'->>'ownerId') = $3
         RETURNING key`,
        [JSON.stringify({ ...cachedBackupMeta, lock: nextLock }), JSON.stringify(nextLock), BACKUP_INSTANCE_ID]
      );
      if ((res.rowCount || 0) > 0) {
        isLocalBackupRunActive = true;
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  // Atomic lock acquisition via secured RPC on Supabase REST
  if (isSupabaseReady && supabaseClient) {
    try {
      const { data: acquired, error: rpcErr } = await supabaseClient.rpc('rpc_acquire_backup_lock', {
        p_owner_id: BACKUP_INSTANCE_ID,
        p_lease_ms: BACKUP_LOCK_LEASE_MS,
      });
      if (!rpcErr) {
        if (acquired === true) {
          isLocalBackupRunActive = true;
          return true;
        }
        return false;
      }
      const rpcCode = String((rpcErr as any)?.code || '');
      if (rpcCode !== 'PGRST202' && rpcCode !== '42883') {
        return false;
      }
    } catch {
      return false;
    }
  }

  // Optimistic lease check fallback (legacy DB before RPC migration or local dev mode)
  const meta = await readBackupScheduleMeta();
  const lockExpiresMs = meta.lock?.expiresAt ? Date.parse(meta.lock.expiresAt) : 0;
  if (meta.lock?.ownerId && meta.lock.ownerId !== BACKUP_INSTANCE_ID && lockExpiresMs > nowMs) {
    return false;
  }
  const nextMeta: BackupScheduleMeta = {
    ...meta,
    lock: { ownerId: BACKUP_INSTANCE_ID, acquiredAt: nowIso, expiresAt: expiresIso },
  };
  await writeBackupScheduleMeta(nextMeta);
  const verify = await readBackupScheduleMeta();
  if (verify.lock?.ownerId === BACKUP_INSTANCE_ID) {
    isLocalBackupRunActive = true;
    return true;
  }
  return false;
}

async function releaseMonthlyBackupLock(): Promise<void> {
  isLocalBackupRunActive = false;
  try {
    const meta = await readBackupScheduleMeta();
    if (!meta.lock || meta.lock.ownerId === BACKUP_INSTANCE_ID) {
      await writeBackupScheduleMeta({ ...meta, lock: null });
    }
  } catch {
    // Lease expires automatically in BACKUP_LOCK_LEASE_MS
  }
}

export async function getBackupScheduleStatus() {
  const cfg = getCloudinaryConfig();
  const meta = await readBackupScheduleMeta();
  const lastMs = meta.lastFullBackupAt ? Date.parse(meta.lastFullBackupAt) : 0;
  const nextDueAt = lastMs > 0 ? new Date(lastMs + MONTHLY_BACKUP_INTERVAL_MS).toISOString() : null;
  const isDue = cfg.configured && (!lastMs || Date.now() - lastMs >= MONTHLY_BACKUP_INTERVAL_MS);
  const lockActive = Boolean(
    meta.lock?.expiresAt && Date.parse(meta.lock.expiresAt) > Date.now()
  );

  return {
    policy: 'monthly_30_days',
    intervalDays: 30,
    perEditBackupsEnabled: false,
    startupBackupsEnabled: false,
    cloudinaryConfigured: cfg.configured,
    lastFullBackupAt: meta.lastFullBackupAt || null,
    lastAutoBackupAt: meta.lastAutoBackupAt || null,
    lastManualBackupAt: meta.lastManualBackupAt || null,
    lastBackupSource: meta.lastBackupSource || null,
    lastBackupError: meta.lastBackupError || null,
    lastBackupRecordCount: meta.lastBackupRecordCount ?? null,
    lastBackupSerialCount: meta.lastBackupSerialCount ?? null,
    nextAutoBackupDueAt: nextDueAt,
    isDueNow: isDue,
    lockActive,
    supabaseDailyRecoveryNote:
      'Supabase PostgreSQL is the primary source of truth. Verify daily backups / PITR in Supabase Dashboard -> Database -> Backups.',
  };
}

export async function checkAndRunMonthlyBackupIfDue(): Promise<{
  ran: boolean;
  reason: string;
}> {
  const cfg = getCloudinaryConfig();
  if (!cfg.configured) {
    return { ran: false, reason: 'cloudinary_not_configured' };
  }
  const meta = await readBackupScheduleMeta();
  const lastMs = meta.lastFullBackupAt ? Date.parse(meta.lastFullBackupAt) : 0;
  if (lastMs > 0 && Date.now() - lastMs < MONTHLY_BACKUP_INTERVAL_MS) {
    return { ran: false, reason: 'not_due_yet' };
  }

  const locked = await acquireMonthlyBackupLock();
  if (!locked) {
    return { ran: false, reason: 'lock_held_by_other_instance_or_run' };
  }

  try {
    console.log('[CloudSpace] 30-day automatic backup is due — starting full backup...');
    const res = await triggerCloudSpaceBackupNow(undefined, undefined, 'monthly_auto_30d', {
      archiveVersioned: true,
      backupKind: 'auto',
      lockAlreadyHeld: true,
    });
    if (res.success && res.uploadedToCloudinary) {
      await logAudit('AUTO_MONTHLY_CLOUD_BACKUP', {
        recordCount: res.recordCount,
        serialCount: res.serialCount,
        timestamp: res.timestamp,
      });
      return { ran: true, reason: 'uploaded' };
    }
    return { ran: false, reason: res.error || 'upload_incomplete' };
  } finally {
    await releaseMonthlyBackupLock();
  }
}

// =========================================================================
// Sync Tombstones (in-memory + DB persistence fallback before/after migration)
// =========================================================================
export interface SyncTombstoneEntry {
  id?: number;
  entityType:
    | 'record'
    | 'serial'
    | 'charger_record'
    | 'charger_serial'
    | 'vehicle_record'
    | 'vehicle_serial'
    | 'chassis_record'
    | 'chassis_serial'
    | 'motor_record'
    | 'motor_serial'
    | 'controller_record'
    | 'controller_serial'
    | 'charger_box'
    | 'transfer';
  entityKey: string;
  branchId?: string;
  category?: StockCategoryId;
  deletedAt: string;
}

const MAX_TOMBSTONES = 500;
let memoryTombstones: SyncTombstoneEntry[] = [];
let nextLocalTombstoneId = 1;
let hasLoadedTombstonesFromDb = false;
let tombstonesTableAvailable: boolean | null = null;
let hasWarnedMissingKeysetRpc = false;

function isMissingRelationOrRpcError(err: any): boolean {
  const code = String(err?.code || '');
  const msg = String(err?.message || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    code === 'PGRST202' ||
    code === '42883' ||
    msg.includes('does not exist') ||
    msg.includes('could not find the function') ||
    msg.includes('schema cache')
  );
}

function isMissingTableError(err: any): boolean {
  const code = String(err?.code || '');
  const msg = String(err?.message || '').toLowerCase();
  return code === '42P01' || code === 'PGRST205' || (msg.includes('relation') && msg.includes('does not exist'));
}

function formatPgRowCursorTs(row: any, field: 'updated_at' | 'deleted_at'): string {
  if (typeof row?.cursor_ts === 'string' && row.cursor_ts.trim()) {
    return row.cursor_ts.trim();
  }
  const raw = row?.[field];
  if (raw instanceof Date) return raw.toISOString();
  const str = String(raw || '').trim();
  if (!str) return new Date(0).toISOString();
  // Preserve fractional precision if already ISO-like; normalize trailing +00:00 -> Z
  return str.replace(/\+00:00$/, 'Z');
}

function buildPostgrestKeysetOrFilter(tsCol: string, keyCol: string, cursorTs: string, cursorKey: string): string {
  if (!Number.isFinite(Date.parse(cursorTs))) {
    throw new Error(`Invalid keyset cursor timestamp: ${cursorTs}`);
  }
  const normalizedTs = cursorTs.replace(/\+00:00$/, 'Z');
  const escapedKey = String(cursorKey).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `${tsCol}.gt."${normalizedTs}",and(${tsCol}.eq."${normalizedTs}",${keyCol}.gt."${escapedKey}")`;
}

function buildPostgrestNumericKeysetOrFilter(tsCol: string, idCol: string, cursorTs: string, cursorId: number): string {
  if (!Number.isFinite(Date.parse(cursorTs))) {
    throw new Error(`Invalid keyset cursor timestamp: ${cursorTs}`);
  }
  const normalizedTs = cursorTs.replace(/\+00:00$/, 'Z');
  const safeId = Math.max(0, Math.floor(Number(cursorId) || 0));
  return `${tsCol}.gt."${normalizedTs}",and(${tsCol}.eq."${normalizedTs}",${idCol}.gt.${safeId})`;
}

async function ensureTombstonesLoaded(): Promise<void> {
  if (hasLoadedTombstonesFromDb) return;
  hasLoadedTombstonesFromDb = true;
  try {
    if (isPostgresConnected && pgPool) {
      try {
        const res = await withPgSavepoint(() =>
          pgQueryWithRetry(
            `SELECT id, entity_type, entity_key, branch_id, category, deleted_at,
                    to_char(deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
             FROM sync_tombstones
             ORDER BY deleted_at DESC, id DESC
             LIMIT $1`,
            [MAX_TOMBSTONES]
          )
        );
        tombstonesTableAvailable = true;
        memoryTombstones = res.rows.map((r: any) => ({
          id: r.id !== undefined ? Number(r.id) : undefined,
          entityType: r.entity_type,
          entityKey: r.entity_key,
          branchId: r.branch_id || undefined,
          category: r.category || undefined,
          deletedAt: formatPgRowCursorTs(r, 'deleted_at'),
        }));
        setTombstonesTracked(memoryTombstones.length);
        return;
      } catch (err: any) {
        if (isMissingTableError(err)) {
          tombstonesTableAvailable = false;
        } else {
          // Allow retry on transient failures rather than pinning false forever
          hasLoadedTombstonesFromDb = false;
        }
      }
    }
    if (isSupabaseReady && supabaseClient) {
      try {
        const { data, error } = await supabaseClient
          .from('sync_tombstones')
          .select('id, entity_type, entity_key, branch_id, category, deleted_at')
          .order('deleted_at', { ascending: false })
          .order('id', { ascending: false })
          .limit(MAX_TOMBSTONES);
        if (!error && Array.isArray(data)) {
          tombstonesTableAvailable = true;
          memoryTombstones = data.map((r: any) => ({
            id: r.id !== undefined ? Number(r.id) : undefined,
            entityType: r.entity_type,
            entityKey: r.entity_key,
            branchId: r.branch_id || undefined,
            category: r.category || undefined,
            deletedAt: formatPgRowCursorTs(r, 'deleted_at'),
          }));
          setTombstonesTracked(memoryTombstones.length);
          return;
        }
        if (error && isMissingTableError(error)) {
          tombstonesTableAvailable = false;
        }
      } catch {
        hasLoadedTombstonesFromDb = false;
      }
    }
    const local = readLocalFile() as any;
    if (local && Array.isArray(local.syncTombstones)) {
      memoryTombstones = local.syncTombstones.slice(0, MAX_TOMBSTONES);
      const maxId = memoryTombstones.reduce((acc, t) => Math.max(acc, Number(t.id || 0)), 0);
      nextLocalTombstoneId = Math.max(nextLocalTombstoneId, maxId + 1);
      setTombstonesTracked(memoryTombstones.length);
      return;
    }
    const meta = await readMetadataMap<any>('sync_tombstones');
    if (meta && Array.isArray((meta as any).items)) {
      memoryTombstones = (meta as any).items.slice(0, MAX_TOMBSTONES);
      setTombstonesTracked(memoryTombstones.length);
    }
  } catch {
    // Non-fatal: continue with loaded state
  }
}

function getSerialTombstoneEntityType(
  category: StockCategoryId
): SyncTombstoneEntry['entityType'] {
  if (category === 'charger') return 'charger_serial';
  if (category === 'vehicle') return 'vehicle_serial';
  if (category === 'chassis') return 'chassis_serial';
  if (category === 'motor') return 'motor_serial';
  if (category === 'controller') return 'controller_serial';
  return 'serial';
}

export async function recordSyncTombstone(
  entityType: SyncTombstoneEntry['entityType'],
  entityKey: string,
  branchId?: string,
  category?: StockCategoryId,
  options?: {
    strictErrors?: boolean;
    deferInMemory?: boolean;
    strictTableOnly?: boolean;
    tombstoneIndex?: number;
  }
): Promise<SyncTombstoneEntry | null> {
  if (!entityKey) return null;
  await ensureTombstonesLoaded();
  const entry: SyncTombstoneEntry = {
    id: nextLocalTombstoneId++,
    entityType,
    entityKey,
    branchId: branchId || undefined,
    category,
    deletedAt: new Date().toISOString(),
  };

  const pushTombstoneToMemory = (e: SyncTombstoneEntry) => {
    const activeCtx = pgTxStorage.getStore();
    if (options?.deferInMemory || activeCtx) {
      if (activeCtx) {
        activeCtx.pendingTombstones.push(e);
        return;
      }
      if (options?.deferInMemory) {
        return;
      }
    }
    memoryTombstones.unshift(e);
    if (memoryTombstones.length > MAX_TOMBSTONES) {
      memoryTombstones = memoryTombstones.slice(0, MAX_TOMBSTONES);
    }
    setTombstonesTracked(memoryTombstones.length);
  };

  if (process.env.NODE_ENV !== 'production' && reconciliationTestAdapters.failTombstonePersist) {
    const injected = reconciliationTestAdapters.failTombstonePersist;
    const err =
      typeof injected === 'function'
        ? injected(entry, options?.tombstoneIndex ?? 0)
        : new Error('Simulated tombstone persistence failure');
    if (err) {
      if (options?.strictErrors || isStrictRemoteRequired()) {
        throw err;
      }
      return null;
    }
  }

  const mustThrow = Boolean(options?.strictErrors || isStrictRemoteRequired());

  if (isPostgresConnected && pgPool && tombstonesTableAvailable !== false) {
    try {
      const ins = await withPgSavepoint(() =>
        pgQueryWithRetry(
          `INSERT INTO sync_tombstones (entity_type, entity_key, branch_id, category, deleted_at)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id, to_char(deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts`,
          [entityType, entityKey, entry.branchId || null, category || null, entry.deletedAt]
        )
      );
      tombstonesTableAvailable = true;
      if (ins.rows?.[0]) {
        entry.id = Number(ins.rows[0].id);
        entry.deletedAt = formatPgRowCursorTs(ins.rows[0], 'deleted_at');
      }
      pushTombstoneToMemory(entry);
      return entry;
    } catch (err: any) {
      if (isMissingTableError(err)) {
        if (options?.strictTableOnly) {
          throw new ReconciliationAuditError(
            'sync_tombstones table is missing. Apply migration 20261223020000_keyset_sync_rpc_and_audit.sql before applying reconciliation.'
          );
        }
        tombstonesTableAvailable = false;
      } else if (mustThrow) {
        throw err;
      }
    }
  }

  if (isSupabaseReady && supabaseClient && tombstonesTableAvailable !== false) {
    recordDbQuery(false);
    const { data, error } = await supabaseClient
      .from('sync_tombstones')
      .insert({
        entity_type: entityType,
        entity_key: entityKey,
        branch_id: entry.branchId || null,
        category: category || null,
        deleted_at: entry.deletedAt,
      })
      .select('id, deleted_at')
      .single();
    if (!error) {
      tombstonesTableAvailable = true;
      if (data) {
        entry.id = Number(data.id);
        entry.deletedAt = formatPgRowCursorTs(data, 'deleted_at');
      }
      pushTombstoneToMemory(entry);
      return entry;
    }
    if (isMissingTableError(error)) {
      if (options?.strictTableOnly) {
        throw new ReconciliationAuditError(
          'sync_tombstones table is missing. Apply migration 20261223020000_keyset_sync_rpc_and_audit.sql before applying reconciliation.'
        );
      }
      tombstonesTableAvailable = false;
    } else if (mustThrow) {
      throw error;
    }
  }

  // If strict table-only mode is requested and remote table wasn't available, fail loudly
  if (options?.strictTableOnly && isRemoteDbConfigured()) {
    throw new ReconciliationAuditError(
      'sync_tombstones table is unavailable. Cannot guarantee deletion tombstone durability.'
    );
  }

  try {
    // Metadata fallback ONLY when sync_tombstones table has not been migrated yet
    if (isPostgresConnected && pgPool && tombstonesTableAvailable === false) {
      const nextPreview = [entry, ...memoryTombstones].slice(0, 200);
      await pgQueryWithRetry(
        `INSERT INTO battery_metadata (key, data, updated_at)
         VALUES ('sync_tombstones', $1, NOW())
         ON CONFLICT (key) DO UPDATE SET data = $1, updated_at = NOW()`,
        [JSON.stringify({ items: nextPreview })]
      );
      pushTombstoneToMemory(entry);
      return entry;
    }
    if (isSupabaseReady && supabaseClient && tombstonesTableAvailable === false) {
      recordDbQuery(false);
      const nextPreview = [entry, ...memoryTombstones].slice(0, 200);
      const { error: metaErr } = await supabaseClient.from('battery_metadata').upsert(
        {
          key: 'sync_tombstones',
          data: { items: nextPreview },
          updated_at: entry.deletedAt,
        },
        { onConflict: 'key' }
      );
      if (metaErr && mustThrow) {
        throw metaErr;
      }
      pushTombstoneToMemory(entry);
      return entry;
    }
    if (!isPostgresConnected && !isSupabaseReady) {
      if (options?.strictErrors) {
        const local = readLocalFileStrictForReconciliation();
        const existing = Array.isArray((local as any).syncTombstones) ? (local as any).syncTombstones : [];
        (local as any).syncTombstones = [entry, ...existing].slice(0, MAX_TOMBSTONES);
        writeJsonFileAtomically(getActiveDataFile(), JSON.stringify(local, null, 2));
      } else {
        mirrorToLocalFile((local: any) => {
          const existing = Array.isArray(local.syncTombstones) ? local.syncTombstones : [];
          local.syncTombstones = [entry, ...existing].slice(0, MAX_TOMBSTONES);
        });
      }
      pushTombstoneToMemory(entry);
      return entry;
    }
    pushTombstoneToMemory(entry);
    return entry;
  } catch (err) {
    if (mustThrow) throw err;
    pushTombstoneToMemory(entry);
    return entry;
  }
}

export async function getSyncTombstonesSince(
  sinceIso: string,
  allowedBranchIds: string[],
  allowedCategories: StockCategoryId[]
): Promise<SyncTombstoneEntry[]> {
  await ensureTombstonesLoaded();
  const sinceMs = Date.parse(sinceIso);
  if (!Number.isFinite(sinceMs)) return [];
  const allowAllBranches = allowedBranchIds.length === 0;
  const branchSet = new Set(allowedBranchIds);
  const catSet = new Set(allowedCategories);

  // Query authoritative PostgreSQL table directly (no 500-item truncation!)
  if (isPostgresConnected && pgPool && tombstonesTableAvailable !== false) {
    try {
      const res = await pgQueryWithRetry(
        `SELECT id, entity_type, entity_key, branch_id, category, deleted_at,
                to_char(deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
         FROM sync_tombstones
         WHERE deleted_at > $1::timestamptz
         ORDER BY deleted_at ASC, id ASC`,
        [sinceIso]
      );
      tombstonesTableAvailable = true;
      return (res.rows || [])
        .map((r: any) => ({
          id: r.id !== undefined ? Number(r.id) : undefined,
          entityType: r.entity_type,
          entityKey: r.entity_key,
          branchId: r.branch_id || undefined,
          category: r.category || undefined,
          deletedAt: formatPgRowCursorTs(r, 'deleted_at'),
        }))
        .filter((t) => {
          if (t.category && !catSet.has(t.category)) return false;
          if (!allowAllBranches && t.branchId && !branchSet.has(t.branchId)) return false;
          return true;
        });
    } catch (err: any) {
      if (isMissingTableError(err)) {
        tombstonesTableAvailable = false;
      } else {
        throw err;
      }
    }
  }

  return memoryTombstones.filter((t) => {
    const tMs = Date.parse(t.deletedAt);
    if (!Number.isFinite(tMs) || tMs <= sinceMs) return false;
    if (t.category && !catSet.has(t.category)) return false;
    if (!allowAllBranches && t.branchId && !branchSet.has(t.branchId)) return false;
    return true;
  });
}

// =========================================================================
// Database-Level Pagination Helpers (avoids loading entire tables on page requests)
// =========================================================================

export async function getRecordsPage(params: {
  allowedBranchIds: string[];
  isMaster: boolean;
  branchId?: string;
  since?: string;
  search?: string;
  page: number;
  limit: number;
}): Promise<{
  data: Record<string, DayRecord>;
  totalCount: number;
  totalAuthorizedCount: number;
  pagination: { page: number; limit: number; totalCount: number; totalPages: number; hasMore: boolean };
}> {
  await assertRemoteDbReadyIfConfigured();
  const limit = Math.max(1, Math.min(200, Math.floor(params.limit || 25)));
  const page = Math.max(1, Math.floor(params.page || 1));
  const offset = (page - 1) * limit;
  const search = (params.search || '').trim();
  const sinceIso =
    params.since && Number.isFinite(Date.parse(params.since))
      ? new Date(Date.parse(params.since)).toISOString()
      : null;

  if (isPostgresConnected && pgPool) {
    const conds: string[] = [];
    const args: any[] = [];
    if (!params.isMaster) {
      args.push(params.allowedBranchIds);
      conds.push(`COALESCE(data->>'branchId', '${DEFAULT_BRANCH_ID}') = ANY($${args.length}::text[])`);
    }
    if (params.branchId) {
      args.push(params.branchId);
      conds.push(`COALESCE(data->>'branchId', '${DEFAULT_BRANCH_ID}') = $${args.length}`);
    }
    if (sinceIso) {
      args.push(sinceIso);
      conds.push(`updated_at > $${args.length}`);
    }
    if (search) {
      args.push(`%${search}%`);
      conds.push(
        `(date ILIKE $${args.length} OR COALESCE(data->>'notes','') ILIKE $${args.length} OR COALESCE(data->>'date','') ILIKE $${args.length})`
      );
    }
    const whereClause = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const authWhere = params.isMaster
      ? ''
      : `WHERE COALESCE(data->>'branchId', '${DEFAULT_BRANCH_ID}') = ANY($1::text[])`;

    const [countRes, authCountRes, rowsRes] = await Promise.all([
      pgQueryWithRetry(`SELECT COUNT(*)::int AS cnt FROM stock_records ${whereClause}`, args),
      pgQueryWithRetry(
        `SELECT COUNT(*)::int AS cnt FROM stock_records ${authWhere}`,
        params.isMaster ? [] : [params.allowedBranchIds]
      ),
      pgQueryWithRetry(
        `SELECT date, data FROM stock_records ${whereClause} ORDER BY updated_at DESC, date DESC LIMIT $${args.length + 1} OFFSET $${args.length + 2}`,
        [...args, limit, offset]
      ),
    ]);
    const totalCount = Number(countRes.rows[0]?.cnt || 0);
    const totalAuthorizedCount = Number(authCountRes.rows[0]?.cnt || 0);
    const data: Record<string, DayRecord> = {};
    rowsRes.rows.forEach((row: any) => {
      data[row.date] = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
    });
    const totalPages = Math.max(1, Math.ceil(totalCount / limit));
    return {
      data,
      totalCount,
      totalAuthorizedCount,
      pagination: { page, limit, totalCount, totalPages, hasMore: page < totalPages },
    };
  }

  // Fallback for Supabase REST or local dev file: scope, filter, and slice cleanly
  const all = await getAllRecords();
  const branchSet = new Set(params.allowedBranchIds);
  const authorized: Array<[string, DayRecord]> = Object.entries(all).filter(([k, r]) => {
    const bId = r?.branchId || parseBatteryRecordKey(k).branchId || DEFAULT_BRANCH_ID;
    return params.isMaster || branchSet.has(bId);
  });
  const searchLower = search.toLowerCase();
  const sinceMs = sinceIso ? Date.parse(sinceIso) : 0;
  const filtered = authorized
    .filter(([k, r]) => {
      const bId = r?.branchId || parseBatteryRecordKey(k).branchId || DEFAULT_BRANCH_ID;
      if (params.branchId && bId !== params.branchId) return false;
      if (sinceMs && Number.isFinite(Date.parse(r?.lastModified || '')) && Date.parse(r.lastModified!) <= sinceMs) {
        return false;
      }
      if (searchLower) {
        const hay = `${k} ${r?.date || ''} ${r?.notes || ''}`.toLowerCase();
        if (!hay.includes(searchLower)) return false;
      }
      return true;
    })
    .sort((a, b) => String(b[1]?.date || b[0]).localeCompare(String(a[1]?.date || a[0])));

  const totalCount = filtered.length;
  const data: Record<string, DayRecord> = {};
  filtered.slice(offset, offset + limit).forEach(([k, r]) => {
    data[k] = r;
  });
  const totalPages = Math.max(1, Math.ceil(totalCount / limit));
  return {
    data,
    totalCount,
    totalAuthorizedCount: authorized.length,
    pagination: { page, limit, totalCount, totalPages, hasMore: page < totalPages },
  };
}

export async function getSerialsPage(params: {
  allowedBranchIds: string[];
  isMaster: boolean;
  branchId?: string;
  status?: string;
  since?: string;
  search?: string;
  page: number;
  limit: number;
}): Promise<{
  data: Record<string, BatterySerialItem>;
  totalCount: number;
  aggregates: { totalAuthorizedSerials: number; byStatus: Record<string, number> };
  pagination: { page: number; limit: number; totalCount: number; totalPages: number; hasMore: boolean };
}> {
  await assertRemoteDbReadyIfConfigured();
  const limit = Math.max(1, Math.min(200, Math.floor(params.limit || 25)));
  const page = Math.max(1, Math.floor(params.page || 1));
  const offset = (page - 1) * limit;
  const search = (params.search || '').trim();
  const statusFilter = (params.status || '').trim().toLowerCase();
  const sinceIso =
    params.since && Number.isFinite(Date.parse(params.since))
      ? new Date(Date.parse(params.since)).toISOString()
      : null;

  if (isPostgresConnected && pgPool) {
    const conds: string[] = [];
    const args: any[] = [];
    if (!params.isMaster) {
      args.push(params.allowedBranchIds);
      conds.push(`COALESCE(data->>'branchId', '${DEFAULT_BRANCH_ID}') = ANY($${args.length}::text[])`);
    }
    if (params.branchId) {
      args.push(params.branchId);
      conds.push(`COALESCE(data->>'branchId', '${DEFAULT_BRANCH_ID}') = $${args.length}`);
    }
    if (statusFilter) {
      args.push(statusFilter);
      conds.push(`LOWER(COALESCE(data->>'status', 'unknown')) = $${args.length}`);
    }
    if (sinceIso) {
      args.push(sinceIso);
      conds.push(`updated_at > $${args.length}`);
    }
    if (search) {
      args.push(`%${search}%`);
      conds.push(
        `(serial_no ILIKE $${args.length} OR COALESCE(data->>'modelName','') ILIKE $${args.length} OR COALESCE(data->>'batchNo','') ILIKE $${args.length} OR COALESCE(data->>'partyName','') ILIKE $${args.length})`
      );
    }
    const whereClause = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const authWhere = params.isMaster
      ? ''
      : `WHERE COALESCE(data->>'branchId', '${DEFAULT_BRANCH_ID}') = ANY($1::text[])`;

    const [countRes, aggRes, rowsRes] = await Promise.all([
      pgQueryWithRetry(`SELECT COUNT(*)::int AS cnt FROM battery_serials ${whereClause}`, args),
      pgQueryWithRetry(
        `SELECT LOWER(COALESCE(data->>'status', 'unknown')) AS st, COUNT(*)::int AS cnt
         FROM battery_serials ${authWhere}
         GROUP BY st`,
        params.isMaster ? [] : [params.allowedBranchIds]
      ),
      pgQueryWithRetry(
        `SELECT serial_no, data FROM battery_serials ${whereClause} ORDER BY updated_at DESC, serial_no ASC LIMIT $${args.length + 1} OFFSET $${args.length + 2}`,
        [...args, limit, offset]
      ),
    ]);
    const byStatus: Record<string, number> = {};
    let totalAuthorizedSerials = 0;
    aggRes.rows.forEach((r: any) => {
      const c = Number(r.cnt || 0);
      byStatus[String(r.st || 'unknown')] = c;
      totalAuthorizedSerials += c;
    });
    const totalCount = Number(countRes.rows[0]?.cnt || 0);
    const data: Record<string, BatterySerialItem> = {};
    rowsRes.rows.forEach((r: any) => {
      data[r.serial_no] = typeof r.data === 'string' ? JSON.parse(r.data) : r.data;
    });
    const totalPages = Math.max(1, Math.ceil(totalCount / limit));
    return {
      data,
      totalCount,
      aggregates: { totalAuthorizedSerials, byStatus },
      pagination: { page, limit, totalCount, totalPages, hasMore: page < totalPages },
    };
  }

  const all = await getAllSerials();
  const branchSet = new Set(params.allowedBranchIds);
  const byStatus: Record<string, number> = {};
  const authorized: Array<[string, BatterySerialItem]> = [];
  Object.entries(all).forEach(([k, item]) => {
    const bId = item?.branchId || DEFAULT_BRANCH_ID;
    if (params.isMaster || branchSet.has(bId)) {
      authorized.push([k, item]);
      const st = String(item?.status || 'unknown').toLowerCase();
      byStatus[st] = (byStatus[st] || 0) + 1;
    }
  });
  const searchLower = search.toLowerCase();
  const sinceMs = sinceIso ? Date.parse(sinceIso) : 0;
  const filtered = authorized.filter(([k, s]) => {
    const bId = s?.branchId || DEFAULT_BRANCH_ID;
    if (params.branchId && bId !== params.branchId) return false;
    if (statusFilter && String(s?.status || 'unknown').toLowerCase() !== statusFilter) return false;
    const updatedAt = (s as { updatedAt?: string })?.updatedAt || '';
    if (sinceMs && Number.isFinite(Date.parse(updatedAt)) && Date.parse(updatedAt) <= sinceMs) {
      return false;
    }
    if (searchLower) {
      const hay = `${k} ${s?.serialNo || ''} ${s?.modelName || ''} ${s?.batchNo || ''}`.toLowerCase();
      if (!hay.includes(searchLower)) return false;
    }
    return true;
  });
  const totalCount = filtered.length;
  const data: Record<string, BatterySerialItem> = {};
  filtered.slice(offset, offset + limit).forEach(([k, s]) => {
    data[k] = s;
  });
  const totalPages = Math.max(1, Math.ceil(totalCount / limit));
  return {
    data,
    totalCount,
    aggregates: { totalAuthorizedSerials: authorized.length, byStatus },
    pagination: { page, limit, totalCount, totalPages, hasMore: page < totalPages },
  };
}

// =========================================================================
// Non-Destructive Dry-Run Reconciliation Report (Admin review required before any deletion)
// =========================================================================

export async function generateReconciliationDryRunReport(options?: {
  categories?: StockCategoryId[];
  branchId?: string;
}): Promise<{
  dryRun: true;
  generatedAt: string;
  summary: {
    discrepanciesFound: number;
    excessSerialSlots: number;
    nonSerializedStockSlots: number;
  };
  discrepancies: Array<{
    type: 'excess_active_serials' | 'stock_without_serials';
    category: StockCategoryId;
    branchId: string;
    modelId: string;
    closingQty: number;
    activeSerialCount: number;
    difference: number;
    sampleSerials?: string[];
  }>;
}> {
  await assertRemoteDbReadyIfConfigured();
  const targetCategories: StockCategoryId[] =
    options?.categories && options.categories.length > 0
      ? options.categories
      : ['battery', 'charger', 'vehicle', 'chassis', 'motor', 'controller'];
  const branchFilter = options?.branchId?.trim();
  const discrepancies: Array<{
    type: 'excess_active_serials' | 'stock_without_serials';
    category: StockCategoryId;
    branchId: string;
    modelId: string;
    closingQty: number;
    activeSerialCount: number;
    difference: number;
    sampleSerials?: string[];
  }> = [];

  for (const category of targetCategories) {
    const failedSources: ReconciliationSourceError[] = [];
    const [ledgersRes, serialsRes] = await Promise.all([
      runMandatoryReconRead(`${category}_ledgers`, failedSources, () =>
        getCategoryLedgersAndColumnsStrictForReconciliation(category, 'dry_run')
      ),
      runMandatoryReconRead(`${category}_serials`, failedSources, () =>
        readCategorySerialsStrictForReconciliation(category)
      ),
    ]);
    if (failedSources.length > 0 || !ledgersRes.ok || !serialsRes.ok) {
      throw new ReconciliationReadError(failedSources);
    }
    const { ledgersMap, columns } = ledgersRes.value;
    const serialsMap = serialsRes.value;

    const closingByBranch = computeLatestClosingStockByBranchServer(
      ledgersMap,
      columns,
      category === 'battery'
    );
    const activeBySlot = new Map<string, string[]>();
    Object.entries(serialsMap || {}).forEach(([key, item]) => {
      if (!item || item.status === 'dispatched') return;
      const bId = (
        isFactoryComponentCategory(category) ? FACTORY_BRANCH_ID : item.branchId || DEFAULT_BRANCH_ID
      ).trim();
      if (branchFilter && bId !== branchFilter) return;
      const colId = resolveSerialModelColumnForCapacity(item, columns, category);
      const slot = `${bId}::${colId}`;
      const list = activeBySlot.get(slot) || [];
      list.push(item.serialNo || key);
      activeBySlot.set(slot, list);
    });

    const allSlots = new Set<string>();
    closingByBranch.forEach((cols, bId) => {
      if (branchFilter && bId !== branchFilter) return;
      Object.keys(cols).forEach((colId) => allSlots.add(`${bId}::${colId}`));
    });
    activeBySlot.forEach((_, slot) => allSlots.add(slot));

    allSlots.forEach((slot) => {
      const [branchId, modelId] = slot.split('::');
      const closingQty = Math.max(0, Number(closingByBranch.get(branchId)?.[modelId] ?? 0));
      const serialList = activeBySlot.get(slot) || [];
      const activeSerialCount = serialList.length;
      if (activeSerialCount > closingQty) {
        discrepancies.push({
          type: 'excess_active_serials',
          category,
          branchId,
          modelId,
          closingQty,
          activeSerialCount,
          difference: activeSerialCount - closingQty,
          sampleSerials: serialList.slice(0, 10),
        });
      } else if (closingQty > activeSerialCount) {
        discrepancies.push({
          type: 'stock_without_serials',
          category,
          branchId,
          modelId,
          closingQty,
          activeSerialCount,
          difference: closingQty - activeSerialCount,
        });
      }
    });
  }

  return {
    dryRun: true,
    generatedAt: new Date().toISOString(),
    summary: {
      discrepanciesFound: discrepancies.length,
      excessSerialSlots: discrepancies.filter((d) => d.type === 'excess_active_serials').length,
      nonSerializedStockSlots: discrepancies.filter((d) => d.type === 'stock_without_serials').length,
    },
    discrepancies,
  };
}

// =========================================================================
// V1.4 P0-4: Comprehensive Read-Only Serial-Stock Reconciliation Engine
// Compares all ACTUAL data sources without inventing duplicate sources of truth:
//   - Physical inventory ledgers (6 categories + vehicle colourLedger)
//   - Serial master records (6 categories)
//   - Ledger transactions (in/out/repair/service/transfer/adjustment)
//   - Inter-branch transfers (pending/partial/received/discarded)
//   - Charger boxes & charger box transactions
//   - Manufacturing logs (vehicle + chassis/motor/controller)
// =========================================================================

const VALID_BRANCH_ID_SET = new Set(BRANCHES.map((b) => b.id));
const VALID_RECONCILIATION_CATEGORIES: StockCategoryId[] = [
  'battery',
  'charger',
  'vehicle',
  'chassis',
  'motor',
  'controller',
];

function getLatestBranchLedgerDate(
  ledgersMap: Record<string, DayRecord>,
  branchId: string
): string | null {
  let latestIso = '';
  let latestDate: string | null = null;
  Object.entries(ledgersMap || {}).forEach(([key, rec]) => {
    if (!rec || !rec.date) return;
    const recBranch = (rec.branchId || parseBatteryRecordKey(key).branchId || DEFAULT_BRANCH_ID).trim();
    if (recBranch !== branchId) return;
    const iso = toIsoDateServer(rec.date);
    if (iso && iso >= latestIso) {
      latestIso = iso;
      latestDate = rec.date;
    }
  });
  return latestDate;
}

function normalizeFilterIsoDate(raw?: string): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const converted = toIsoDateServer(trimmed);
  return /^\d{4}-\d{2}-\d{2}$/.test(converted) ? converted : null;
}

function resolveModelLabel(
  modelId: string,
  columns: BatteryColumn[],
  category: StockCategoryId
): string {
  const cleanId = String(modelId || '').trim();
  if (cleanId === 'repair') return getSpecialModelLabel('repair', category);
  if (cleanId === 'service') return getSpecialModelLabel('service', category, 'short');
  if (category === 'battery' && cleanId === LEAD_ACID_BATTERY_COL_ID) {
    return getSpecialModelLabel(LEAD_ACID_BATTERY_COL_ID, 'battery', 'short');
  }
  const found = columns.find((c) => c.id === cleanId);
  return found?.name || cleanId || 'Unknown Model';
}

function sortSerialHistoryChronologically(history: BatteryMovementEvent[]): BatteryMovementEvent[] {
  return [...history].sort((a, b) => {
    const diff = parseTs(a?.timestamp) - parseTs(b?.timestamp);
    if (diff !== 0) return diff;
    return toIsoDateServer(a?.date).localeCompare(toIsoDateServer(b?.date));
  });
}

// =========================================================================
// V1.4 P0-4.1: Strict Read Safety, Stale-Report Snapshots, Individual
// Approval & Transactional Audit Persistence
// =========================================================================

export class ReconciliationReadError extends Error {
  statusCode = 503;
  code = 'RECONCILIATION_READ_FAILED';
  failedSources: ReconciliationSourceError[];
  constructor(failedSources: ReconciliationSourceError[], message?: string) {
    const names = failedSources.map((s) => s.source).join(', ');
    super(
      message ||
        `Reconciliation aborted because mandatory inventory source(s) could not be read: ${names}`
    );
    this.name = 'ReconciliationReadError';
    this.failedSources = failedSources;
  }
}

export class ReconciliationStaleReportError extends Error {
  statusCode = 409;
  code = 'RECONCILIATION_STALE_REPORT';
  constructor(
    message = 'Reconciliation report is stale because underlying inventory records have changed. Refresh and generate a new reconciliation report before retrying.'
  ) {
    super(message);
    this.name = 'ReconciliationStaleReportError';
  }
}

export class ReconciliationConflictError extends Error {
  statusCode = 409;
  code = 'RECONCILIATION_DUPLICATE_OR_CONFLICT';
  constructor(message = 'This discrepancy correction has already been applied or conflicts with another update.') {
    super(message);
    this.name = 'ReconciliationConflictError';
  }
}

export class ReconciliationValidationError extends Error {
  statusCode = 422;
  code = 'RECONCILIATION_NOT_CORRECTABLE';
  constructor(message: string) {
    super(message);
    this.name = 'ReconciliationValidationError';
  }
}

export class ReconciliationAuditError extends Error {
  statusCode = 503;
  code = 'RECONCILIATION_AUDIT_FAILED';
  constructor(message = 'Correction aborted because the mandatory reconciliation audit record could not be persisted.') {
    super(message);
    this.name = 'ReconciliationAuditError';
  }
}

export class ReconciliationRollbackError extends Error {
  statusCode = 500;
  code = 'RECONCILIATION_ROLLBACK_FAILED';
  criticalIntegrityError = true;
  correctionId: string;
  reportId: string;
  discrepancyId: string;
  failedSteps: string[];
  originalError: string;
  recoverySnapshot: Record<string, any>;
  constructor(details: {
    correctionId: string;
    reportId: string;
    discrepancyId: string;
    failedSteps: string[];
    originalError: unknown;
    recoverySnapshot: Record<string, any>;
    message?: string;
  }) {
    const safeOrig = sanitizeDbErrorMessage(details.originalError) || 'Audit persistence failed';
    super(
      details.message ||
        `CRITICAL INTEGRITY ERROR: Correction ${details.correctionId} (report ${details.reportId}, discrepancy ${details.discrepancyId}) failed during audit persistence and compensating rollback could not be verified (${details.failedSteps.join('; ')}). Manual recovery is required.`
    );
    this.name = 'ReconciliationRollbackError';
    this.correctionId = details.correctionId;
    this.reportId = details.reportId;
    this.discrepancyId = details.discrepancyId;
    this.failedSteps = details.failedSteps;
    this.originalError = safeOrig;
    this.recoverySnapshot = details.recoverySnapshot;
  }
}

export interface ReconciliationTestAdapters {
  failReadSources?: Partial<Record<string, string | Error>>;
  failAuditPersist?: boolean | ((audit: ReconciliationCorrectionAuditRecord) => Error | null);
  failTombstonePersist?: boolean | ((entry: SyncTombstoneEntry, index: number) => Error | null);
  failLocalSave?: boolean | ((phase: 'apply' | 'rollback') => Error | null);
  corruptLocalRollbackReadBack?: boolean;
  onBackupScheduled?: (reason: string) => void;
  onPgQuery?: (sql: string, txActive: boolean) => void;
  beforeRpcApply?: (payload: any) => void | Promise<void>;
  beforeRestWrite?: (ctx: {
    table: string;
    key: string;
    expectedExists: boolean;
  }) => void | Promise<void>;
  beforeApplyWrite?: (ctx: {
    reportId: string;
    discrepancyId: string;
    category: StockCategoryId;
    serialNo: string | null;
  }) => void | Promise<void>;
  afterCorrectionMutation?: (ctx: {
    reportId: string;
    discrepancyId: string;
  }) => void | Promise<void>;
}

let reconciliationTestAdapters: ReconciliationTestAdapters = {};

function sanitizeReconSourceError(err: unknown): string {
  const safe = sanitizeDbErrorMessage(err);
  if (safe && safe !== 'Database connection unavailable') return safe;
  const raw = err instanceof Error ? err.message : String(err || '');
  const scrubbed = raw.replace(/postgres(?:ql)?:\/\/\S+/gi, '[db-url]').replace(/https?:\/\/\S+/gi, '[url]');
  if (/not found|missing|corrupt|invalid json|parse/i.test(scrubbed)) {
    return 'Inventory data file is missing or unreadable';
  }
  return safe || 'Inventory source read failed';
}

function stableCanonicalizeValue(value: any): any {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map(stableCanonicalizeValue);
  if (typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const key of Object.keys(value).sort()) {
      const v = value[key];
      if (v !== undefined) out[key] = stableCanonicalizeValue(v);
    }
    return out;
  }
  return value;
}

function computeCanonicalHash(value: any): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(stableCanonicalizeValue(value)))
    .digest('hex');
}

function computeSerialRecordVersionServer(params: {
  category: StockCategoryId;
  targetKey: string;
  item: BatterySerialItem | null;
  slotClosingQty: number;
  touchingTransfers: BranchTransfer[];
  touchingBoxes: ChargerBox[];
}): string {
  return computeCanonicalHash({
    category: params.category,
    targetKey: params.targetKey,
    item: params.item,
    slotClosingQty: params.slotClosingQty,
    touchingTransfers: [...params.touchingTransfers]
      .sort((a, b) => String(a?.id || '').localeCompare(String(b?.id || '')))
      .map((t) => ({
        id: t.id,
        status: t.status,
        fromBranchId: t.fromBranchId,
        toBranchId: t.toBranchId,
        items: (t.items || []).map((i) => ({
          id: i.id,
          modelId: i.modelId,
          received: Boolean(i.received),
          discarded: Boolean(i.discarded),
          serialNos: [...(i.serialNos || [])].map((s) => String(s || '').trim().toUpperCase()).sort(),
        })),
      })),
    touchingBoxes: [...params.touchingBoxes]
      .sort((a, b) => String(a?.id || '').localeCompare(String(b?.id || '')))
      .map((b) => ({
        id: b.id,
        status: b.status,
        branchId: b.branchId,
        serialNos: [...(b.serialNos || [])].map((s) => String(s || '').trim().toUpperCase()).sort(),
      })),
  });
}

function getTouchingTransfersForSerial(
  transfers: BranchTransfer[],
  category: StockCategoryId,
  normSerial: string
): BranchTransfer[] {
  if (!normSerial) return [];
  return transfers.filter((t) => {
    if (!t || !Array.isArray(t.items)) return false;
    const tCat: StockCategoryId = VALID_RECONCILIATION_CATEGORIES.includes(t.category as StockCategoryId)
      ? (t.category as StockCategoryId)
      : 'battery';
    if (tCat !== category) return false;
    return t.items.some((item) => {
      const tokens = [
        ...(Array.isArray(item?.serialNos) ? item.serialNos : []),
        ...(Array.isArray(item?.serialDetails) ? item.serialDetails.map((d) => d?.serialNo || '') : []),
      ];
      return tokens.some((s) => String(s || '').trim().toUpperCase() === normSerial);
    });
  });
}

function getTouchingBoxesForSerial(
  chargerBoxes: Record<string, ChargerBox>,
  category: StockCategoryId,
  normSerial: string,
  itemBoxId?: string
): ChargerBox[] {
  if (category !== 'charger' || (!normSerial && !itemBoxId)) return [];
  return Object.values(chargerBoxes || {}).filter((b) => {
    if (!b) return false;
    if (itemBoxId && b.id === itemBoxId) return true;
    return (b.serialNos || []).some((s) => String(s || '').trim().toUpperCase() === normSerial);
  });
}

function hasPendingTransferForSerial(
  transfers: BranchTransfer[],
  category: StockCategoryId,
  normSerial: string
): boolean {
  return getTouchingTransfersForSerial(transfers, category, normSerial).some((t) =>
    (t.items || []).some((item) => {
      if (item?.received || item?.discarded) return false;
      const tokens = [
        ...(Array.isArray(item?.serialNos) ? item.serialNos : []),
        ...(Array.isArray(item?.serialDetails) ? item.serialDetails.map((d) => d?.serialNo || '') : []),
      ];
      return tokens.some((s) => String(s || '').trim().toUpperCase() === normSerial);
    })
  );
}

function readLocalFileStrictForReconciliation(): DatabaseState {
  const { sourceFile } = resolveLocalDataSourceFile();
  if (!sourceFile) {
    throw new Error('Local inventory database file is missing.');
  }
  const { parsed } = readLocalFileStrict(sourceFile);
  return parsed;
}

async function runMandatoryReconRead<T>(
  sourceName: string,
  failedSources: ReconciliationSourceError[],
  reader: () => Promise<T>
): Promise<{ ok: true; value: T } | { ok: false }> {
  const injected = reconciliationTestAdapters.failReadSources?.[sourceName];
  if (injected) {
    const err = injected instanceof Error ? injected : new Error(injected);
    failedSources.push({
      source: sourceName,
      reason: sanitizeReconSourceError(err),
    });
    return { ok: false };
  }
  try {
    const value = await reader();
    return { ok: true, value };
  } catch (err: any) {
    failedSources.push({
      source: sourceName,
      reason: sanitizeReconSourceError(err),
    });
    return { ok: false };
  }
}

async function readCategorySerialsStrictForReconciliation(
  category: StockCategoryId
): Promise<Record<string, BatterySerialItem>> {
  await assertRemoteDbReadyIfConfigured();
  if (isPostgresConnected || isSupabaseReady) {
    if (category === 'battery') return getAllSerials();
    if (category === 'charger') return getAllChargerSerials();
    if (category === 'vehicle') return getAllVehicleSerials();
    return getAllComponentSerials(category as FactoryComponentCategoryId);
  }
  if (isStrictRemoteRequired()) {
    throw new RemoteDbUnavailableError('Database is disconnected.');
  }
  const local = readLocalFileStrictForReconciliation();
  if (category === 'battery') return local.serials || {};
  if (category === 'charger') return local.chargerSerials || {};
  if (category === 'vehicle') return local.vehicleSerials || {};
  const cfg = COMPONENT_META_KEYS[category as FactoryComponentCategoryId];
  return (local[cfg.localSerialsField] as Record<string, BatterySerialItem>) || {};
}

async function readCategoryColumnsStrictForReconciliation(
  category: StockCategoryId
): Promise<BatteryColumn[]> {
  await assertRemoteDbReadyIfConfigured();
  if (isPostgresConnected || isSupabaseReady) {
    if (category === 'battery') return getColumns();
    if (category === 'charger') return getChargerColumns();
    if (category === 'vehicle') return getVehicleColumns();
    return getComponentColumns(category as FactoryComponentCategoryId);
  }
  if (isStrictRemoteRequired()) {
    throw new RemoteDbUnavailableError('Database is disconnected.');
  }
  const local = readLocalFileStrictForReconciliation();
  if (category === 'battery') {
    const cols = Array.isArray(local.columns) && local.columns.length > 0 ? local.columns : DEFAULT_BATTERY_COLUMNS;
    const filtered = cols.filter((c) => !isStandaloneBatteryColumn(c));
    return filtered.length > 0 ? filtered : DEFAULT_BATTERY_COLUMNS;
  }
  if (category === 'charger') {
    return Array.isArray(local.chargerColumns) && local.chargerColumns.length > 0
      ? local.chargerColumns
      : DEFAULT_CHARGER_COLUMNS;
  }
  if (category === 'vehicle') {
    return Array.isArray(local.vehicleColumns) && local.vehicleColumns.length > 0
      ? local.vehicleColumns
      : DEFAULT_VEHICLE_COLUMNS;
  }
  const cfg = COMPONENT_META_KEYS[category as FactoryComponentCategoryId];
  const cols = local[cfg.localColumnsField];
  return Array.isArray(cols) && cols.length > 0 ? cols : cfg.defaultColumns;
}

async function readCategoryLedgersStrictForReconciliation(
  category: StockCategoryId
): Promise<Record<string, DayRecord>> {
  await assertRemoteDbReadyIfConfigured();
  if (isPostgresConnected || isSupabaseReady) {
    if (category === 'battery') return getAllRecords();
    if (category === 'charger') return getAllChargerLedgers();
    if (category === 'vehicle') return getAllVehicleLedgers();
    return getAllComponentLedgers(category as FactoryComponentCategoryId);
  }
  if (isStrictRemoteRequired()) {
    throw new RemoteDbUnavailableError('Database is disconnected.');
  }
  const local = readLocalFileStrictForReconciliation();
  const raw =
    category === 'battery'
      ? local.records
      : category === 'charger'
      ? local.chargerLedgers
      : category === 'vehicle'
      ? local.vehicleLedgers
      : (local[COMPONENT_META_KEYS[category as FactoryComponentCategoryId].localLedgersField] as
          | Record<string, DayRecord>
          | undefined);
  const normalized: Record<string, DayRecord> = {};
  mergeNormalizedRecordMap(normalized, raw || {});
  return normalized;
}

async function getCategoryLedgersAndColumnsStrictForReconciliation(
  category: StockCategoryId,
  _context?: string
): Promise<{ ledgersMap: Record<string, DayRecord>; columns: BatteryColumn[] }> {
  const [ledgersMap, columns] = await Promise.all([
    readCategoryLedgersStrictForReconciliation(category),
    readCategoryColumnsStrictForReconciliation(category),
  ]);
  return { ledgersMap, columns };
}

async function readBranchTransfersStrictForReconciliation(): Promise<BranchTransfer[]> {
  await assertRemoteDbReadyIfConfigured();
  if (isPostgresConnected || isSupabaseReady) {
    return readRawBranchTransfers();
  }
  if (isStrictRemoteRequired()) {
    throw new RemoteDbUnavailableError('Database is disconnected.');
  }
  const local = readLocalFileStrictForReconciliation();
  return Array.isArray(local.branchTransfers) ? local.branchTransfers : [];
}

async function readChargerBoxesStrictForReconciliation(): Promise<Record<string, ChargerBox>> {
  await assertRemoteDbReadyIfConfigured();
  if (isPostgresConnected || isSupabaseReady) {
    const remoteMap = await readMetadataMap<ChargerBox>('charger_boxes');
    const clean: Record<string, ChargerBox> = {};
    Object.entries(remoteMap || {}).forEach(([k, v]) => {
      if (v && (v.id || v.boxCode)) clean[v.id || k] = v;
    });
    return clean;
  }
  if (isStrictRemoteRequired()) {
    throw new RemoteDbUnavailableError('Database is disconnected.');
  }
  const local = readLocalFileStrictForReconciliation();
  return local.chargerBoxes || {};
}

async function readChargerBoxTransactionsStrictForReconciliation(): Promise<ChargerBoxTransaction[]> {
  await assertRemoteDbReadyIfConfigured();
  if (isPostgresConnected || isSupabaseReady) {
    return getChargerBoxTransactions();
  }
  if (isStrictRemoteRequired()) {
    throw new RemoteDbUnavailableError('Database is disconnected.');
  }
  const local = readLocalFileStrictForReconciliation();
  return Array.isArray(local.chargerBoxTransactions) ? local.chargerBoxTransactions : [];
}

async function readManufacturingLogsStrictForReconciliation(): Promise<Record<string, ManufacturingRecord>> {
  await assertRemoteDbReadyIfConfigured();
  if (isPostgresConnected || isSupabaseReady) {
    const remoteMap = await readMetadataMap<ManufacturingRecord>('manufacturing_logs');
    return remoteMap || {};
  }
  if (isStrictRemoteRequired()) {
    throw new RemoteDbUnavailableError('Database is disconnected.');
  }
  const local = readLocalFileStrictForReconciliation();
  return local.manufacturingLogs || {};
}

const MAX_CACHED_RECON_REPORTS = 100;
interface CachedReconciliationSnapshot {
  reportId: string;
  generatedAt: string;
  snapshotVersion: string;
  categories: StockCategoryId[];
  branchId?: string;
  itemsById: Map<string, ReconciliationReportItem>;
}
const recentReconciliationReports = new Map<string, CachedReconciliationSnapshot>();

function storeCachedReconciliationReport(snapshot: CachedReconciliationSnapshot): void {
  if (recentReconciliationReports.has(snapshot.reportId)) {
    recentReconciliationReports.delete(snapshot.reportId);
  }
  recentReconciliationReports.set(snapshot.reportId, snapshot);
  while (recentReconciliationReports.size > MAX_CACHED_RECON_REPORTS) {
    const oldestKey = recentReconciliationReports.keys().next().value;
    if (!oldestKey) break;
    recentReconciliationReports.delete(oldestKey);
  }
}

function getCachedReconciliationReport(reportId: string): CachedReconciliationSnapshot | null {
  return recentReconciliationReports.get(reportId) || null;
}

const ALLOWED_SAFE_CORRECTION_ACTIONS = new Set<ReconciliationCorrectionAction>([
  'heal_serial_status_to_dispatched',
  'heal_serial_status_to_active',
  'remove_zero_stock_orphan_serial',
]);

async function checkDuplicateCorrectionAuditExists(
  reportId: string,
  discrepancyId: string
): Promise<boolean> {
  if (isPostgresConnected && pgPool) {
    try {
      const res = await pgQueryWithRetry(
        `SELECT 1 FROM public.reconciliation_correction_audits
         WHERE report_id = $1 AND discrepancy_id = $2 LIMIT 1`,
        [reportId, discrepancyId]
      );
      return (res.rowCount || 0) > 0;
    } catch (err: any) {
      if (String(err?.code || '') === '42P01') {
        throw new ReconciliationAuditError(
          'Reconciliation correction audit table is missing. Apply migration 20261227000000_reconciliation_correction_audit.sql before applying corrections.'
        );
      }
      throw new ReconciliationAuditError(
        sanitizeDbErrorMessage(err) || 'Failed to verify existing reconciliation audit records.'
      );
    }
  }

  if (isSupabaseReady && supabaseClient) {
    const { data, error } = await supabaseClient
      .from('reconciliation_correction_audits')
      .select('correction_id')
      .eq('report_id', reportId)
      .eq('discrepancy_id', discrepancyId)
      .maybeSingle();
    if (error) {
      const code = String(error.code || '');
      if (code === '42P01' || code === 'PGRST205') {
        throw new ReconciliationAuditError(
          'Reconciliation correction audit table is missing. Apply migration 20261227000000_reconciliation_correction_audit.sql before applying corrections.'
        );
      }
      throw new ReconciliationAuditError(
        sanitizeDbErrorMessage(error) || 'Failed to verify existing reconciliation audit records.'
      );
    }
    return Boolean(data?.correction_id);
  }

  if (isStrictRemoteRequired()) {
    throw new ReconciliationAuditError('Remote database is disconnected; audit verification cannot complete.');
  }

  const local = readLocalFileStrictForReconciliation();
  const list = Array.isArray(local.reconciliationCorrectionAudits)
    ? local.reconciliationCorrectionAudits
    : [];
  return list.some((a) => a && a.reportId === reportId && a.discrepancyId === discrepancyId);
}

async function insertRemoteReconciliationAuditStrict(
  audit: ReconciliationCorrectionAuditRecord
): Promise<void> {
  const injectedFail = reconciliationTestAdapters.failAuditPersist;
  if (injectedFail) {
    const err =
      typeof injectedFail === 'function'
        ? injectedFail(audit)
        : new Error('Simulated reconciliation audit persistence failure');
    if (err) {
      throw new ReconciliationAuditError(err.message || 'Audit persistence failed');
    }
  }

  if (isPostgresConnected && pgPool) {
    try {
      await pgQueryWithRetry(
        `INSERT INTO public.reconciliation_correction_audits (
          correction_id, report_id, discrepancy_id, category, model_id, model_name,
          serial_no, action, original_values, corrected_values, admin_user_id,
          approved_at, corrected_at, reason, related_transaction_ref, snapshot_version
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12,$13,$14,$15,$16)`,
        [
          audit.correctionId,
          audit.reportId,
          audit.discrepancyId,
          audit.category,
          audit.modelId,
          audit.modelName,
          audit.serialNo,
          audit.action,
          JSON.stringify(audit.originalValues),
          JSON.stringify(audit.correctedValues),
          audit.adminUserId,
          audit.approvedAt,
          audit.correctedAt,
          audit.reason,
          audit.relatedTransactionRef,
          audit.snapshotVersion,
        ]
      );
      return;
    } catch (err: any) {
      const code = String(err?.code || '');
      if (code === '23505') {
        throw new ReconciliationConflictError(
          'A correction audit already exists for this report discrepancy.'
        );
      }
      if (code === '42P01') {
        throw new ReconciliationAuditError(
          'Reconciliation correction audit table is missing. Apply migration 20261227000000_reconciliation_correction_audit.sql before applying corrections.'
        );
      }
      console.error('[Reconciliation] PG audit insert error:', {
        code,
        message: String(err?.message || '').replace(/postgres(?:ql)?:\/\/\S+/gi, '[db-url]'),
      });
      throw new ReconciliationAuditError(
        sanitizeDbErrorMessage(err) || 'Failed to persist reconciliation correction audit.'
      );
    }
  }

  if (isSupabaseReady && supabaseClient) {
    const { error } = await supabaseClient.from('reconciliation_correction_audits').insert({
      correction_id: audit.correctionId,
      report_id: audit.reportId,
      discrepancy_id: audit.discrepancyId,
      category: audit.category,
      model_id: audit.modelId,
      model_name: audit.modelName,
      serial_no: audit.serialNo,
      action: audit.action,
      original_values: audit.originalValues,
      corrected_values: audit.correctedValues,
      admin_user_id: audit.adminUserId,
      approved_at: audit.approvedAt,
      corrected_at: audit.correctedAt,
      reason: audit.reason,
      related_transaction_ref: audit.relatedTransactionRef,
      snapshot_version: audit.snapshotVersion,
    });
    if (error) {
      const code = String(error.code || '');
      if (code === '23505') {
        throw new ReconciliationConflictError(
          'A correction audit already exists for this report discrepancy.'
        );
      }
      if (code === '42P01' || code === 'PGRST205') {
        throw new ReconciliationAuditError(
          'Reconciliation correction audit table is missing. Apply migration 20261227000000_reconciliation_correction_audit.sql before applying corrections.'
        );
      }
      console.error('[Reconciliation] Supabase audit insert error:', {
        code,
        message: String(error?.message || '').replace(/postgres(?:ql)?:\/\/\S+/gi, '[db-url]'),
      });
      throw new ReconciliationAuditError(
        sanitizeDbErrorMessage(error) || 'Failed to persist reconciliation correction audit.'
      );
    }
    return;
  }

  throw new ReconciliationAuditError('No active remote database for reconciliation audit persistence.');
}

export async function getReconciliationCorrectionAudits(
  limit = 100
): Promise<ReconciliationCorrectionAuditRecord[]> {
  const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
  await assertRemoteDbReadyIfConfigured();

  if (isPostgresConnected && pgPool) {
    const res = await pgQueryWithRetry(
      `SELECT correction_id, report_id, discrepancy_id, category, model_id, model_name,
              serial_no, action, original_values, corrected_values, admin_user_id,
              approved_at, corrected_at, reason, related_transaction_ref, snapshot_version
       FROM public.reconciliation_correction_audits
       ORDER BY corrected_at DESC
       LIMIT $1`,
      [safeLimit]
    );
    return res.rows.map((r) => ({
      correctionId: r.correction_id,
      reportId: r.report_id,
      discrepancyId: r.discrepancy_id,
      category: r.category,
      modelId: r.model_id,
      modelName: r.model_name,
      serialNo: r.serial_no || null,
      action: r.action,
      originalValues: typeof r.original_values === 'string' ? JSON.parse(r.original_values) : r.original_values,
      correctedValues: typeof r.corrected_values === 'string' ? JSON.parse(r.corrected_values) : r.corrected_values,
      adminUserId: r.admin_user_id,
      approvedAt: r.approved_at instanceof Date ? r.approved_at.toISOString() : String(r.approved_at),
      correctedAt: r.corrected_at instanceof Date ? r.corrected_at.toISOString() : String(r.corrected_at),
      reason: r.reason,
      relatedTransactionRef: r.related_transaction_ref || null,
      snapshotVersion: r.snapshot_version,
    }));
  }

  if (isSupabaseReady && supabaseClient) {
    const { data, error } = await supabaseClient
      .from('reconciliation_correction_audits')
      .select(
        'correction_id, report_id, discrepancy_id, category, model_id, model_name, serial_no, action, original_values, corrected_values, admin_user_id, approved_at, corrected_at, reason, related_transaction_ref, snapshot_version'
      )
      .order('corrected_at', { ascending: false })
      .limit(safeLimit);
    if (error) {
      if (String(error.code || '') === '42P01' || String(error.code || '') === 'PGRST205') {
        throw new ReconciliationAuditError(
          'Reconciliation correction audit table is missing. Apply migration 20261227000000_reconciliation_correction_audit.sql.'
        );
      }
      throw new ReconciliationAuditError(
        sanitizeDbErrorMessage(error) || 'Failed to read reconciliation correction audits.'
      );
    }
    return (data || []).map((r: any) => ({
      correctionId: r.correction_id,
      reportId: r.report_id,
      discrepancyId: r.discrepancy_id,
      category: r.category,
      modelId: r.model_id,
      modelName: r.model_name,
      serialNo: r.serial_no || null,
      action: r.action,
      originalValues: typeof r.original_values === 'string' ? JSON.parse(r.original_values) : r.original_values,
      correctedValues: typeof r.corrected_values === 'string' ? JSON.parse(r.corrected_values) : r.corrected_values,
      adminUserId: r.admin_user_id,
      approvedAt: String(r.approved_at),
      correctedAt: String(r.corrected_at),
      reason: r.reason,
      relatedTransactionRef: r.related_transaction_ref || null,
      snapshotVersion: r.snapshot_version,
    }));
  }

  if (isStrictRemoteRequired()) {
    throw new RemoteDbUnavailableError('Remote database is disconnected.');
  }

  const local = readLocalFileStrictForReconciliation();
  const list = Array.isArray(local.reconciliationCorrectionAudits)
    ? local.reconciliationCorrectionAudits
    : [];
  return [...list]
    .sort((a, b) => Date.parse(b.correctedAt || '') - Date.parse(a.correctedAt || ''))
    .slice(0, safeLimit);
}

function getCategoryLockKeysForReconciliation(category: StockCategoryId): {
  ledgerLockKey: string;
  serialLockKey: string;
  serialMetaKey: string | null;
  localSerialsField: 'serials' | 'chargerSerials' | 'vehicleSerials' | 'chassisSerials' | 'motorSerials' | 'controllerSerials';
} {
  if (category === 'battery') {
    return {
      ledgerLockKey: 'records:battery',
      serialLockKey: 'serials:bulk',
      serialMetaKey: null,
      localSerialsField: 'serials',
    };
  }
  if (category === 'charger') {
    return {
      ledgerLockKey: 'meta:charger_ledgers',
      serialLockKey: 'meta:charger_serials',
      serialMetaKey: 'charger_serials',
      localSerialsField: 'chargerSerials',
    };
  }
  if (category === 'vehicle') {
    return {
      ledgerLockKey: 'meta:vehicle_ledgers',
      serialLockKey: 'meta:vehicle_serials',
      serialMetaKey: 'vehicle_serials',
      localSerialsField: 'vehicleSerials',
    };
  }
  const cfg = COMPONENT_META_KEYS[category as FactoryComponentCategoryId];
  return {
    ledgerLockKey: `meta:${cfg.ledgersKey}`,
    serialLockKey: `meta:${cfg.serialsKey}`,
    serialMetaKey: cfg.serialsKey,
    localSerialsField: cfg.localSerialsField,
  };
}

export async function generateReconciliationReport(
  options?: ReconciliationReportFilter & { reconciledCountOverride?: number }
): Promise<ReconciliationReport> {
  await assertRemoteDbReadyIfConfigured();
  const detectedAt = new Date().toISOString();
  const reportId = `rpt_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;

  const targetCategories: StockCategoryId[] =
    options?.categories && options.categories.length > 0
      ? options.categories.filter((c) => VALID_RECONCILIATION_CATEGORIES.includes(c))
      : [...VALID_RECONCILIATION_CATEGORIES];

  const branchFilter = options?.branchId?.trim() || '';
  const modelFilter = options?.modelId?.trim().toLowerCase() || '';
  const typeFilter: ReconciliationDiscrepancyType | 'all' =
    options?.discrepancyType && options.discrepancyType !== 'all'
      ? options.discrepancyType
      : 'all';
  const statusFilter = options?.status?.trim().toLowerCase() || '';
  const fromIso = normalizeFilterIsoDate(options?.dateFrom);
  const toIso = normalizeFilterIsoDate(options?.dateTo);

  const discrepancies: ReconciliationReportItem[] = [];
  const slotSummary: ReconciliationSlotSummary[] = [];
  const failedSources: ReconciliationSourceError[] = [];
  let seq = 0;
  let totalRecordsChecked = 0;

  const pushItem = (
    item: Omit<ReconciliationReportItem, 'id' | 'detectedAt' | 'actionability' | 'correctionState'> & {
      actionability?: ReconciliationActionability;
      correctionState?: ReconciliationCorrectionState;
    }
  ) => {
    seq += 1;
    const isCorrectable = item.actionability === 'correctable' && Boolean(item.proposedCorrection);
    const defaultInvestigationReason = !isCorrectable
      ? item.investigationReason ||
        (item.discrepancyType === 'duplicate_movement'
          ? 'Automatic correction is unavailable for duplicate transaction/event IDs. Historical movement records must be reviewed manually.'
          : item.discrepancyType === 'inconsistent_transfer_state'
          ? 'Automatic correction is unavailable for inconsistent transfer states. Verify physical dispatch/receipt before adjusting transfer records.'
          : item.discrepancyType === 'duplicate_serial'
          ? 'Automatic correction is unavailable for duplicate or ambiguous serial ownership. Confirm which master record is authoritative.'
          : item.discrepancyType === 'location_mismatch'
          ? 'Automatic correction is unavailable for conflicting branch locations. Confirm physical stock location before updating records.'
          : item.discrepancyType === 'invalid_location'
          ? 'Automatic correction is unavailable for invalid branch references. Map to a valid branch manually.'
          : item.discrepancyType === 'negative_stock'
          ? 'Automatic correction is unavailable for negative closing stock. Inspect inward/outward ledger entries manually.'
          : item.discrepancyType === 'missing_serial'
          ? 'Automatic correction is unavailable for missing serial master records. Verify and enter the physical serial number manually.'
          : item.discrepancyType === 'stock_quantity_mismatch'
          ? 'Automatic correction is unavailable for ambiguous stock quantity mismatches. Confirm which units match physical inventory.'
          : 'Automatic correction is unavailable for this discrepancy. Manual admin investigation is required.')
      : undefined;

    discrepancies.push({
      ...item,
      id: `rec_${seq}_${item.discrepancyType}`,
      detectedAt,
      actionability: isCorrectable ? 'correctable' : 'investigation_only',
      correctionState: isCorrectable
        ? item.correctionState || 'awaiting_approval'
        : 'investigation_required',
      ...(defaultInvestigationReason ? { investigationReason: defaultInvestigationReason } : {}),
    });
  };

  // Strict reads for all mandatory shared cross-category collections (ZERO silent fallbacks!)
  const [transfersRes, chargerBoxesRes, chargerBoxTxRes, mfgLogsRes] = await Promise.all([
    runMandatoryReconRead('branch_transfers', failedSources, () =>
      readBranchTransfersStrictForReconciliation()
    ),
    runMandatoryReconRead('charger_boxes', failedSources, () =>
      readChargerBoxesStrictForReconciliation()
    ),
    runMandatoryReconRead('charger_box_transactions', failedSources, () =>
      readChargerBoxTransactionsStrictForReconciliation()
    ),
    runMandatoryReconRead('manufacturing_logs', failedSources, () =>
      readManufacturingLogsStrictForReconciliation()
    ),
  ]);

  const snapshotInputs: Record<string, any> = {};
  const categoryDataList: Array<{
    category: StockCategoryId;
    ledgersMap: Record<string, DayRecord>;
    columns: BatteryColumn[];
    serialsMap: Record<string, BatterySerialItem>;
  }> = [];

  for (const category of targetCategories) {
    const [ledgersRes, columnsRes, serialsRes] = await Promise.all([
      runMandatoryReconRead(`${category}_ledgers`, failedSources, () =>
        readCategoryLedgersStrictForReconciliation(category)
      ),
      runMandatoryReconRead(`${category}_columns`, failedSources, () =>
        readCategoryColumnsStrictForReconciliation(category)
      ),
      runMandatoryReconRead(`${category}_serials`, failedSources, () =>
        readCategorySerialsStrictForReconciliation(category)
      ),
    ]);
    if (ledgersRes.ok && columnsRes.ok && serialsRes.ok) {
      categoryDataList.push({
        category,
        ledgersMap: ledgersRes.value,
        columns: columnsRes.value,
        serialsMap: serialsRes.value,
      });
    }
  }

  // Abort immediately if ANY mandatory inventory source failed to read!
  if (failedSources.length > 0 || !transfersRes.ok || !chargerBoxesRes.ok || !chargerBoxTxRes.ok || !mfgLogsRes.ok) {
    throw new ReconciliationReadError(failedSources);
  }

  const transfers = transfersRes.value;
  const chargerBoxes = chargerBoxesRes.value;
  const chargerBoxTransactions = chargerBoxTxRes.value;
  const manufacturingLogs = mfgLogsRes.value;

  snapshotInputs.branch_transfers = transfers;
  snapshotInputs.charger_boxes = chargerBoxes;
  snapshotInputs.charger_box_transactions = chargerBoxTransactions;
  snapshotInputs.manufacturing_logs = manufacturingLogs;

  totalRecordsChecked +=
    transfers.length +
    Object.keys(chargerBoxes || {}).length +
    chargerBoxTransactions.length +
    Object.keys(manufacturingLogs || {}).length;

  const serialMapsByCategory = new Map<StockCategoryId, Record<string, BatterySerialItem>>();
  const serialUpperLookupByCategory = new Map<StockCategoryId, Map<string, BatterySerialItem>>();
  const columnsByCategory = new Map<StockCategoryId, BatteryColumn[]>();
  const seenGlobalTxIds = new Map<string, { category: StockCategoryId; date: string; branchId: string }>();

  // ---------------------------------------------------------------------
  // 1. Per-Category Ledger vs Serial Master vs History checks
  // ---------------------------------------------------------------------
  for (const { category, ledgersMap, columns, serialsMap } of categoryDataList) {
    snapshotInputs[`${category}_ledgers`] = ledgersMap;
    snapshotInputs[`${category}_columns`] = columns;
    snapshotInputs[`${category}_serials`] = serialsMap;

    columnsByCategory.set(category, columns);
    serialMapsByCategory.set(category, serialsMap || {});

    const upperLookup = new Map<string, BatterySerialItem>();
    serialUpperLookupByCategory.set(category, upperLookup);

    const ledgerEntries = Object.entries(ledgersMap || {});
    const serialEntries = Object.entries(serialsMap || {});
    totalRecordsChecked += ledgerEntries.length + serialEntries.length;

    const closingByBranch = computeLatestClosingStockByBranchServer(
      ledgersMap,
      columns,
      category === 'battery'
    );
    const latestDateByBranch = new Map<string, string | null>();
    closingByBranch.forEach((_, bId) => {
      latestDateByBranch.set(bId, getLatestBranchLedgerDate(ledgersMap, bId));
    });

    // Precompute normalized duplicate counts for safe actionability classification
    const normKeyCounts = new Map<string, number>();
    for (const [key, item] of serialEntries) {
      if (!item) continue;
      const normSn = String(item.serialNo || key || '').trim().toUpperCase();
      if (!normSn) continue;
      normKeyCounts.set(normSn, (normKeyCounts.get(normSn) || 0) + 1);
    }

    // 1A. Ledger checks
    const seenSerialMovementsInLedger = new Map<string, { txId: string; date: string }>();
    for (const [recKey, rec] of ledgerEntries) {
      if (!rec || !rec.date) continue;
      const bId = (rec.branchId || parseBatteryRecordKey(recKey).branchId || DEFAULT_BRANCH_ID).trim();

      if (!VALID_BRANCH_ID_SET.has(bId)) {
        pushItem({
          discrepancyType: 'invalid_location',
          severity: 'critical',
          category,
          modelId: 'ledger',
          modelName: 'Stock Ledger',
          serialNo: null,
          currentLocation: bId,
          expectedLocation: BRANCHES.map((b) => b.id).join(', '),
          currentStatus: 'invalid_branch',
          expectedStatus: 'valid_branch',
          description: `Ledger record "${recKey}" references unknown branch "${bId}".`,
          relatedTransactionRef: recKey,
          eventDate: rec.date,
        });
      } else if (isFactoryComponentCategory(category) && bId !== FACTORY_BRANCH_ID) {
        pushItem({
          discrepancyType: 'invalid_location',
          severity: 'warning',
          category,
          modelId: 'ledger',
          modelName: 'Stock Ledger',
          serialNo: null,
          currentLocation: bId,
          expectedLocation: FACTORY_BRANCH_ID,
          currentStatus: 'non_factory_branch',
          expectedStatus: 'factory_only',
          description: `Factory-only category "${category}" has ledger record "${recKey}" at non-factory branch "${bId}".`,
          relatedTransactionRef: recKey,
          eventDate: rec.date,
        });
      }

      if (category === 'vehicle' && rec.colourLedger && isPlainObject(rec.colourLedger)) {
        Object.entries(rec.colourLedger).forEach(([mId, colourMap]) => {
          if (!isPlainObject(colourMap)) return;
          let colourClosingSum = 0;
          Object.entries(colourMap).forEach(([colour, row]) => {
            if (!isPlainObject(row)) return;
            const cOpen = Number((row as any).opening || 0);
            const cIn = Number((row as any).in || 0);
            const cOut = Number((row as any).out || 0);
            const cClose = cOpen + cIn + cOut;
            colourClosingSum += cClose;
            if (cClose < 0) {
              pushItem({
                discrepancyType: 'negative_stock',
                severity: 'critical',
                category,
                modelId: mId,
                modelName: resolveModelLabel(mId, columns, category),
                serialNo: null,
                currentLocation: bId,
                expectedLocation: bId,
                currentStatus: `closing_${cClose}`,
                expectedStatus: 'non_negative',
                description: `Vehicle colour "${colour}" has negative closing stock (${cClose}) on ${rec.date}.`,
                relatedTransactionRef: recKey,
                eventDate: rec.date,
                closingQty: cClose,
              });
            }
          });
          const modelClose =
            Number(rec.stock?.[mId] || 0) +
            Number(rec.inStock?.[mId] || 0) +
            Number(rec.outStock?.[mId] || 0);
          if (colourClosingSum !== modelClose) {
            pushItem({
              discrepancyType: 'stock_quantity_mismatch',
              severity: 'warning',
              category,
              modelId: mId,
              modelName: resolveModelLabel(mId, columns, category),
              serialNo: null,
              currentLocation: bId,
              expectedLocation: bId,
              currentStatus: `colour_sum_${colourClosingSum}`,
              expectedStatus: `ledger_${modelClose}`,
              description: `Vehicle colourLedger closing sum (${colourClosingSum}) does not match main ledger closing (${modelClose}) on ${rec.date}.`,
              relatedTransactionRef: recKey,
              eventDate: rec.date,
              closingQty: modelClose,
              activeSerialCount: colourClosingSum,
              difference: Math.abs(colourClosingSum - modelClose),
            });
          }
        });
      }

      if (Array.isArray(rec.transactions)) {
        totalRecordsChecked += rec.transactions.length;
        for (const tx of rec.transactions) {
          if (!tx) continue;
          if (tx.id) {
            const prevTx = seenGlobalTxIds.get(tx.id);
            if (prevTx) {
              pushItem({
                discrepancyType: 'duplicate_movement',
                severity: 'warning',
                category,
                modelId: tx.modelId || 'unknown',
                modelName: tx.modelName || resolveModelLabel(tx.modelId || '', columns, category),
                serialNo: Array.isArray(tx.serialNos) && tx.serialNos.length > 0 ? tx.serialNos[0] : null,
                currentLocation: tx.branchId || bId,
                expectedLocation: prevTx.branchId,
                currentStatus: tx.action || 'unknown',
                expectedStatus: 'unique_transaction',
                description: `Duplicate transaction ID "${tx.id}" found in both ${prevTx.category}:${prevTx.branchId} (${prevTx.date}) and ${category}:${bId} (${rec.date}).`,
                relatedTransactionRef: tx.id,
                eventDate: tx.date || rec.date,
              });
            } else {
              seenGlobalTxIds.set(tx.id, { category, date: tx.date || rec.date, branchId: tx.branchId || bId });
            }
          }

          if (Array.isArray(tx.serialNos)) {
            for (const rawSn of tx.serialNos) {
              const sn = String(rawSn || '').trim().toUpperCase();
              if (!sn) continue;
              const moveSig = `${category}::${bId}::${tx.date || rec.date}::${tx.action}::${sn}`;
              const prevMove = seenSerialMovementsInLedger.get(moveSig);
              if (prevMove && prevMove.txId !== tx.id) {
                pushItem({
                  discrepancyType: 'duplicate_movement',
                  severity: 'warning',
                  category,
                  modelId: tx.modelId || 'unknown',
                  modelName: tx.modelName || resolveModelLabel(tx.modelId || '', columns, category),
                  serialNo: sn,
                  currentLocation: tx.branchId || bId,
                  expectedLocation: tx.branchId || bId,
                  currentStatus: tx.action || 'unknown',
                  expectedStatus: 'single_movement',
                  description: `Serial "${sn}" recorded action "${tx.action}" multiple times on ${tx.date || rec.date} at branch "${bId}".`,
                  relatedTransactionRef: `${prevMove.txId}, ${tx.id}`,
                  eventDate: tx.date || rec.date,
                });
              } else {
                seenSerialMovementsInLedger.set(moveSig, { txId: tx.id, date: tx.date || rec.date });
              }
            }
          }
        }
      }
    }

    closingByBranch.forEach((cols, bId) => {
      const eventDate = latestDateByBranch.get(bId) || null;
      Object.entries(cols).forEach(([colId, closingQty]) => {
        if (Number(closingQty) < 0) {
          pushItem({
            discrepancyType: 'negative_stock',
            severity: 'critical',
            category,
            modelId: colId,
            modelName: resolveModelLabel(colId, columns, category),
            serialNo: null,
            currentLocation: bId,
            expectedLocation: bId,
            currentStatus: `closing_${closingQty}`,
            expectedStatus: 'non_negative',
            description: `Model "${resolveModelLabel(colId, columns, category)}" has negative closing stock (${closingQty}) at branch "${bId}".`,
            relatedTransactionRef: eventDate ? `${bId}::${eventDate}` : null,
            eventDate,
            closingQty: Number(closingQty),
          });
        }
      });
    });

    // 1B. Serial master checks
    const keysByNormalizedSerial = new Map<string, Array<{ key: string; item: BatterySerialItem }>>();
    const activeByChassis = new Map<string, Array<{ key: string; item: BatterySerialItem }>>();
    const activeByMotor = new Map<string, Array<{ key: string; item: BatterySerialItem }>>();
    const activeByController = new Map<string, Array<{ key: string; item: BatterySerialItem }>>();
    const activeBySlot = new Map<string, Array<{ key: string; normSn: string; item: BatterySerialItem }>>();

    for (const [key, item] of serialEntries) {
      if (!item) continue;
      const normSn = String(item.serialNo || key || '').trim().toUpperCase();
      if (!normSn) continue;
      if (!upperLookup.has(normSn)) upperLookup.set(normSn, item);
      if (category === 'vehicle' && item.chassisNo) {
        const chs = item.chassisNo.trim().toUpperCase();
        if (chs && !upperLookup.has(chs)) upperLookup.set(chs, item);
      }

      const dupList = keysByNormalizedSerial.get(normSn) || [];
      dupList.push({ key, item });
      keysByNormalizedSerial.set(normSn, dupList);

      const rawBranch = (item.branchId || DEFAULT_BRANCH_ID).trim();
      const effectiveBranch = resolveSerialBranchIdServer(item, category);
      const colId = resolveSerialModelColumnForCapacity(item, columns, category);
      const modelName = item.modelName || resolveModelLabel(colId, columns, category);
      const slotClosingQty = Number(closingByBranch.get(effectiveBranch)?.[colId] ?? 0);
      const isDuplicateNorm = (normKeyCounts.get(normSn) || 0) > 1;
      const touchingTransfers = getTouchingTransfersForSerial(transfers, category, normSn);
      const touchingBoxes = getTouchingBoxesForSerial(chargerBoxes, category, normSn, item.boxId);
      const hasPendingTrf = hasPendingTransferForSerial(transfers, category, normSn);

      if (!VALID_BRANCH_ID_SET.has(rawBranch)) {
        pushItem({
          discrepancyType: 'invalid_location',
          severity: 'critical',
          category,
          modelId: colId,
          modelName,
          serialNo: normSn,
          currentLocation: rawBranch,
          expectedLocation: BRANCHES.map((b) => b.id).join(', '),
          currentStatus: item.status,
          expectedStatus: item.status,
          description: `Serial "${normSn}" is assigned to unknown branch "${rawBranch}".`,
          relatedTransactionRef: key,
          eventDate: item.outwardDate || item.inwardDate || null,
        });
      } else if (isFactoryComponentCategory(category) && rawBranch !== FACTORY_BRANCH_ID) {
        pushItem({
          discrepancyType: 'location_mismatch',
          severity: 'warning',
          category,
          modelId: colId,
          modelName,
          serialNo: normSn,
          currentLocation: rawBranch,
          expectedLocation: FACTORY_BRANCH_ID,
          currentStatus: item.status,
          expectedStatus: item.status,
          description: `Factory-only component "${normSn}" (${category}) is assigned to "${rawBranch}" instead of "${FACTORY_BRANCH_ID}".`,
          relatedTransactionRef: key,
          eventDate: item.outwardDate || item.inwardDate || null,
        });
      }

      if (item.status !== 'dispatched') {
        if (isAutoGeneratedSerialItem(item)) {
          pushItem({
            discrepancyType: 'orphan_serial',
            severity: 'warning',
            category,
            modelId: colId,
            modelName,
            serialNo: normSn,
            currentLocation: effectiveBranch,
            expectedLocation: null,
            currentStatus: item.status,
            expectedStatus: 'real_serial_only',
            description: `Active serial "${normSn}" appears to be a synthetic/placeholder token.`,
            relatedTransactionRef: key,
            eventDate: item.inwardDate || null,
            investigationReason:
              'Synthetic/placeholder tokens require manual verification before deletion to avoid hiding untracked stock.',
          });
        }

        const slot = `${effectiveBranch}::${colId}`;
        const slotList = activeBySlot.get(slot) || [];
        slotList.push({ key, normSn, item });
        activeBySlot.set(slot, slotList);

        if (category === 'vehicle') {
          const chs = String(item.chassisNo || '').trim().toUpperCase();
          const mtr = String(item.motorNo || '').trim().toUpperCase();
          const ctl = String(item.controllerNo || '').trim().toUpperCase();
          if (chs) {
            const arr = activeByChassis.get(chs) || [];
            arr.push({ key, item });
            activeByChassis.set(chs, arr);
          }
          if (mtr) {
            const arr = activeByMotor.get(mtr) || [];
            arr.push({ key, item });
            activeByMotor.set(mtr, arr);
          }
          if (ctl) {
            const arr = activeByController.get(ctl) || [];
            arr.push({ key, item });
            activeByController.set(ctl, arr);
          }
        }
      }

      if (Array.isArray(item.history) && item.history.length > 0) {
        const seenEvtIds = new Set<string>();
        let hasDuplicateEvtId = false;
        for (const evt of item.history) {
          if (evt?.id) {
            if (seenEvtIds.has(evt.id)) {
              hasDuplicateEvtId = true;
              pushItem({
                discrepancyType: 'duplicate_movement',
                severity: 'warning',
                category,
                modelId: colId,
                modelName,
                serialNo: normSn,
                currentLocation: effectiveBranch,
                expectedLocation: effectiveBranch,
                currentStatus: item.status,
                expectedStatus: item.status,
                description: `Serial "${normSn}" has duplicate movement event ID "${evt.id}" in history.`,
                relatedTransactionRef: evt.id,
                eventDate: evt.date || null,
              });
            }
            seenEvtIds.add(evt.id);
          }
        }

        const sorted = sortSerialHistoryChronologically(item.history);
        const latestEvt = sorted[sorted.length - 1];
        if (latestEvt) {
          const isOutEvt = latestEvt.type === 'out' || latestEvt.type === 'repair_out';
          const isInEvt =
            latestEvt.type === 'in' || latestEvt.type === 'repair_in' || latestEvt.type === 'service';
          const recordVersion = computeSerialRecordVersionServer({
            category,
            targetKey: key,
            item,
            slotClosingQty,
            touchingTransfers,
            touchingBoxes,
          });
          if (item.status !== 'dispatched' && isOutEvt) {
            const canAutoPropose = !isDuplicateNorm && !hasDuplicateEvtId && !hasPendingTrf;
            const proposedRecord: BatterySerialItem = {
              ...item,
              status: 'dispatched',
              outwardDate: item.outwardDate || latestEvt.date,
              outwardCause: item.outwardCause || latestEvt.cause,
              outwardPartner: item.outwardPartner || latestEvt.partner || latestEvt.vehicleOrLocation,
              outwardBy: item.outwardBy || latestEvt.performedBy,
            };
            pushItem({
              discrepancyType: 'status_mismatch',
              severity: 'critical',
              category,
              modelId: colId,
              modelName,
              serialNo: normSn,
              currentLocation: effectiveBranch,
              expectedLocation: effectiveBranch,
              currentStatus: item.status,
              expectedStatus: 'dispatched',
              description: `Serial "${normSn}" is marked "${item.status}", but its latest movement event (${latestEvt.date}) is "${latestEvt.type}".`,
              relatedTransactionRef: latestEvt.id || key,
              eventDate: latestEvt.date || null,
              recordVersion,
              actionability: canAutoPropose ? 'correctable' : 'investigation_only',
              ...(canAutoPropose
                ? {
                    proposedCorrection: {
                      action: 'heal_serial_status_to_dispatched' as ReconciliationCorrectionAction,
                      targetKey: key,
                      originalRecord: item,
                      proposedRecord,
                      reason: `Latest chronological movement (${latestEvt.date}: ${latestEvt.type}) confirms dispatch while preserving complete movement history.`,
                      expectedRecordVersion: recordVersion,
                      relatedTransactionRef: latestEvt.id || key,
                      requiresExplicitAdminApproval: true as const,
                    },
                  }
                : {
                    investigationReason: isDuplicateNorm
                      ? 'Duplicate normalized serial keys detected; resolve duplicate ownership before status correction.'
                      : hasPendingTrf
                      ? 'Serial is attached to an active pending transfer; resolve transfer state before changing status.'
                      : 'Serial has duplicate movement event IDs; verify history integrity manually first.',
                  }),
            });
          } else if (item.status === 'dispatched' && isInEvt) {
            const targetActiveStatus: BatterySerialItem['status'] =
              latestEvt.type === 'repair_in'
                ? 'in_repair'
                : latestEvt.type === 'service'
                ? 'service_standby'
                : 'in_stock';
            const canAutoPropose =
              !isDuplicateNorm && !hasDuplicateEvtId && !hasPendingTrf && VALID_BRANCH_ID_SET.has(effectiveBranch);
            const proposedRecord: BatterySerialItem = {
              ...item,
              status: targetActiveStatus,
            };
            pushItem({
              discrepancyType: 'status_mismatch',
              severity: 'critical',
              category,
              modelId: colId,
              modelName,
              serialNo: normSn,
              currentLocation: effectiveBranch,
              expectedLocation: latestEvt.branchId || effectiveBranch,
              currentStatus: 'dispatched',
              expectedStatus: targetActiveStatus,
              description: `Serial "${normSn}" is marked "dispatched", but its latest movement event (${latestEvt.date}) is "${latestEvt.type}".`,
              relatedTransactionRef: latestEvt.id || key,
              eventDate: latestEvt.date || null,
              recordVersion,
              actionability: canAutoPropose ? 'correctable' : 'investigation_only',
              ...(canAutoPropose
                ? {
                    proposedCorrection: {
                      action: 'heal_serial_status_to_active' as ReconciliationCorrectionAction,
                      targetKey: key,
                      originalRecord: item,
                      proposedRecord,
                      reason: `Latest chronological movement (${latestEvt.date}: ${latestEvt.type}) confirms return to "${targetActiveStatus}" while preserving complete movement history.`,
                      expectedRecordVersion: recordVersion,
                      relatedTransactionRef: latestEvt.id || key,
                      requiresExplicitAdminApproval: true as const,
                    },
                  }
                : {
                    investigationReason: isDuplicateNorm
                      ? 'Duplicate normalized serial keys detected; resolve duplicate ownership first.'
                      : hasPendingTrf
                      ? 'Serial is attached to an active pending transfer; resolve transfer state first.'
                      : 'Serial history contains duplicate event IDs or invalid location; investigate manually first.',
                  }),
            });
          }
        }
      }

      if (item.status === 'in_repair' && String(item.modelId || '').toLowerCase() !== 'repair') {
        pushItem({
          discrepancyType: 'status_mismatch',
          severity: 'warning',
          category,
          modelId: colId,
          modelName,
          serialNo: normSn,
          currentLocation: effectiveBranch,
          expectedLocation: effectiveBranch,
          currentStatus: `${item.status} (modelId: ${item.modelId})`,
          expectedStatus: 'in_repair (modelId: repair)',
          description: `Serial "${normSn}" has status "in_repair" but modelId is "${item.modelId}" instead of "repair".`,
          relatedTransactionRef: key,
          eventDate: item.inwardDate || null,
          investigationReason: 'Model reassignment between product and repair buckets requires manual review.',
        });
      } else if (item.status === 'service_standby' && String(item.modelId || '').toLowerCase() !== 'service') {
        pushItem({
          discrepancyType: 'status_mismatch',
          severity: 'warning',
          category,
          modelId: colId,
          modelName,
          serialNo: normSn,
          currentLocation: effectiveBranch,
          expectedLocation: effectiveBranch,
          currentStatus: `${item.status} (modelId: ${item.modelId})`,
          expectedStatus: 'service_standby (modelId: service)',
          description: `Serial "${normSn}" has status "service_standby" but modelId is "${item.modelId}" instead of "service".`,
          relatedTransactionRef: key,
          eventDate: item.inwardDate || null,
          investigationReason: 'Model reassignment between product and service buckets requires manual review.',
        });
      }
    }

    keysByNormalizedSerial.forEach((entries, normSn) => {
      if (entries.length > 1) {
        const branches = Array.from(
          new Set(entries.map((e) => resolveSerialBranchIdServer(e.item, category)))
        );
        const statuses = Array.from(new Set(entries.map((e) => e.item.status)));
        pushItem({
          discrepancyType: 'duplicate_serial',
          severity: 'critical',
          category,
          modelId: entries[0].item.modelId || 'unknown',
          modelName: entries[0].item.modelName || resolveModelLabel(entries[0].item.modelId, columns, category),
          serialNo: normSn,
          currentLocation: branches.join(', '),
          expectedLocation: branches[0] || null,
          currentStatus: statuses.join(', '),
          expectedStatus: 'single_master_record',
          description: `Normalized serial "${normSn}" appears ${entries.length} times under keys: ${entries.map((e) => e.key).join(', ')}.`,
          relatedTransactionRef: entries.map((e) => e.key).join(', '),
          eventDate: entries[0].item.inwardDate || null,
        });
      }
    });

    if (category === 'vehicle') {
      const checkVehiclePart = (
        label: string,
        map: Map<string, Array<{ key: string; item: BatterySerialItem }>>
      ) => {
        map.forEach((entries, token) => {
          if (entries.length <= 1) return;
          const uniqueKeys = new Set(entries.map((e) => (e.item.serialNo || e.key).trim().toUpperCase()));
          if (uniqueKeys.size <= 1) return;
          pushItem({
            discrepancyType: 'duplicate_serial',
            severity: 'critical',
            category: 'vehicle',
            modelId: entries[0].item.modelId || 'unknown',
            modelName: entries[0].item.modelName || 'Vehicle',
            serialNo: token,
            currentLocation: Array.from(new Set(entries.map((e) => e.item.branchId || DEFAULT_BRANCH_ID))).join(', '),
            expectedLocation: entries[0].item.branchId || DEFAULT_BRANCH_ID,
            currentStatus: 'active_duplicate',
            expectedStatus: 'unique_active_vehicle',
            description: `${label} "${token}" is actively assigned to ${uniqueKeys.size} different vehicles: ${Array.from(uniqueKeys).join(', ')}.`,
            relatedTransactionRef: Array.from(uniqueKeys).join(', '),
            eventDate: entries[0].item.inwardDate || null,
          });
        });
      };
      checkVehiclePart('Chassis No.', activeByChassis);
      checkVehiclePart('Motor No.', activeByMotor);
      checkVehiclePart('Controller No.', activeByController);
    }

    // 1C. Compare closing stock vs active serial count per (branchId, modelId) slot
    const allSlots = new Set<string>();
    closingByBranch.forEach((cols, bId) => {
      Object.keys(cols).forEach((colId) => allSlots.add(`${bId}::${colId}`));
    });
    activeBySlot.forEach((_, slot) => allSlots.add(slot));

    allSlots.forEach((slot) => {
      const [branchId, modelId] = slot.split('::');
      const rawClosing = Number(closingByBranch.get(branchId)?.[modelId] ?? 0);
      const closingQty = Math.max(0, rawClosing);
      const slotEntries = activeBySlot.get(slot) || [];
      const serialList = slotEntries.map((e) => e.normSn);
      const activeSerialCount = slotEntries.length;
      const modelName = resolveModelLabel(modelId, columns, category);
      const eventDate = latestDateByBranch.get(branchId) || null;

      if (rawClosing < 0) {
        slotSummary.push({
          category,
          branchId,
          modelId,
          modelName,
          closingQty: rawClosing,
          activeSerialCount,
          difference: activeSerialCount - rawClosing,
          status: 'negative_stock',
        });
        return;
      }

      if (activeSerialCount === closingQty) {
        if (activeSerialCount > 0 || closingQty > 0) {
          slotSummary.push({
            category,
            branchId,
            modelId,
            modelName,
            closingQty,
            activeSerialCount,
            difference: 0,
            status: 'matched',
          });
        }
        return;
      }

      if (activeSerialCount > closingQty) {
        const diff = activeSerialCount - closingQty;
        slotSummary.push({
          category,
          branchId,
          modelId,
          modelName,
          closingQty,
          activeSerialCount,
          difference: diff,
          status: 'excess_serials',
        });

        let proposed: ReconciliationProposedCorrection | undefined;
        let recordVersion: string | undefined;
        let investigationReason: string | undefined;
        if (closingQty === 0 && slotEntries.length === 1) {
          const single = slotEntries[0];
          const isDup = (normKeyCounts.get(single.normSn) || 0) > 1;
          const touchingTransfers = getTouchingTransfersForSerial(transfers, category, single.normSn);
          const touchingBoxes = getTouchingBoxesForSerial(chargerBoxes, category, single.normSn, single.item.boxId);
          const pendingTrf = hasPendingTransferForSerial(transfers, category, single.normSn);
          const hasBoxLink = touchingBoxes.length > 0;
          recordVersion = computeSerialRecordVersionServer({
            category,
            targetKey: single.key,
            item: single.item,
            slotClosingQty: closingQty,
            touchingTransfers,
            touchingBoxes,
          });
          if (!isDup && !pendingTrf && !hasBoxLink) {
            proposed = {
              action: 'remove_zero_stock_orphan_serial',
              targetKey: single.key,
              originalRecord: single.item,
              proposedRecord: null,
              reason: `Slot closing stock is strictly 0 with a single unreferenced active serial "${single.normSn}". Approving removes it from active stock while archiving its complete movement history in the reconciliation audit table.`,
              expectedRecordVersion: recordVersion,
              relatedTransactionRef: eventDate ? `${branchId}::${eventDate}` : single.key,
              requiresExplicitAdminApproval: true,
            };
          } else {
            investigationReason = isDup
              ? 'Serial has duplicate master keys; resolve duplicate ownership manually first.'
              : pendingTrf
              ? 'Serial is referenced by a pending branch transfer; resolve transfer before removal.'
              : 'Serial is linked to a charger box; inspect box integrity before removal.';
          }
        } else if (closingQty === 0 && slotEntries.length > 1) {
          investigationReason = `Multiple (${slotEntries.length}) active serials exist in a zero-stock slot; investigate manually before removing individual records.`;
        }

        pushItem({
          discrepancyType: closingQty === 0 ? 'orphan_serial' : 'stock_quantity_mismatch',
          severity: closingQty === 0 ? 'critical' : 'warning',
          category,
          modelId,
          modelName,
          serialNo: serialList[0] || null,
          currentLocation: branchId,
          expectedLocation: branchId,
          currentStatus: `${activeSerialCount} active serial(s)`,
          expectedStatus: `${closingQty} closing stock`,
          description:
            closingQty === 0
              ? `Found ${activeSerialCount} active serial(s) with 0 closing stock for "${modelName}" at "${branchId}".`
              : `Active serial count (${activeSerialCount}) exceeds closing stock (${closingQty}) by ${diff} for "${modelName}" at "${branchId}".`,
          relatedTransactionRef: eventDate ? `${branchId}::${eventDate}` : null,
          eventDate,
          closingQty,
          activeSerialCount,
          difference: diff,
          sampleSerials: serialList.slice(0, 10),
          recordVersion,
          actionability: proposed ? 'correctable' : 'investigation_only',
          ...(proposed ? { proposedCorrection: proposed } : {}),
          ...(investigationReason ? { investigationReason } : {}),
        });
      } else {
        const diff = closingQty - activeSerialCount;
        slotSummary.push({
          category,
          branchId,
          modelId,
          modelName,
          closingQty,
          activeSerialCount,
          difference: -diff,
          status: 'missing_serials',
        });
        pushItem({
          discrepancyType: 'missing_serial',
          severity: 'warning',
          category,
          modelId,
          modelName,
          serialNo: null,
          currentLocation: branchId,
          expectedLocation: branchId,
          currentStatus: `${activeSerialCount} active serial(s)`,
          expectedStatus: `${closingQty} closing stock`,
          description: `Closing stock (${closingQty}) exceeds active serial count (${activeSerialCount}) by ${diff} untracked unit(s) for "${modelName}" at "${branchId}".`,
          relatedTransactionRef: eventDate ? `${branchId}::${eventDate}` : null,
          eventDate,
          closingQty,
          activeSerialCount,
          difference: diff,
        });
      }
    });
  }

  // ---------------------------------------------------------------------
  // 2. Inter-Branch Transfer Integrity Checks (all investigation-only)
  // ---------------------------------------------------------------------
  const pendingTransfersByCatSerial = new Map<string, BranchTransfer[]>();
  const targetCatSet = new Set(targetCategories);

  for (const trf of transfers) {
    if (!trf || !Array.isArray(trf.items)) continue;
    const cat: StockCategoryId = VALID_RECONCILIATION_CATEGORIES.includes(trf.category as StockCategoryId)
      ? (trf.category as StockCategoryId)
      : 'battery';
    if (!targetCatSet.has(cat)) continue;

    const cols = columnsByCategory.get(cat) || [];
    const lookup = serialUpperLookupByCategory.get(cat) || new Map<string, BatterySerialItem>();

    const totalItems = trf.items.length;
    const resolvedItems = trf.items.filter((i) => i?.received || i?.discarded).length;
    const expectedStatus: BranchTransfer['status'] =
      totalItems > 0 && resolvedItems === totalItems
        ? 'received'
        : resolvedItems > 0
        ? 'partial'
        : 'pending';
    if (totalItems > 0 && trf.status !== expectedStatus) {
      pushItem({
        discrepancyType: 'inconsistent_transfer_state',
        severity: 'warning',
        category: cat,
        modelId: trf.items[0]?.modelId || 'transfer',
        modelName: trf.items[0]?.modelName || 'Transfer',
        serialNo: null,
        currentLocation: trf.fromBranchId,
        expectedLocation: trf.toBranchId,
        currentStatus: trf.status,
        expectedStatus,
        description: `Transfer "${trf.id}" has status "${trf.status}" but ${resolvedItems}/${totalItems} items are received/discarded (expected "${expectedStatus}").`,
        relatedTransactionRef: trf.id,
        eventDate: trf.date || null,
      });
    }

    for (const item of trf.items) {
      if (!item) continue;
      const serialTokens = Array.from(
        new Set(
          [
            ...(Array.isArray(item.serialNos) ? item.serialNos : []),
            ...((Array.isArray(item.serialDetails) ? item.serialDetails : []).map((d) => d?.serialNo || '')),
          ]
            .map((s) => String(s || '').trim().toUpperCase())
            .filter(Boolean)
        )
      );

      for (const sn of serialTokens) {
        const master = lookup.get(sn);
        if (!master) {
          pushItem({
            discrepancyType: 'missing_serial',
            severity: item.received ? 'warning' : 'critical',
            category: cat,
            modelId: item.modelId,
            modelName: item.modelName || resolveModelLabel(item.modelId, cols, cat),
            serialNo: sn,
            currentLocation: item.received ? trf.toBranchId : trf.fromBranchId,
            expectedLocation: trf.toBranchId,
            currentStatus: item.received ? 'received_missing_master' : 'pending_missing_master',
            expectedStatus: 'present_in_master',
            description: `Transfer "${trf.id}" references serial "${sn}" which is missing from ${cat} serial master records.`,
            relatedTransactionRef: trf.id,
            eventDate: trf.date || null,
          });
          continue;
        }

        const masterBranch = resolveSerialBranchIdServer(master, cat);

        if (!item.received && !item.discarded) {
          const pendKey = `${cat}::${sn}`;
          const pendList = pendingTransfersByCatSerial.get(pendKey) || [];
          pendList.push(trf);
          pendingTransfersByCatSerial.set(pendKey, pendList);

          if (master.status === 'dispatched') {
            pushItem({
              discrepancyType: 'inconsistent_transfer_state',
              severity: 'critical',
              category: cat,
              modelId: item.modelId,
              modelName: item.modelName || resolveModelLabel(item.modelId, cols, cat),
              serialNo: sn,
              currentLocation: masterBranch,
              expectedLocation: trf.fromBranchId,
              currentStatus: 'dispatched',
              expectedStatus: 'in_stock',
              description: `Pending transfer "${trf.id}" includes serial "${sn}", which is already marked "dispatched".`,
              relatedTransactionRef: trf.id,
              eventDate: trf.date || null,
            });
          } else if (masterBranch !== trf.fromBranchId && !isFactoryComponentCategory(cat)) {
            pushItem({
              discrepancyType: 'location_mismatch',
              severity: 'critical',
              category: cat,
              modelId: item.modelId,
              modelName: item.modelName || resolveModelLabel(item.modelId, cols, cat),
              serialNo: sn,
              currentLocation: masterBranch,
              expectedLocation: trf.fromBranchId,
              currentStatus: master.status,
              expectedStatus: 'in_stock',
              description: `Pending transfer "${trf.id}" dispatches serial "${sn}" from "${trf.fromBranchId}", but master record places it at "${masterBranch}".`,
              relatedTransactionRef: trf.id,
              eventDate: trf.date || null,
            });
          }
        } else if (item.received && !item.discarded && master.status !== 'dispatched' && masterBranch === trf.fromBranchId && !isFactoryComponentCategory(cat)) {
          const trfTs = Date.parse(item.receivedAt || trf.receivedAt || trf.createdAt || '') || 0;
          const hasNewerReturn = transfers.some((other) => {
            if (!other || other.id === trf.id || other.toBranchId !== trf.fromBranchId) return false;
            const otherCat: StockCategoryId = VALID_RECONCILIATION_CATEGORIES.includes(other.category as StockCategoryId)
              ? (other.category as StockCategoryId)
              : 'battery';
            if (otherCat !== cat) return false;
            return (other.items || []).some((oi) => {
              if (!oi?.received || oi.discarded) return false;
              const oTs = Date.parse(oi.receivedAt || other.receivedAt || other.createdAt || '') || 0;
              if (oTs <= trfTs) return false;
              return (oi.serialNos || []).some((os) => String(os || '').trim().toUpperCase() === sn);
            });
          });
          if (!hasNewerReturn) {
            pushItem({
              discrepancyType: 'location_mismatch',
              severity: 'critical',
              category: cat,
              modelId: item.modelId,
              modelName: item.modelName || resolveModelLabel(item.modelId, cols, cat),
              serialNo: sn,
              currentLocation: masterBranch,
              expectedLocation: trf.toBranchId,
              currentStatus: master.status,
              expectedStatus: `in_stock@${trf.toBranchId}`,
              description: `Serial "${sn}" was received at "${trf.toBranchId}" (transfer "${trf.id}") but remains active at source branch "${trf.fromBranchId}".`,
              relatedTransactionRef: trf.id,
              eventDate: trf.date || null,
            });
          }
        }
      }
    }
  }

  pendingTransfersByCatSerial.forEach((trfList, key) => {
    if (trfList.length <= 1) return;
    const [catRaw, sn] = key.split('::');
    const cat = catRaw as StockCategoryId;
    pushItem({
      discrepancyType: 'inconsistent_transfer_state',
      severity: 'critical',
      category: cat,
      modelId: trfList[0].items?.[0]?.modelId || 'transfer',
      modelName: trfList[0].items?.[0]?.modelName || 'Transfer',
      serialNo: sn,
      currentLocation: Array.from(new Set(trfList.map((t) => t.fromBranchId))).join(', '),
      expectedLocation: trfList[0].fromBranchId,
      currentStatus: `in_${trfList.length}_pending_transfers`,
      expectedStatus: 'single_pending_transfer',
      description: `Serial "${sn}" is simultaneously listed in ${trfList.length} pending transfers: ${trfList.map((t) => t.id).join(', ')}.`,
      relatedTransactionRef: trfList.map((t) => t.id).join(', '),
      eventDate: trfList[0].date || null,
    });
  });

  // ---------------------------------------------------------------------
  // 3. Charger Box Integrity Cross-Checks
  // ---------------------------------------------------------------------
  if (targetCatSet.has('charger')) {
    const chgLookup = serialUpperLookupByCategory.get('charger') || new Map<string, BatterySerialItem>();
    const chgCols = columnsByCategory.get('charger') || [];
    Object.values(chargerBoxes || {}).forEach((box) => {
      if (!box) return;
      if (box.status === 'in_transit') {
        const hasPendingTrf = transfers.some(
          (t) => t && t.boxId === box.id && t.status !== 'received'
        );
        if (!hasPendingTrf) {
          pushItem({
            discrepancyType: 'status_mismatch',
            severity: 'warning',
            category: 'charger',
            modelId: box.modelId,
            modelName: box.modelName || resolveModelLabel(box.modelId, chgCols, 'charger'),
            serialNo: box.boxCode,
            currentLocation: box.branchId,
            expectedLocation: box.destinationBranchId || box.branchId,
            currentStatus: 'in_transit',
            expectedStatus: 'full_or_transferred',
            description: `Charger box "${box.boxCode}" has status "in_transit" without any matching pending transfer.`,
            relatedTransactionRef: box.activeTransferId || box.id,
            eventDate: box.lastTransferDate || box.inwardDate || null,
            investigationReason: 'Charger box transit state requires verifying physical shipment and transfer logs.',
          });
        }
      }
      (box.serialNos || []).forEach((rawSn) => {
        const sn = String(rawSn || '').trim().toUpperCase();
        if (!sn) return;
        const master = chgLookup.get(sn);
        if (!master) {
          pushItem({
            discrepancyType: 'missing_serial',
            severity: 'warning',
            category: 'charger',
            modelId: box.modelId,
            modelName: box.modelName || resolveModelLabel(box.modelId, chgCols, 'charger'),
            serialNo: sn,
            currentLocation: box.branchId,
            expectedLocation: box.branchId,
            currentStatus: 'in_box_missing_master',
            expectedStatus: 'present_in_master',
            description: `Charger box "${box.boxCode}" lists serial "${sn}", which is missing from charger serial master records.`,
            relatedTransactionRef: box.id,
            eventDate: box.inwardDate || null,
          });
        } else if (master.boxId && master.boxId !== box.id) {
          pushItem({
            discrepancyType: 'duplicate_serial',
            severity: 'critical',
            category: 'charger',
            modelId: box.modelId,
            modelName: box.modelName || resolveModelLabel(box.modelId, chgCols, 'charger'),
            serialNo: sn,
            currentLocation: master.branchId || box.branchId,
            expectedLocation: box.branchId,
            currentStatus: `box:${master.boxId}`,
            expectedStatus: `box:${box.id}`,
            description: `Charger serial "${sn}" belongs to box "${box.boxCode}" (${box.id}) but master record links it to box "${master.boxId}".`,
            relatedTransactionRef: box.id,
            eventDate: box.inwardDate || null,
          });
        }
      });
    });
  }

  // ---------------------------------------------------------------------
  // 4. Manufacturing Log Cross-Checks
  // ---------------------------------------------------------------------
  if (targetCatSet.has('vehicle')) {
    const vehLookup = serialUpperLookupByCategory.get('vehicle') || new Map<string, BatterySerialItem>();
    Object.values(manufacturingLogs || {}).forEach((mfg) => {
      if (!mfg || !mfg.vehicleSerialNo) return;
      const vsn = mfg.vehicleSerialNo.trim().toUpperCase();
      if (!vehLookup.has(vsn)) {
        pushItem({
          discrepancyType: 'missing_serial',
          severity: 'warning',
          category: 'vehicle',
          modelId: mfg.modelId,
          modelName: mfg.modelName || mfg.modelId,
          serialNo: vsn,
          currentLocation: mfg.branchId || FACTORY_BRANCH_ID,
          expectedLocation: mfg.branchId || FACTORY_BRANCH_ID,
          currentStatus: 'mfg_logged_missing_master',
          expectedStatus: 'present_in_master',
          description: `Manufacturing log "${mfg.id}" created vehicle "${vsn}", which is missing from vehicle serial master records.`,
          relatedTransactionRef: mfg.id,
          eventDate: mfg.date || null,
        });
      }
    });
  }

  // Compute deterministic snapshotVersion across all authoritative inputs
  const snapshotVersion = computeCanonicalHash(snapshotInputs);

  // Cache report snapshot server-side for stale-report & individual-approval verification
  const itemsById = new Map<string, ReconciliationReportItem>();
  for (const item of discrepancies) {
    itemsById.set(item.id, item);
  }
  storeCachedReconciliationReport({
    reportId,
    generatedAt: detectedAt,
    snapshotVersion,
    categories: targetCategories,
    branchId: branchFilter || undefined,
    itemsById,
  });

  // ---------------------------------------------------------------------
  // 5. Apply Report Filters
  // ---------------------------------------------------------------------
  const filteredDiscrepancies = discrepancies.filter((item) => {
    if (branchFilter) {
      const curMatch = (item.currentLocation || '').includes(branchFilter);
      const expMatch = (item.expectedLocation || '').includes(branchFilter);
      if (!curMatch && !expMatch) return false;
    }
    if (modelFilter) {
      const hay = `${item.modelId} ${item.modelName} ${item.serialNo || ''}`.toLowerCase();
      if (!hay.includes(modelFilter)) return false;
    }
    if (typeFilter !== 'all' && item.discrepancyType !== typeFilter) {
      return false;
    }
    if (statusFilter) {
      const hay = `${item.currentStatus || ''} ${item.expectedStatus || ''}`.toLowerCase();
      if (!hay.includes(statusFilter)) return false;
    }
    if (fromIso || toIso) {
      const itemIso = item.eventDate ? toIsoDateServer(item.eventDate) : '';
      if (!itemIso || !/^\d{4}-\d{2}-\d{2}$/.test(itemIso)) return false;
      if (fromIso && itemIso < fromIso) return false;
      if (toIso && itemIso > toIso) return false;
    }
    return true;
  });

  const filteredSlots = slotSummary.filter((s) => {
    if (branchFilter && s.branchId !== branchFilter) return false;
    if (modelFilter && !`${s.modelId} ${s.modelName}`.toLowerCase().includes(modelFilter)) return false;
    return true;
  });

  const countByType = (t: ReconciliationDiscrepancyType) =>
    filteredDiscrepancies.filter((d) => d.discrepancyType === t).length;
  const matchedSlots = filteredSlots.filter((s) => s.status === 'matched').length;
  const correctableCount = filteredDiscrepancies.filter((d) => d.actionability === 'correctable').length;
  const investigationOnlyCount = filteredDiscrepancies.filter((d) => d.actionability !== 'correctable').length;

  return {
    dryRun: true,
    reportId,
    snapshotVersion,
    status: 'complete',
    generatedAt: detectedAt,
    appliedFilters: {
      categories: targetCategories,
      branchId: branchFilter || undefined,
      modelId: options?.modelId?.trim() || undefined,
      discrepancyType: typeFilter,
      status: options?.status?.trim() || undefined,
      dateFrom: options?.dateFrom?.trim() || undefined,
      dateTo: options?.dateTo?.trim() || undefined,
    },
    summary: {
      totalRecordsChecked,
      totalDiscrepancies: filteredDiscrepancies.length,
      duplicateSerials: countByType('duplicate_serial'),
      missingSerials: countByType('missing_serial'),
      orphanSerials: countByType('orphan_serial'),
      negativeStock: countByType('negative_stock'),
      invalidLocations: countByType('invalid_location'),
      duplicateMovements: countByType('duplicate_movement'),
      inconsistentTransferStates: countByType('inconsistent_transfer_state'),
      locationMismatches: countByType('location_mismatch'),
      statusMismatches: countByType('status_mismatch'),
      stockQuantityMismatches: countByType('stock_quantity_mismatch'),
      successfullyReconciled:
        typeof options?.reconciledCountOverride === 'number'
          ? options.reconciledCountOverride
          : matchedSlots,
      matchedSlots,
      criticalCount: filteredDiscrepancies.filter((d) => d.severity === 'critical').length,
      warningCount: filteredDiscrepancies.filter((d) => d.severity === 'warning').length,
      correctableCount,
      investigationOnlyCount,
    },
    discrepancies: filteredDiscrepancies,
    slotSummary: filteredSlots,
  };
}

export async function approveAndApplyReconciliationCorrection(options: {
  reportId: string;
  discrepancyId: string;
  action: string;
  expectedRecordVersion: string;
  expectedSnapshotVersion?: string;
  confirmedByAdmin: boolean;
  adminUserId: string;
  approvedAt?: string;
  reason?: string;
}): Promise<{
  correctionAudit: ReconciliationCorrectionAuditRecord;
  reportId: string;
  discrepancyId: string;
  category: StockCategoryId;
  serialNo: string | null;
  updatedItem: BatterySerialItem | null;
  removedSerialNo: string | null;
  persistedToRemote: boolean;
}> {
  if (!options.adminUserId || !options.adminUserId.trim()) {
    throw new ReconciliationValidationError('Authenticated admin user ID is required to approve corrections.');
  }
  if (options.confirmedByAdmin !== true) {
    throw new ReconciliationValidationError('Explicit admin confirmation (confirmedByAdmin: true) is required.');
  }
  const reportId = String(options.reportId || '').trim();
  const discrepancyId = String(options.discrepancyId || '').trim();
  const action = String(options.action || '').trim() as ReconciliationCorrectionAction;
  const expectedRecordVersion = String(options.expectedRecordVersion || '').trim();
  const expectedSnapshotVersion = options.expectedSnapshotVersion
    ? String(options.expectedSnapshotVersion).trim()
    : undefined;

  if (!reportId || !discrepancyId || !expectedRecordVersion) {
    throw new ReconciliationValidationError(
      'reportId, discrepancyId, and expectedRecordVersion are required.'
    );
  }
  if (!ALLOWED_SAFE_CORRECTION_ACTIONS.has(action)) {
    throw new ReconciliationValidationError(
      `Correction action "${action || 'unknown'}" is not supported. Investigation-only or ambiguous discrepancies cannot be automatically corrected.`
    );
  }

  const cachedReport = getCachedReconciliationReport(reportId);
  if (!cachedReport) {
    throw new ReconciliationStaleReportError(
      `Reconciliation report "${reportId}" was not found or has expired. Generate a fresh reconciliation report before retrying.`
    );
  }
  if (expectedSnapshotVersion && cachedReport.snapshotVersion !== expectedSnapshotVersion) {
    throw new ReconciliationStaleReportError(
      'Reconciliation snapshot version does not match the report. Generate a fresh reconciliation report before retrying.'
    );
  }

  const targetItem = cachedReport.itemsById.get(discrepancyId);
  if (!targetItem) {
    throw new ReconciliationValidationError(
      `Discrepancy "${discrepancyId}" does not exist in reconciliation report "${reportId}".`
    );
  }
  if (targetItem.actionability !== 'correctable' || !targetItem.proposedCorrection) {
    throw new ReconciliationValidationError(
      targetItem.investigationReason ||
        `Discrepancy "${discrepancyId}" (${targetItem.discrepancyType}) is investigation-only and cannot be automatically corrected.`
    );
  }
  const proposed = targetItem.proposedCorrection;
  if (proposed.action !== action) {
    throw new ReconciliationValidationError(
      `Requested action "${action}" does not match the approved proposed correction "${proposed.action}".`
    );
  }
  if (proposed.expectedRecordVersion !== expectedRecordVersion) {
    throw new ReconciliationStaleReportError(
      'Expected record version does not match the reconciliation report. Generate a fresh report before retrying.'
    );
  }

  const category = targetItem.category;
  const catLocks = getCategoryLockKeysForReconciliation(category);
  const normSerial = String(targetItem.serialNo || proposed.targetKey || '').trim().toUpperCase();
  const lockKeys = [
    'meta:branch_transfers',
    ...(category === 'charger' ? ['atomic:charger_box_store'] : []),
    catLocks.ledgerLockKey,
    catLocks.serialLockKey,
    `reconcile:target:${category}:${normSerial}`,
  ];

  const approvedAt =
    options.approvedAt && !Number.isNaN(Date.parse(options.approvedAt))
      ? new Date(options.approvedAt).toISOString()
      : new Date().toISOString();

  return withOrderedDbKeyLocks(lockKeys, async () => {
    await assertRemoteDbReadyIfConfigured();

    // 1. Duplicate correction prevention (persisted per reportId + discrepancyId)
    const alreadyApplied = await checkDuplicateCorrectionAuditExists(reportId, discrepancyId);
    if (alreadyApplied) {
      throw new ReconciliationConflictError(
        `Discrepancy "${discrepancyId}" from report "${reportId}" has already been corrected.`
      );
    }

    // 2. Re-read authoritative affected records strictly inside the lock
    const failedSources: ReconciliationSourceError[] = [];
    const [ledgersRes, columnsRes, serialsRes, transfersRes, boxesRes] = await Promise.all([
      runMandatoryReconRead(`${category}_ledgers`, failedSources, () =>
        readCategoryLedgersStrictForReconciliation(category)
      ),
      runMandatoryReconRead(`${category}_columns`, failedSources, () =>
        readCategoryColumnsStrictForReconciliation(category)
      ),
      runMandatoryReconRead(`${category}_serials`, failedSources, () =>
        readCategorySerialsStrictForReconciliation(category)
      ),
      runMandatoryReconRead('branch_transfers', failedSources, () =>
        readBranchTransfersStrictForReconciliation()
      ),
      runMandatoryReconRead('charger_boxes', failedSources, () =>
        readChargerBoxesStrictForReconciliation()
      ),
    ]);
    if (failedSources.length > 0 || !ledgersRes.ok || !columnsRes.ok || !serialsRes.ok || !transfersRes.ok || !boxesRes.ok) {
      throw new ReconciliationReadError(failedSources);
    }

    const ledgersMap = ledgersRes.value;
    const columns = columnsRes.value;
    const serialsMap = serialsRes.value;
    const transfers = transfersRes.value;
    const chargerBoxes = boxesRes.value;

    const currentItem = serialsMap[proposed.targetKey] || null;
    if (!currentItem) {
      throw new ReconciliationStaleReportError(
        `Target serial "${proposed.targetKey}" no longer exists. Generate a fresh reconciliation report.`
      );
    }

    // Recompute current closing stock & record version strictly from live state
    const closingByBranch = computeLatestClosingStockByBranchServer(
      ledgersMap,
      columns,
      category === 'battery'
    );
    const effectiveBranch = resolveSerialBranchIdServer(currentItem, category);
    const colId = resolveSerialModelColumnForCapacity(currentItem, columns, category);
    const currentClosingQty = Number(closingByBranch.get(effectiveBranch)?.[colId] ?? 0);
    const touchingTransfers = getTouchingTransfersForSerial(transfers, category, normSerial);
    const touchingBoxes = getTouchingBoxesForSerial(chargerBoxes, category, normSerial, currentItem.boxId);

    const liveRecordVersion = computeSerialRecordVersionServer({
      category,
      targetKey: proposed.targetKey,
      item: currentItem,
      slotClosingQty: currentClosingQty,
      touchingTransfers,
      touchingBoxes,
    });

    if (liveRecordVersion !== expectedRecordVersion) {
      throw new ReconciliationStaleReportError(
        `Inventory record for "${normSerial}" has changed since report "${reportId}" was generated. Refresh and generate a fresh reconciliation report before retrying.`
      );
    }

    // 3. Revalidate safety preconditions right before mutation
    const normMatches = Object.entries(serialsMap).filter(
      ([k, v]) => v && String(v.serialNo || k || '').trim().toUpperCase() === normSerial
    );
    if (normMatches.length > 1) {
      throw new ReconciliationValidationError(
        `Serial "${normSerial}" now has duplicate master keys; manual investigation is required.`
      );
    }
    if (hasPendingTransferForSerial(transfers, category, normSerial)) {
      throw new ReconciliationValidationError(
        `Serial "${normSerial}" is referenced by an active pending transfer; manual investigation is required.`
      );
    }

    let nextItem: BatterySerialItem | null = null;
    let removedSerialNo: string | null = null;
    let correctedValues: Record<string, any> = {};

    if (action === 'heal_serial_status_to_dispatched') {
      if (!Array.isArray(currentItem.history) || currentItem.history.length === 0) {
        throw new ReconciliationValidationError('Serial history is empty; cannot infer dispatched status.');
      }
      const sorted = sortSerialHistoryChronologically(currentItem.history);
      const latestEvt = sorted[sorted.length - 1];
      if (!latestEvt || (latestEvt.type !== 'out' && latestEvt.type !== 'repair_out')) {
        throw new ReconciliationStaleReportError('Serial history no longer ends with an outward event.');
      }
      nextItem = {
        ...currentItem,
        status: 'dispatched',
        outwardDate: currentItem.outwardDate || latestEvt.date,
        outwardCause: currentItem.outwardCause || latestEvt.cause,
        outwardPartner: currentItem.outwardPartner || latestEvt.partner || latestEvt.vehicleOrLocation,
        outwardBy: currentItem.outwardBy || latestEvt.performedBy,
      };
      correctedValues = { serial: nextItem, targetKey: proposed.targetKey };
    } else if (action === 'heal_serial_status_to_active') {
      if (!Array.isArray(currentItem.history) || currentItem.history.length === 0) {
        throw new ReconciliationValidationError('Serial history is empty; cannot infer active status.');
      }
      const sorted = sortSerialHistoryChronologically(currentItem.history);
      const latestEvt = sorted[sorted.length - 1];
      if (
        !latestEvt ||
        (latestEvt.type !== 'in' && latestEvt.type !== 'repair_in' && latestEvt.type !== 'service')
      ) {
        throw new ReconciliationStaleReportError('Serial history no longer ends with an inward event.');
      }
      const targetActiveStatus: BatterySerialItem['status'] =
        latestEvt.type === 'repair_in'
          ? 'in_repair'
          : latestEvt.type === 'service'
          ? 'service_standby'
          : 'in_stock';
      nextItem = { ...currentItem, status: targetActiveStatus };
      correctedValues = { serial: nextItem, targetKey: proposed.targetKey };
    } else if (action === 'remove_zero_stock_orphan_serial') {
      if (currentClosingQty !== 0) {
        throw new ReconciliationStaleReportError(
          `Slot closing stock is now ${currentClosingQty} instead of 0. Generate a fresh report.`
        );
      }
      if (touchingBoxes.length > 0) {
        throw new ReconciliationValidationError(
          `Serial "${normSerial}" is linked to a charger box and cannot be removed automatically.`
        );
      }
      removedSerialNo = currentItem.serialNo || proposed.targetKey;
      correctedValues = {
        removedActiveKey: proposed.targetKey,
        removedSerialNo,
        historyArchivedInAudit: true,
      };
    }

    const correctedAt = new Date().toISOString();
    const correctionAudit: ReconciliationCorrectionAuditRecord = {
      correctionId: `cor_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`,
      reportId,
      discrepancyId,
      category,
      modelId: targetItem.modelId,
      modelName: targetItem.modelName,
      serialNo: currentItem.serialNo || normSerial || null,
      action,
      originalValues: {
        serial: currentItem,
        targetKey: proposed.targetKey,
        slotClosingQty: currentClosingQty,
      },
      correctedValues,
      adminUserId: options.adminUserId.trim(),
      approvedAt,
      correctedAt,
      reason: String(options.reason || proposed.reason).trim(),
      relatedTransactionRef: proposed.relatedTransactionRef || targetItem.relatedTransactionRef || null,
      snapshotVersion: cachedReport.snapshotVersion,
    };

    if (reconciliationTestAdapters.beforeApplyWrite) {
      await reconciliationTestAdapters.beforeApplyWrite({
        reportId,
        discrepancyId,
        category,
        serialNo: correctionAudit.serialNo,
      });
    }

    let persistedToRemote = false;
    const nextSerialsMap =
      category !== 'battery'
        ? (() => {
            const copy = { ...serialsMap };
            if (nextItem) {
              copy[proposed.targetKey] = nextItem;
            } else {
              delete copy[proposed.targetKey];
            }
            return copy;
          })()
        : null;

    // 4. Persist correction + strict audit with strongest available atomicity
    if (isPostgresConnected && pgPool) {
      // Runs inside active BEGIN...COMMIT transaction opened by withOrderedDbKeyLocks!
      try {
        const activeCtx = pgTxStorage.getStore();
        if (activeCtx) {
          await ensurePgSharedMaintenanceLock(activeCtx.client, activeCtx, proposed.targetKey);
        }

        if (category === 'battery') {
          if (nextItem) {
            const updRes = await pgQueryWithRetry(
              `UPDATE battery_serials
               SET data = $2::jsonb, updated_at = $3
               WHERE serial_no = $1
                 AND data IS NOT DISTINCT FROM $4::jsonb`,
              [proposed.targetKey, JSON.stringify(nextItem), correctedAt, JSON.stringify(currentItem)]
            );
            if ((updRes.rowCount || 0) < 1) {
              throw new ConcurrentWriteConflictError(
                proposed.targetKey,
                `Inventory serial "${proposed.targetKey}" was modified concurrently. Refresh and retry.`
              );
            }
          } else {
            const delRes = await pgQueryWithRetry(
              `DELETE FROM battery_serials
               WHERE serial_no = $1
                 AND data IS NOT DISTINCT FROM $2::jsonb`,
              [proposed.targetKey, JSON.stringify(currentItem)]
            );
            if ((delRes.rowCount || 0) < 1) {
              throw new ConcurrentWriteConflictError(
                proposed.targetKey,
                `Inventory serial "${proposed.targetKey}" was modified concurrently before deletion. Refresh and retry.`
              );
            }
          }
        } else if (catLocks.serialMetaKey && nextSerialsMap) {
          const metaUpdRes = await pgQueryWithRetry(
            `UPDATE battery_metadata
             SET data = $2::jsonb, updated_at = $3
             WHERE key = $1
               AND data IS NOT DISTINCT FROM $4::jsonb`,
            [catLocks.serialMetaKey, JSON.stringify(nextSerialsMap), correctedAt, JSON.stringify(serialsMap)]
          );
          if ((metaUpdRes.rowCount || 0) < 1) {
            throw new ConcurrentWriteConflictError(
              catLocks.serialMetaKey,
              `Metadata map "${catLocks.serialMetaKey}" was modified concurrently. Refresh and retry.`
            );
          }
        }

        await insertRemoteReconciliationAuditStrict(correctionAudit);

        if (removedSerialNo) {
          const tombstoneKey =
            category === 'vehicle' || isFactoryComponentCategory(category)
              ? removedSerialNo.trim().toUpperCase()
              : removedSerialNo;
          await recordSyncTombstone(
            getSerialTombstoneEntityType(category),
            tombstoneKey,
            effectiveBranch || undefined,
            category,
            { strictErrors: true, deferInMemory: true, strictTableOnly: true }
          );
        }

        if (reconciliationTestAdapters.afterCorrectionMutation) {
          await reconciliationTestAdapters.afterCorrectionMutation({ reportId, discrepancyId });
        }

        persistedToRemote = true;
        lastVerifiedAt = new Date().toISOString();
        supabaseLastError = '';
      } catch (pgErr: any) {
        maybeRethrowPgConflictError(pgErr, proposed.targetKey);
        throw pgErr;
      }
    } else if (isSupabaseReady && supabaseClient) {
      const sb = supabaseClient;
      const dupCheck = await checkDuplicateCorrectionAuditExists(reportId, discrepancyId);
      if (dupCheck) {
        throw new ReconciliationConflictError(
          `Discrepancy "${discrepancyId}" from report "${reportId}" has already been corrected.`
        );
      }

      const injectedAuditFail = reconciliationTestAdapters.failAuditPersist;
      if (injectedAuditFail) {
        const err =
          typeof injectedAuditFail === 'function'
            ? injectedAuditFail(correctionAudit)
            : new Error('Simulated Supabase reconciliation audit persistence failure');
        if (err) {
          throw new ReconciliationAuditError(err.message || 'Audit persistence failed');
        }
      }

      if (typeof (sb as any).rpc !== 'function') {
        throw new ReconciliationAuditError(
          'Atomic individual reconciliation RPC (rpc_apply_individual_reconciliation_correction) is unavailable on this client. Apply migration 20261227030000_atomic_maintenance_and_individual_reconciliation_rpc.sql and upgrade Supabase client before applying individual reconciliation.'
        );
      }

      const tombstoneKey = removedSerialNo
        ? category === 'vehicle' || isFactoryComponentCategory(category)
          ? removedSerialNo.trim().toUpperCase()
          : removedSerialNo
        : null;

      const individualPayload = {
        category,
        targetKey: proposed.targetKey,
        metaKey: catLocks.serialMetaKey || null,
        operation: category === 'battery' ? (nextItem ? 'update' : 'delete') : 'update',
        expectedData:
          category === 'battery' ? deepCloneJson(currentItem) : deepCloneJson(serialsMap),
        newData:
          category === 'battery'
            ? nextItem
              ? deepCloneJson(nextItem)
              : null
            : deepCloneJson(nextSerialsMap),
        auditRecord: correctionAudit,
        tombstone: tombstoneKey
          ? {
              entityType: getSerialTombstoneEntityType(category),
              entityKey: tombstoneKey,
              branchId: effectiveBranch || undefined,
              category,
              deletedAt: correctedAt,
            }
          : null,
        lockKeys,
      };

      if (process.env.NODE_ENV !== 'production' && reconciliationTestAdapters.beforeRpcApply) {
        await reconciliationTestAdapters.beforeRpcApply(individualPayload);
      }

      const { data: rpcData, error: rpcErr } = await (sb as any).rpc(
        'rpc_apply_individual_reconciliation_correction',
        { p_payload: individualPayload }
      );
      if (rpcErr) {
        const code = String(rpcErr.code || '');
        const msg = String(rpcErr.message || '');
        const detail = String(rpcErr.details || rpcErr.detail || '');
        if (
          code === '42883' ||
          code === 'PGRST202' ||
          /could not find the function|function .*rpc_apply_individual_reconciliation_correction.* does not exist/i.test(msg)
        ) {
          throw new ReconciliationAuditError(
            'Atomic individual reconciliation RPC (rpc_apply_individual_reconciliation_correction) is missing. Apply migration 20261227030000_atomic_maintenance_and_individual_reconciliation_rpc.sql before applying corrections.'
          );
        }
        if (code === '23505' || /DUPLICATE_RECONCILIATION_CORRECTION/i.test(detail)) {
          throw new ReconciliationConflictError(
            `Discrepancy "${discrepancyId}" from report "${reportId}" has already been corrected.`
          );
        }
        if (
          code === '40001' ||
          /CONFLICT_STALE_DATA|CONFLICT_CONCURRENT_INSERT|MAINTENANCE_LOCK_ACTIVE/i.test(detail + msg)
        ) {
          throw new ConcurrentWriteConflictError(
            proposed.targetKey,
            'Individual reconciliation conflict or maintenance lock active. Refresh and retry.'
          );
        }
        if (code === '42P01' || code === 'PGRST205') {
          throw new ReconciliationAuditError(
            'Required reconciliation database table is missing. Ensure all Supabase migrations are applied before retrying.'
          );
        }
        throw new ReconciliationAuditError(
          sanitizeDbErrorMessage(rpcErr) ||
            'Atomic individual reconciliation transaction failed and rolled back cleanly in PostgreSQL.'
        );
      }
      if (!rpcData || rpcData.ok !== true) {
        throw new ReconciliationAuditError(
          'Individual reconciliation RPC did not confirm commit. Refusing to report success.'
        );
      }

      if (tombstoneKey) {
        memoryTombstones.unshift({
          id: Number((rpcData as any).tombstoneId) || nextLocalTombstoneId++,
          entityType: getSerialTombstoneEntityType(category),
          entityKey: tombstoneKey,
          branchId: effectiveBranch || undefined,
          category,
          deletedAt: correctedAt,
        });
        if (memoryTombstones.length > MAX_TOMBSTONES) {
          memoryTombstones = memoryTombstones.slice(0, MAX_TOMBSTONES);
        }
        setTombstonesTracked(memoryTombstones.length);
      }

      if (reconciliationTestAdapters.afterCorrectionMutation) {
        await reconciliationTestAdapters.afterCorrectionMutation({ reportId, discrepancyId });
      }

      persistedToRemote = true;
      lastVerifiedAt = new Date().toISOString();
      supabaseLastError = '';
    } else {
      if (isStrictRemoteRequired()) {
        throw new RemoteDbUnavailableError('Remote database is disconnected.');
      }

      // Local JSON mode: single atomic temp-file + fsync + rename combining data update + audit record
      const localState = readLocalFileStrictForReconciliation();
      const targetMap = {
        ...((localState[catLocks.localSerialsField] as Record<string, BatterySerialItem>) || {}),
      };
      if (nextItem) {
        targetMap[proposed.targetKey] = nextItem;
      } else {
        delete targetMap[proposed.targetKey];
      }
      localState[catLocks.localSerialsField] = targetMap;

      const existingAudits = Array.isArray(localState.reconciliationCorrectionAudits)
        ? localState.reconciliationCorrectionAudits
        : [];
      if (existingAudits.some((a) => a && a.reportId === reportId && a.discrepancyId === discrepancyId)) {
        throw new ReconciliationConflictError(
          `Discrepancy "${discrepancyId}" from report "${reportId}" has already been corrected.`
        );
      }

      // Test hook for audit failure simulation (throws BEFORE writing to disk so file stays untouched)
      const injectedFail = reconciliationTestAdapters.failAuditPersist;
      if (injectedFail) {
        const err =
          typeof injectedFail === 'function'
            ? injectedFail(correctionAudit)
            : new Error('Simulated local reconciliation audit persistence failure');
        if (err) {
          throw new ReconciliationAuditError(err.message || 'Audit persistence failed');
        }
      }

      // Never truncate reconciliationCorrectionAudits!
      localState.reconciliationCorrectionAudits = [correctionAudit, ...existingAudits];

      let localPendingTombstone: SyncTombstoneEntry | null = null;
      if (removedSerialNo) {
        const tombstoneKey =
          category === 'vehicle' || isFactoryComponentCategory(category)
            ? removedSerialNo.trim().toUpperCase()
            : removedSerialNo;
        localPendingTombstone = {
          id: nextLocalTombstoneId++,
          entityType: getSerialTombstoneEntityType(category),
          entityKey: tombstoneKey,
          branchId: effectiveBranch || undefined,
          category,
          deletedAt: correctedAt,
        };
        if (process.env.NODE_ENV !== 'production' && reconciliationTestAdapters.failTombstonePersist) {
          const injected = reconciliationTestAdapters.failTombstonePersist;
          const tErr =
            typeof injected === 'function'
              ? injected(localPendingTombstone, 0)
              : new Error('Simulated local reconciliation tombstone persistence failure');
          if (tErr) {
            throw new ReconciliationAuditError(tErr.message || 'Tombstone persistence failed');
          }
        }
        const existingTombstones = Array.isArray((localState as any).syncTombstones)
          ? (localState as any).syncTombstones
          : [];
        (localState as any).syncTombstones = [localPendingTombstone, ...existingTombstones].slice(
          0,
          MAX_TOMBSTONES
        );
      }

      writeJsonFileAtomically(getActiveDataFile(), JSON.stringify(localState, null, 2));

      if (localPendingTombstone) {
        memoryTombstones.unshift(localPendingTombstone);
        if (memoryTombstones.length > MAX_TOMBSTONES) {
          memoryTombstones = memoryTombstones.slice(0, MAX_TOMBSTONES);
        }
        setTombstonesTracked(memoryTombstones.length);
      }
    }

    return {
      correctionAudit,
      reportId,
      discrepancyId,
      category,
      serialNo: correctionAudit.serialNo,
      updatedItem: nextItem,
      removedSerialNo,
      persistedToRemote,
    };
  });
}

function getBulkReconciliationLockKeys(
  categories: StockCategoryId[],
  includePurge: boolean
): string[] {
  const keys = new Set<string>();
  keys.add('reconciliation:bulk');
  for (const category of categories) {
    const locks = getCategoryLockKeysForReconciliation(category);
    keys.add(locks.serialLockKey);
    if (includePurge) {
      keys.add(locks.ledgerLockKey);
    }
  }
  if (includePurge) {
    keys.add('meta:branch_transfers');
  }
  return Array.from(keys);
}

async function readSupabaseMetadataEntryStrict(
  key: string
): Promise<{ exists: boolean; data: any }> {
  if (!supabaseClient) {
    throw new Error('Supabase client unavailable');
  }
  const { data, error } = await supabaseClient
    .from('battery_metadata')
    .select('key, data')
    .eq('key', key)
    .maybeSingle();
  if (error) {
    throw error;
  }
  if (!data) {
    return { exists: false, data: null };
  }
  return { exists: true, data: deepCloneJson(data.data) };
}

function deepCloneJson<T>(value: T): T {
  if (value === undefined || value === null) return value;
  return JSON.parse(JSON.stringify(value));
}

export async function restoreAndVerifySupabaseIndividualSerial(params: {
  category: StockCategoryId;
  targetKey: string;
  metaKey?: string;
  wasDelete: boolean;
  originalSerial: BatterySerialItem;
  expectedPostMutationSerial?: BatterySerialItem | null;
  previousSerialsSnapshot: Record<string, BatterySerialItem>;
  expectedPostMutationSnapshot?: Record<string, BatterySerialItem>;
  auditRecord: ReconciliationCorrectionAuditRecord;
  auditErr: unknown;
}): Promise<void> {
  const {
    category,
    targetKey,
    metaKey,
    wasDelete,
    originalSerial,
    expectedPostMutationSerial,
    previousSerialsSnapshot,
    expectedPostMutationSnapshot,
    auditRecord,
    auditErr,
  } = params;

  const failedSteps: string[] = [];
  const recoverySnapshot: Record<string, any> =
    category === 'battery'
      ? {
          storage: 'supabase',
          table: 'battery_serials',
          targetKey,
          originalSerial: deepCloneJson(originalSerial),
        }
      : {
          storage: 'supabase',
          table: 'battery_metadata',
          metaKey,
          targetKey,
          originalSerial: deepCloneJson(originalSerial),
          previousSerialsSnapshot: deepCloneJson(previousSerialsSnapshot),
        };

  if (!supabaseClient) {
    failedSteps.push('Supabase client became unavailable during rollback');
  } else if (typeof (supabaseClient as any).rpc !== 'function') {
    failedSteps.push(
      'Conditional Supabase write RPC is unavailable for rollback restoration (fail closed).'
    );
  } else if (category === 'battery') {
    // Guard against overwriting unrelated concurrent modifications via DB-enforced conditional RPC
    const { data: currentRow, error: preReadErr } = await supabaseClient
      .from('battery_serials')
      .select('serial_no, data')
      .eq('serial_no', targetKey)
      .maybeSingle();

    if (preReadErr) {
      failedSteps.push(
        `battery_serials rollback concurrency check failed: ${sanitizeDbErrorMessage(preReadErr) || 'unknown error'}`
      );
    } else if (wasDelete) {
      if (currentRow) {
        failedSteps.push(
          `battery_serials rollback refused: serial "${targetKey}" was concurrently re-created by another writer`
        );
      } else {
        try {
          await callSupabaseConditionalWriteRpc(
            'rpc_conditional_write_battery_serial',
            {
              p_serial_no: targetKey,
              p_expected_exists: false,
              p_expected_data: null,
              p_data: deepCloneJson(originalSerial),
            },
            `battery_serials:${targetKey}`
          );
        } catch (restoreErr: any) {
          failedSteps.push(
            `battery_serials restore upsert failed: ${sanitizeDbErrorMessage(restoreErr) || restoreErr?.message || 'unknown error'}`
          );
        }
      }
    } else {
      if (
        expectedPostMutationSerial &&
        (!currentRow ||
          computeCanonicalHash(currentRow.data) !== computeCanonicalHash(expectedPostMutationSerial))
      ) {
        failedSteps.push(
          `battery_serials rollback refused: serial "${targetKey}" was concurrently modified by another writer`
        );
      } else {
        const expectedData = expectedPostMutationSerial
          ? deepCloneJson(expectedPostMutationSerial)
          : currentRow
          ? deepCloneJson(currentRow.data)
          : null;
        try {
          await callSupabaseConditionalWriteRpc(
            'rpc_conditional_write_battery_serial',
            {
              p_serial_no: targetKey,
              p_expected_exists: true,
              p_expected_data: expectedData,
              p_data: deepCloneJson(originalSerial),
            },
            `battery_serials:${targetKey}`
          );
        } catch (restoreErr: any) {
          failedSteps.push(
            `battery_serials restore update failed: ${sanitizeDbErrorMessage(restoreErr) || restoreErr?.message || 'unknown error'}`
          );
        }
      }
    }

    if (failedSteps.length === 0) {
      // Verify exact restoration by re-reading from Supabase
      const { data: verifyRow, error: verifyErr } = await supabaseClient
        .from('battery_serials')
        .select('serial_no, data')
        .eq('serial_no', targetKey)
        .maybeSingle();
      if (verifyErr) {
        failedSteps.push(
          `battery_serials rollback verification read failed: ${sanitizeDbErrorMessage(verifyErr) || 'unknown error'}`
        );
      } else if (!verifyRow) {
        failedSteps.push(`battery_serials rollback verification failed: row "${targetKey}" not found after restore`);
      } else if (computeCanonicalHash(verifyRow.data) !== computeCanonicalHash(originalSerial)) {
        failedSteps.push(`battery_serials rollback verification failed: restored data for "${targetKey}" does not match original snapshot`);
      }
    }
  } else {
    // Guard against overwriting unrelated concurrent entries inside the metadata JSON blob via DB-enforced conditional RPC
    const { data: currentMeta, error: preMetaErr } = await supabaseClient
      .from('battery_metadata')
      .select('key, data')
      .eq('key', metaKey!)
      .maybeSingle();

    if (preMetaErr) {
      failedSteps.push(
        `battery_metadata("${metaKey}") rollback concurrency check failed: ${sanitizeDbErrorMessage(preMetaErr) || 'unknown error'}`
      );
    } else if (
      expectedPostMutationSnapshot &&
      (!currentMeta ||
        computeCanonicalHash(currentMeta.data) !== computeCanonicalHash(expectedPostMutationSnapshot))
    ) {
      failedSteps.push(
        `battery_metadata("${metaKey}") rollback refused: map was concurrently modified by another writer`
      );
    } else {
      const expectedMetaExists = Boolean(expectedPostMutationSnapshot || currentMeta);
      const expectedMetaData = expectedPostMutationSnapshot
        ? deepCloneJson(expectedPostMutationSnapshot)
        : currentMeta
        ? deepCloneJson(currentMeta.data)
        : null;
      try {
        await callSupabaseConditionalWriteRpc(
          'rpc_conditional_write_metadata',
          {
            p_key: metaKey!,
            p_expected_exists: expectedMetaExists,
            p_expected_data: expectedMetaData,
            p_data: deepCloneJson(previousSerialsSnapshot),
          },
          `battery_metadata:${metaKey!}`
        );
      } catch (restoreErr: any) {
        failedSteps.push(
          `battery_metadata("${metaKey}") restore upsert failed: ${sanitizeDbErrorMessage(restoreErr) || restoreErr?.message || 'unknown error'}`
        );
      }
    }

    if (failedSteps.length === 0) {
      const { data: verifyRow, error: verifyErr } = await supabaseClient
        .from('battery_metadata')
        .select('key, data')
        .eq('key', metaKey!)
        .maybeSingle();
      if (verifyErr) {
        failedSteps.push(
          `battery_metadata("${metaKey}") rollback verification read failed: ${sanitizeDbErrorMessage(verifyErr) || 'unknown error'}`
        );
      } else if (!verifyRow) {
        failedSteps.push(`battery_metadata("${metaKey}") rollback verification failed: key not found after restore`);
      } else if (computeCanonicalHash(verifyRow.data) !== computeCanonicalHash(previousSerialsSnapshot)) {
        failedSteps.push(`battery_metadata("${metaKey}") rollback verification failed: restored map does not match original snapshot`);
      }
    }
  }

  if (failedSteps.length > 0) {
    console.error('[CRITICAL][RECONCILIATION] Supabase individual rollback verification failed:', {
      correctionId: auditRecord.correctionId,
      reportId: auditRecord.reportId,
      discrepancyId: auditRecord.discrepancyId,
      failedSteps,
    });
    throw new ReconciliationRollbackError({
      correctionId: auditRecord.correctionId,
      reportId: auditRecord.reportId,
      discrepancyId: auditRecord.discrepancyId,
      failedSteps,
      originalError: auditErr,
      recoverySnapshot,
    });
  }
}

interface SupabaseBulkRpcPayload {
  lockKeys: string[];
  batterySerialUpdates: Array<{ serialNo: string; expectedData: any; data: any }>;
  batterySerialDeletes: Array<{ serialNo: string; expectedData: any }>;
  stockRecordUpserts: Array<{ date: string; expectedExists: boolean; expectedData: any; data: any }>;
  metadataUpserts: Array<{ key: string; expectedExists: boolean; expectedData: any; data: any }>;
  auditRecord: ReconciliationCorrectionAuditRecord;
  tombstones: Array<{
    entityType: SyncTombstoneEntry['entityType'];
    entityKey: string;
    branchId: string;
    category: StockCategoryId;
    deletedAt: string;
  }>;
}

function buildDeduplicatedTombstoneEntries(
  removed: Array<{ category: StockCategoryId; branchId: string; serialNo: string; modelId: string }>,
  deletedAtIso = new Date().toISOString()
): Array<{
  entityType: SyncTombstoneEntry['entityType'];
  entityKey: string;
  branchId: string;
  category: StockCategoryId;
  deletedAt: string;
}> {
  const out: Array<{
    entityType: SyncTombstoneEntry['entityType'];
    entityKey: string;
    branchId: string;
    category: StockCategoryId;
    deletedAt: string;
  }> = [];
  const seen = new Set<string>();
  for (const r of removed) {
    const entityType = getSerialTombstoneEntityType(r.category);
    const tombstoneKey =
      r.category === 'vehicle' || isFactoryComponentCategory(r.category)
        ? r.serialNo.trim().toUpperCase()
        : r.serialNo;
    const dedupeKey = `${entityType}::${tombstoneKey.trim().toUpperCase()}`;
    if (!tombstoneKey.trim() || seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({
      entityType,
      entityKey: tombstoneKey,
      branchId: r.branchId,
      category: r.category,
      deletedAt: deletedAtIso,
    });
  }
  return out;
}

async function recordBulkRemovedTombstones(
  removed: Array<{ category: StockCategoryId; branchId: string; serialNo: string; modelId: string }>,
  options?: { strictErrors?: boolean; deferInMemory?: boolean; strictTableOnly?: boolean }
): Promise<void> {
  const entries = buildDeduplicatedTombstoneEntries(removed);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    await recordSyncTombstone(e.entityType, e.entityKey, e.branchId, e.category, {
      strictErrors: options?.strictErrors,
      deferInMemory: options?.deferInMemory,
      strictTableOnly: options?.strictTableOnly,
      tombstoneIndex: i,
    });
  }
}

function getDefaultColumnsForCategory(category: StockCategoryId): BatteryColumn[] {
  if (category === 'battery') return DEFAULT_BATTERY_COLUMNS;
  if (category === 'charger') return DEFAULT_CHARGER_COLUMNS;
  if (category === 'vehicle') return DEFAULT_VEHICLE_COLUMNS;
  if (category === 'chassis') return DEFAULT_CHASSIS_COLUMNS;
  if (category === 'motor') return DEFAULT_MOTOR_COLUMNS;
  return DEFAULT_CONTROLLER_COLUMNS;
}

/**
 * Pure planner for Supabase atomic RPC bulk reconciliation:
 * Reads ONLY scoped tables (battery_serials, stock_records, battery_metadata) strictly,
 * performs ZERO remote mutations, and constructs the exact row-level mutation &
 * expected-state verification payload for public.rpc_apply_reconciliation_bulk().
 */
async function planSupabaseBulkReconciliation(params: {
  categories: StockCategoryId[];
  branchId?: string;
  includePurge: boolean;
}): Promise<{
  reconciled: {
    removedCount: number;
    removed: Array<{ category: StockCategoryId; branchId: string; serialNo: string; modelId: string }>;
  };
  purged?: Awaited<ReturnType<typeof purgeSerialLessStockServer>>;
  batterySerialUpdates: Array<{ serialNo: string; expectedData: any; data: any }>;
  batterySerialDeletes: Array<{ serialNo: string; expectedData: any }>;
  stockRecordUpserts: Array<{ date: string; expectedExists: boolean; expectedData: any; data: any }>;
  metadataUpserts: Array<{ key: string; expectedExists: boolean; expectedData: any; data: any }>;
  lockKeys: string[];
}> {
  if (!supabaseClient) {
    throw new ReconciliationAuditError('Supabase client unavailable while planning reconciliation.');
  }

  const branchFilter = params.branchId?.trim();
  const batterySerialUpdates: Array<{ serialNo: string; expectedData: any; data: any }> = [];
  const batterySerialDeletes: Array<{ serialNo: string; expectedData: any }> = [];
  const stockRecordUpserts: Array<{ date: string; expectedExists: boolean; expectedData: any; data: any }> = [];
  const metadataUpserts: Array<{ key: string; expectedExists: boolean; expectedData: any; data: any }> = [];
  const lockKeySet = new Set<string>(getBulkReconciliationLockKeys(params.categories, params.includePurge));

  const allRemoved: Array<{
    category: StockCategoryId;
    branchId: string;
    serialNo: string;
    modelId: string;
  }> = [];
  const removedSyntheticSerials: Array<{
    category: StockCategoryId;
    branchId: string;
    serialNo: string;
  }> = [];
  const purgedStockEntries: Array<{
    category: StockCategoryId;
    branchId: string;
    modelId: string;
    beforeClosing: number;
    afterClosing: number;
    purgedUnits: number;
  }> = [];
  let cleanedTransferItems = 0;
  const nowIso = new Date().toISOString();

  for (const category of params.categories) {
    const locks = getCategoryLockKeysForReconciliation(category);
    let origLedgersEntry: { exists: boolean; data: Record<string, DayRecord> } = {
      exists: false,
      data: {},
    };
    let origSerialsEntry: { exists: boolean; data: Record<string, BatterySerialItem> } = {
      exists: false,
      data: {},
    };
    let origBatterySerialsMap: Record<string, any> = {};
    let origStockRecordsMap: Record<string, any> = {};
    let columns: BatteryColumn[] = getDefaultColumnsForCategory(category);

    if (category === 'battery') {
      const [recRows, colEntry, serialRows] = await Promise.all([
        fetchAllSupabaseRows<{ date: string; data: any }>('stock_records', 'date, data'),
        readSupabaseMetadataEntryStrict('columns'),
        fetchAllSupabaseRows<{ serial_no: string; data: any }>('battery_serials', 'serial_no, data'),
      ]);
      for (const r of recRows) {
        if (r && typeof r.date === 'string') {
          origStockRecordsMap[r.date] = deepCloneJson(r.data);
        }
      }
      origLedgersEntry = { exists: true, data: deepCloneJson(origStockRecordsMap) };
      if (colEntry.exists && Array.isArray(colEntry.data) && colEntry.data.length > 0) {
        columns = colEntry.data;
      }
      for (const s of serialRows) {
        if (s && typeof s.serial_no === 'string') {
          origBatterySerialsMap[s.serial_no] = deepCloneJson(s.data);
        }
      }
      origSerialsEntry = { exists: true, data: deepCloneJson(origBatterySerialsMap) };
    } else {
      const ledgerMetaKey = locks.ledgerLockKey.startsWith('meta:')
        ? locks.ledgerLockKey.slice('meta:'.length)
        : '';
      const colMetaKey =
        category === 'charger'
          ? 'charger_columns'
          : category === 'vehicle'
          ? 'vehicle_columns'
          : COMPONENT_META_KEYS[category as FactoryComponentCategoryId].columnsKey;
      const [lEntry, cEntry, sEntry] = await Promise.all([
        readSupabaseMetadataEntryStrict(ledgerMetaKey),
        readSupabaseMetadataEntryStrict(colMetaKey),
        readSupabaseMetadataEntryStrict(locks.serialMetaKey!),
      ]);
      origLedgersEntry = {
        exists: lEntry.exists,
        data: lEntry.exists && lEntry.data && typeof lEntry.data === 'object' ? deepCloneJson(lEntry.data) : {},
      };
      origSerialsEntry = {
        exists: sEntry.exists,
        data: sEntry.exists && sEntry.data && typeof sEntry.data === 'object' ? deepCloneJson(sEntry.data) : {},
      };
      if (cEntry.exists && Array.isArray(cEntry.data) && cEntry.data.length > 0) {
        columns = cEntry.data;
      }
    }

    const workingSerialsMap: Record<string, BatterySerialItem> = deepCloneJson(origSerialsEntry.data || {});
    const workingLedgersMap: Record<string, DayRecord> = deepCloneJson(origLedgersEntry.data || {});
    const healedKeys = new Set<string>();
    const removedKeys = new Set<string>();

    // Phase 1: Heal status mismatch + mark excess/zero-stock active serials
    const closingByBranch = computeLatestClosingStockByBranchServer(
      workingLedgersMap,
      columns,
      category === 'battery'
    );

    Object.entries(workingSerialsMap).forEach(([key, item]) => {
      if (!item || item.status === 'dispatched' || !Array.isArray(item.history) || item.history.length === 0) {
        return;
      }
      const bId = (
        isFactoryComponentCategory(category)
          ? FACTORY_BRANCH_ID
          : item.branchId || DEFAULT_BRANCH_ID
      ).trim();
      if (branchFilter && bId !== branchFilter) return;
      const globalSortedHist = [...item.history].sort((a, b) => {
        const diff = parseTs(a?.timestamp) - parseTs(b?.timestamp);
        if (diff !== 0) return diff;
        return toIsoDateServer(a?.date).localeCompare(toIsoDateServer(b?.date));
      });
      const globalLatestEvt = globalSortedHist[globalSortedHist.length - 1];
      const branchHist = item.history.filter((e) => !e?.branchId || e.branchId.trim() === bId);
      const branchLatestEvt =
        branchHist.length > 0
          ? [...branchHist].sort((a, b) => {
              const diff = parseTs(a?.timestamp) - parseTs(b?.timestamp);
              if (diff !== 0) return diff;
              return toIsoDateServer(a?.date).localeCompare(toIsoDateServer(b?.date));
            })[branchHist.length - 1]
          : undefined;
      const latestEvt =
        globalLatestEvt && (globalLatestEvt.type === 'in' || globalLatestEvt.type === 'repair_in')
          ? globalLatestEvt
          : branchLatestEvt || globalLatestEvt;
      if (latestEvt && (latestEvt.type === 'out' || latestEvt.type === 'repair_out')) {
        workingSerialsMap[key] = {
          ...item,
          status: 'dispatched',
          outwardDate: item.outwardDate || latestEvt.date,
          outwardCause: item.outwardCause || latestEvt.cause,
          outwardPartner: item.outwardPartner || latestEvt.partner || latestEvt.vehicleOrLocation,
          outwardBy: item.outwardBy || latestEvt.performedBy,
        };
        healedKeys.add(key);
      }
    });

    const grouped = new Map<
      string,
      Array<{ key: string; item: BatterySerialItem; branchId: string; colId: string }>
    >();
    Object.entries(workingSerialsMap).forEach(([key, item]) => {
      if (!item || item.status === 'dispatched') return;
      const bId = (
        isFactoryComponentCategory(category)
          ? FACTORY_BRANCH_ID
          : item.branchId || DEFAULT_BRANCH_ID
      ).trim();
      if (branchFilter && bId !== branchFilter) return;
      const colId = resolveSerialModelColumnForCapacity(item, columns, category);
      const slotKey = `${bId}::${colId}`;
      const list = grouped.get(slotKey) || [];
      list.push({ key, item, branchId: bId, colId });
      grouped.set(slotKey, list);
    });

    grouped.forEach((entries) => {
      const { branchId, colId } = entries[0];
      const latestClosing = Math.max(0, Number(closingByBranch.get(branchId)?.[colId] ?? 0));
      if (entries.length <= latestClosing) return;
      const sorted = [...entries].sort(
        (a, b) => getSerialKeepPriorityScore(a.item) - getSerialKeepPriorityScore(b.item)
      );
      const excess = sorted.slice(latestClosing);
      excess.forEach(({ key, item }) => {
        removedKeys.add(key);
        delete workingSerialsMap[key];
        allRemoved.push({
          category,
          branchId,
          serialNo: item.serialNo || key,
          modelId: colId,
        });
      });
    });

    // Phase 2: Optional purge of synthetic serials & unserialed ledger stock
    const changedLedgerRecords = new Map<string, DayRecord>();
    if (params.includePurge) {
      Object.entries(workingSerialsMap).forEach(([k, item]) => {
        if (!item || item.status === 'dispatched') return;
        if (isAutoGeneratedSerialItem(item)) {
          removedKeys.add(k);
          delete workingSerialsMap[k];
          removedSyntheticSerials.push({
            category,
            branchId: resolveSerialBranchIdServer(item, category),
            serialNo: item.serialNo || k,
          });
        }
      });

      const activeByBranchCol = new Map<string, BatterySerialItem[]>();
      const realInwardCountByBranchColDate = new Map<string, number>();
      Object.values(workingSerialsMap).forEach((item) => {
        if (!item || isAutoGeneratedSerialItem(item)) return;
        const colId = resolveSerialModelColumnForCapacity(item, columns, category);
        const seenInSlots = new Set<string>();
        if (Array.isArray(item.history)) {
          item.history.forEach((evt) => {
            if (!evt || (evt.type !== 'in' && evt.type !== 'repair_in')) return;
            const evtBranch = (
              isFactoryComponentCategory(category)
                ? FACTORY_BRANCH_ID
                : evt.branchId || item.branchId || DEFAULT_BRANCH_ID
            ).trim();
            const evtDate = (evt.date || item.inwardDate || '').trim();
            if (!evtDate) return;
            const slotKeyDate = `${evtBranch}::${colId}::${evtDate}`;
            if (!seenInSlots.has(slotKeyDate)) {
              seenInSlots.add(slotKeyDate);
              realInwardCountByBranchColDate.set(
                slotKeyDate,
                (realInwardCountByBranchColDate.get(slotKeyDate) || 0) + 1
              );
            }
          });
        }
        if (seenInSlots.size === 0 && item.inwardDate) {
          const bIdFallback = resolveSerialBranchIdServer(item, category);
          const slotKeyDate = `${bIdFallback}::${colId}::${item.inwardDate.trim()}`;
          realInwardCountByBranchColDate.set(
            slotKeyDate,
            (realInwardCountByBranchColDate.get(slotKeyDate) || 0) + 1
          );
        }
        if (item.status === 'dispatched') return;
        const bId = resolveSerialBranchIdServer(item, category);
        const slotKey = `${bId}::${colId}`;
        const list = activeByBranchCol.get(slotKey) || [];
        list.push(item);
        activeByBranchCol.set(slotKey, list);
      });

      const entriesByBranch = new Map<string, Array<[string, DayRecord]>>();
      Object.entries(workingLedgersMap).forEach(([k, rec]) => {
        if (!rec || !rec.date) return;
        const bId = (rec.branchId || parseBatteryRecordKey(k).branchId || DEFAULT_BRANCH_ID).trim();
        const list = entriesByBranch.get(bId) || [];
        list.push([k, rec]);
        entriesByBranch.set(bId, list);
      });

      const baseColIds = Array.from(
        new Set([
          ...columns.map((c) => c.id),
          ...(category === 'battery' ? [LEAD_ACID_BATTERY_COL_ID] : []),
          'repair',
          'service',
        ])
      );

      entriesByBranch.forEach((branchList, branchId) => {
        branchList.sort(([kA, a], [kB, b]) => {
          const cmp = toIsoDateServer(a.date).localeCompare(toIsoDateServer(b.date));
          if (cmp !== 0) return cmp;
          const aAuto = Boolean(a.isAutoGenerated);
          const bAuto = Boolean(b.isAutoGenerated);
          if (aAuto !== bAuto) return aAuto ? -1 : 1;
          const tsDiff = (Date.parse(a.lastModified || '') || 0) - (Date.parse(b.lastModified || '') || 0);
          if (tsDiff !== 0) return tsDiff;
          return kA.localeCompare(kB);
        });
        const latestIdx = branchList.length - 1;
        if (latestIdx < 0) return;

        const workingBranch: Array<[string, DayRecord]> = branchList.map(([k, r]) => [
          k,
          {
            ...r,
            stock: { ...(r.stock || {}) },
            inStock: { ...(r.inStock || {}) },
            inCause: { ...(r.inCause || {}) },
            outStock: { ...(r.outStock || {}) },
            outCause: { ...(r.outCause || {}) },
            colourLedger: r.colourLedger ? deepCloneJson(r.colourLedger) : undefined,
          },
        ]);

        const latestRec = workingBranch[latestIdx][1];
        const allColsForBranch = Array.from(
          new Set([
            ...baseColIds,
            ...Object.keys(latestRec.stock || {}),
            ...Object.keys(latestRec.inStock || {}),
            ...Object.keys(latestRec.outStock || {}),
          ])
        );

        for (const colId of allColsForBranch) {
          const beforeClosing =
            Number(latestRec.stock?.[colId] || 0) +
            Number(latestRec.inStock?.[colId] || 0) +
            Number(latestRec.outStock?.[colId] || 0);
          const realActiveList = activeByBranchCol.get(`${branchId}::${colId}`) || [];
          const realActiveCount = realActiveList.length;
          if (beforeClosing <= realActiveCount) continue;

          let rem = beforeClosing - realActiveCount;
          let blockedByProtectedSerial = false;
          const stagedEdits = new Map<number, { inStock?: number; clearInCause?: boolean; stock?: number }>();

          for (let i = latestIdx; i >= 0 && rem > 0; i--) {
            const [, rec] = workingBranch[i];
            const curIn = Math.max(0, Number(rec.inStock?.[colId] || 0));
            const protectedIn =
              realInwardCountByBranchColDate.get(`${branchId}::${colId}::${rec.date}`) || 0;
            const purgableIn = Math.max(0, curIn - protectedIn);
            const takeFromIn = Math.min(purgableIn, rem);
            if (takeFromIn > 0) {
              const nextInVal = curIn - takeFromIn;
              stagedEdits.set(i, {
                ...(stagedEdits.get(i) || {}),
                inStock: nextInVal,
                clearInCause: nextInVal === 0,
              });
              rem -= takeFromIn;
            }
            if (rem > 0 && curIn > purgableIn) blockedByProtectedSerial = true;
            if (rem > 0) {
              const curOpen = Math.max(0, Number(rec.stock?.[colId] || 0));
              const takeFromOpen = Math.min(curOpen, rem);
              stagedEdits.set(i, {
                ...(stagedEdits.get(i) || {}),
                stock: curOpen - takeFromOpen,
              });
              rem = rec.hasManualOpeningOverride ? 0 : takeFromOpen;
            }
          }

          if (rem > 0 || blockedByProtectedSerial) continue;

          stagedEdits.forEach((patch, idx) => {
            const [k, rec] = workingBranch[idx];
            if (patch.inStock !== undefined) {
              rec.inStock[colId] = patch.inStock;
              if (patch.clearInCause) {
                if (colId === 'repair') rec.repairInCause = '';
                else delete rec.inCause[colId];
              }
            }
            if (patch.stock !== undefined) {
              rec.stock[colId] = patch.stock;
            }
            changedLedgerRecords.set(k, rec);
          });

          const afterCheck =
            Number(latestRec.stock?.[colId] || 0) +
            Number(latestRec.inStock?.[colId] || 0) +
            Number(latestRec.outStock?.[colId] || 0);
          if (afterCheck !== realActiveCount) {
            latestRec.stock[colId] = realActiveCount;
            latestRec.inStock[colId] = 0;
            latestRec.outStock[colId] = 0;
            changedLedgerRecords.set(workingBranch[latestIdx][0], latestRec);
          }

          purgedStockEntries.push({
            category,
            branchId,
            modelId: colId,
            beforeClosing,
            afterClosing: realActiveCount,
            purgedUnits: beforeClosing - realActiveCount,
          });
        }
      });

      changedLedgerRecords.forEach((rec, key) => {
        rec.lastModified = nowIso;
        workingLedgersMap[key] = rec;
      });
    }

    // Collect targeted mutations ONLY (never untouched rows!)
    if (category === 'battery') {
      for (const key of Array.from(healedKeys)) {
        if (removedKeys.has(key)) continue;
        batterySerialUpdates.push({
          serialNo: key,
          expectedData: origBatterySerialsMap[key],
          data: workingSerialsMap[key],
        });
        lockKeySet.add(`serial:${key}`);
      }
      for (const key of Array.from(removedKeys)) {
        batterySerialDeletes.push({
          serialNo: key,
          expectedData: origBatterySerialsMap[key],
        });
        lockKeySet.add(`serial:${key}`);
      }
      changedLedgerRecords.forEach((rec, dateKey) => {
        const existed = Object.prototype.hasOwnProperty.call(origStockRecordsMap, dateKey);
        stockRecordUpserts.push({
          date: dateKey,
          expectedExists: existed,
          expectedData: existed ? origStockRecordsMap[dateKey] : null,
          data: rec,
        });
        lockKeySet.add(`record:${dateKey}`);
      });
    } else {
      if (healedKeys.size > 0 || removedKeys.size > 0) {
        metadataUpserts.push({
          key: locks.serialMetaKey!,
          expectedExists: origSerialsEntry.exists,
          expectedData: origSerialsEntry.exists ? origSerialsEntry.data : null,
          data: workingSerialsMap,
        });
      }
      if (changedLedgerRecords.size > 0) {
        const ledgerMetaKey = locks.ledgerLockKey.startsWith('meta:')
          ? locks.ledgerLockKey.slice('meta:'.length)
          : '';
        metadataUpserts.push({
          key: ledgerMetaKey,
          expectedExists: origLedgersEntry.exists,
          expectedData: origLedgersEntry.exists ? origLedgersEntry.data : null,
          data: workingLedgersMap,
        });
      }
    }
  }

  if (params.includePurge) {
    const trfEntry = await readSupabaseMetadataEntryStrict('branch_transfers');
    const rawTransfers: BranchTransfer[] =
      trfEntry.exists && Array.isArray(trfEntry.data) ? deepCloneJson(trfEntry.data) : [];
    let anyTrfChanged = false;
    const cleanedTransfers = rawTransfers.map((trf) => {
      if (!trf || !Array.isArray(trf.items)) return trf;
      let trfChanged = false;
      const nextItems = trf.items.map((it) => {
        if (!it || it.received) return it;
        const origSerials = Array.isArray(it.serialNos) ? it.serialNos : [];
        const realSerials = origSerials.filter((s) => !isSyntheticSerialToken(s));
        const origDetails = Array.isArray(it.serialDetails) ? it.serialDetails : [];
        const realDetails = origDetails.filter((d) => !isSyntheticSerialToken(d?.serialNo || ''));
        if (realSerials.length !== origSerials.length || realDetails.length !== origDetails.length) {
          trfChanged = true;
          anyTrfChanged = true;
          cleanedTransferItems += 1;
          return { ...it, serialNos: realSerials, serialDetails: realDetails };
        }
        return it;
      });
      return trfChanged ? { ...trf, items: nextItems } : trf;
    });
    if (anyTrfChanged) {
      metadataUpserts.push({
        key: 'branch_transfers',
        expectedExists: trfEntry.exists,
        expectedData: trfEntry.exists ? trfEntry.data : null,
        data: cleanedTransfers,
      });
    }
  }

  return {
    reconciled: {
      removedCount: allRemoved.length,
      removed: allRemoved,
    },
    purged: params.includePurge
      ? {
          removedSyntheticSerials,
          purgedStockEntries,
          cleanedTransferItems,
        }
      : undefined,
    batterySerialUpdates,
    batterySerialDeletes,
    stockRecordUpserts,
    metadataUpserts,
    lockKeys: sortDbLockKeysCanonical(Array.from(lockKeySet)),
  };
}

export async function applyReconciliationWithReport(options: {
  confirmedByAdmin: boolean;
  categories?: StockCategoryId[];
  branchId?: string;
  purgeSerialLess?: boolean;
  reportId?: string;
  expectedSnapshotVersion?: string;
  requireSnapshotMatch?: boolean;
  adminUserId?: string;
  approvedAt?: string;
  reason?: string;
}): Promise<{
  requiresAdminConfirmation?: boolean;
  correctionAuditId?: string;
  reconciled: {
    removedCount: number;
    removed: Array<{ category: StockCategoryId; branchId: string; serialNo: string; modelId: string }>;
    skippedReason?: string;
  };
  purged?: Awaited<ReturnType<typeof purgeSerialLessStockServer>>;
  report: ReconciliationReport;
}> {
  if (options.confirmedByAdmin !== true) {
    const report = await generateReconciliationReport({
      categories: options.categories,
      branchId: options.branchId,
    });
    return {
      requiresAdminConfirmation: true,
      reconciled: { removedCount: 0, removed: [], skippedReason: 'requires_admin_confirmation' },
      report,
    };
  }

  const targetCategories: StockCategoryId[] =
    options.categories && options.categories.length > 0
      ? options.categories
      : VALID_RECONCILIATION_CATEGORIES;
  const includePurge = Boolean(options.purgeSerialLess);
  const lockKeys = getBulkReconciliationLockKeys(targetCategories, includePurge);

  const mustVerifySnapshot =
    Boolean(options.requireSnapshotMatch) ||
    Boolean(options.reportId) ||
    Boolean(options.expectedSnapshotVersion);

  const reportId =
    options.reportId?.trim() || `rpt_direct_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const adminUserId = String(options.adminUserId || 'admin').trim();
  const approvedAt = options.approvedAt || new Date().toISOString();
  const reason = String(
    options.reason || 'Admin-confirmed bulk excess/zero-stock serial reconciliation'
  ).trim();
  const correctionId = `cor_bulk_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;

  const verifySnapshotIfRequired = async (): Promise<string> => {
    if (!mustVerifySnapshot) {
      return options.expectedSnapshotVersion?.trim() || '';
    }
    if (!options.reportId?.trim() || !options.expectedSnapshotVersion?.trim()) {
      throw new ReconciliationStaleReportError(
        'Both reportId and expectedSnapshotVersion are required. Generate a fresh reconciliation report before applying changes.'
      );
    }
    const cached = getCachedReconciliationReport(options.reportId.trim());
    if (!cached) {
      throw new ReconciliationStaleReportError(
        `Reconciliation report "${options.reportId}" was not found or has expired. Generate a fresh report before retrying.`
      );
    }
    if (cached.snapshotVersion !== options.expectedSnapshotVersion.trim()) {
      throw new ReconciliationStaleReportError(
        'Reconciliation report snapshot version mismatch. Generate a fresh report before retrying.'
      );
    }
    const freshCheck = await generateReconciliationReport({
      categories: options.categories,
      branchId: options.branchId,
    });
    if (freshCheck.snapshotVersion !== options.expectedSnapshotVersion.trim()) {
      throw new ReconciliationStaleReportError(
        'Inventory changed since this reconciliation report was generated. Refresh and review the new report before retrying.'
      );
    }
    return freshCheck.snapshotVersion;
  };

  const buildBulkAuditRecord = (
    reconciled: {
      removedCount: number;
      removed: Array<{ category: StockCategoryId; branchId: string; serialNo: string; modelId: string }>;
    },
    purged: Awaited<ReturnType<typeof purgeSerialLessStockServer>> | undefined,
    verifiedSnapshotVersion: string
  ): { auditRecord: ReconciliationCorrectionAuditRecord; totalApplied: number } => {
    const purgedUnits = purged
      ? Math.max(
          0,
          Number((purged as any).removedSyntheticSerials?.length || 0) +
            Number((purged as any).purgedStockEntries?.length || 0)
        )
      : 0;
    const totalApplied = reconciled.removedCount + purgedUnits;
    const auditRecord: ReconciliationCorrectionAuditRecord = {
      correctionId,
      reportId,
      discrepancyId: 'bulk_excess_serial_cleanup',
      category: (options.categories && options.categories.length === 1
        ? options.categories[0]
        : 'battery') as StockCategoryId,
      modelId: 'bulk',
      modelName: 'Bulk Excess Serial Cleanup',
      serialNo: null,
      action: 'bulk_excess_serial_cleanup',
      originalValues: {
        categories: targetCategories,
        branchId: options.branchId || 'all',
        removedSerials: reconciled.removed,
      },
      correctedValues: {
        removedExcessSerials: reconciled.removedCount,
        purgeSerialLess: includePurge,
        totalApplied,
      },
      adminUserId,
      approvedAt,
      correctedAt: new Date().toISOString(),
      reason,
      relatedTransactionRef: reportId,
      snapshotVersion: verifiedSnapshotVersion || 'direct',
    };
    return { auditRecord, totalApplied };
  };

  // Preflight static injected audit failure before acquiring write locks or mutating data
  const injectedFailPreflight = reconciliationTestAdapters.failAuditPersist;
  if (injectedFailPreflight && typeof injectedFailPreflight !== 'function') {
    throw new ReconciliationAuditError('Reconciliation audit persistence failed (preflight).');
  }

  // -----------------------------------------------------------------------
  // PATH A: PostgreSQL — Single atomic BEGIN...COMMIT transaction covering
  // bulk inventory changes, strict audit insert, and strict tombstones.
  // Any error (or ctx.aborted) triggers full ROLLBACK and throws loudly.
  // -----------------------------------------------------------------------
  if (isPostgresConnected && pgPool) {
    const txResult = await withOrderedDbKeyLocks(lockKeys, async () => {
      try {
        await pgQueryWithRetry('SELECT 1 FROM public.reconciliation_correction_audits LIMIT 0', []);
      } catch (err: any) {
        const code = String(err?.code || '');
        if (code === '42P01') {
          throw new ReconciliationAuditError(
            'Reconciliation correction audit table is missing. Apply migration 20261227000000_reconciliation_correction_audit.sql before applying corrections.'
          );
        }
        console.error('[Reconciliation] PG audit table preflight error:', {
          code,
          message: String(err?.message || '').replace(/postgres(?:ql)?:\/\/\S+/gi, '[db-url]'),
        });
        throw new ReconciliationAuditError(
          sanitizeDbErrorMessage(err) || 'Reconciliation audit table is unavailable.'
        );
      }

      const verifiedSnapshotVersion = await verifySnapshotIfRequired();

      const reconciled = await reconcileZeroStockAndExcessSerialsServer({
        categories: options.categories,
        branchId: options.branchId,
        silentAudit: true,
        deferEffects: true,
        strictErrors: true,
        deferLocalMirror: true,
        confirmedByAdmin: true,
      });

      const purged = includePurge
        ? await purgeSerialLessStockServer({
            categories: options.categories,
            silentAudit: true,
            deferEffects: true,
            strictErrors: true,
            deferLocalMirror: true,
            confirmedByAdmin: true,
          })
        : undefined;

      const { auditRecord, totalApplied } = buildBulkAuditRecord(
        reconciled,
        purged,
        verifiedSnapshotVersion
      );

      // Persist strict audit inside SAME PostgreSQL transaction (any error rolls back ALL mutations!)
      await insertRemoteReconciliationAuditStrict(auditRecord);

      // Persist deletion tombstones strictly inside SAME PostgreSQL transaction
      // (failure rolls back ALL inventory mutations AND the audit record!)
      const allRemovedForTombstones = [
        ...reconciled.removed,
        ...(purged?.removedSyntheticSerials || []).map((s) => ({
          ...s,
          modelId: '',
        })),
      ];
      if (allRemovedForTombstones.length > 0) {
        await recordBulkRemovedTombstones(allRemovedForTombstones, {
          strictErrors: true,
          deferInMemory: true,
          strictTableOnly: true,
        });
      }

      return { auditRecord, reconciled, purged, totalApplied };
    }, { throwOnAbort: true });

    if (txResult.totalApplied > 0) {
      scheduleCloudSpaceBackup(`reconcileSerials:${txResult.totalApplied}`);
    }

    const report = await generateReconciliationReport({
      categories: options.categories,
      branchId: options.branchId,
      reconciledCountOverride: txResult.totalApplied,
    });
    return {
      correctionAuditId: txResult.auditRecord.correctionId,
      reconciled: txResult.reconciled,
      purged: txResult.purged,
      report,
    };
  }

  // -----------------------------------------------------------------------
  // PATH B: Supabase REST — Atomic PostgreSQL RPC transaction
  // (public.rpc_apply_reconciliation_bulk). NO whole-table snapshot fallback.
  // Fails closed (503) if the RPC migration is not installed.
  // -----------------------------------------------------------------------
  if (isSupabaseReady && supabaseClient) {
    const sb = supabaseClient;
    const sbResult = await withOrderedDbKeyLocks(lockKeys, async () => {
      // Preflight audit table availability before planning
      const { error: preflightErr } = await sb
        .from('reconciliation_correction_audits')
        .select('correction_id')
        .limit(0);
      if (preflightErr) {
        const code = String(preflightErr.code || '');
        if (code === '42P01' || code === 'PGRST205') {
          throw new ReconciliationAuditError(
            'Reconciliation correction audit table is missing. Apply migration 20261227000000_reconciliation_correction_audit.sql before applying corrections.'
          );
        }
        console.error('[Reconciliation] Supabase audit table preflight error:', {
          code,
          message: String(preflightErr?.message || '').replace(/postgres(?:ql)?:\/\/\S+/gi, '[db-url]'),
        });
        throw new ReconciliationAuditError(
          sanitizeDbErrorMessage(preflightErr) || 'Reconciliation audit table is unavailable.'
        );
      }

      const verifiedSnapshotVersion = await verifySnapshotIfRequired();

      // Compute targeted row-level mutation plan in memory (ZERO remote writes!)
      const plan = await planSupabaseBulkReconciliation({
        categories: targetCategories,
        branchId: options.branchId,
        includePurge,
      });

      const { auditRecord, totalApplied } = buildBulkAuditRecord(
        plan.reconciled,
        plan.purged,
        verifiedSnapshotVersion
      );

      // Static/dynamic test hook for audit failure simulation before RPC commit
      const injectedAuditFail = reconciliationTestAdapters.failAuditPersist;
      if (injectedAuditFail) {
        const err =
          typeof injectedAuditFail === 'function'
            ? injectedAuditFail(auditRecord)
            : new Error('Simulated Supabase bulk reconciliation audit persistence failure');
        if (err) {
          throw new ReconciliationAuditError(err.message || 'Audit persistence failed');
        }
      }

      const tombstones = buildDeduplicatedTombstoneEntries(
        [
          ...plan.reconciled.removed,
          ...(plan.purged?.removedSyntheticSerials || []).map((s) => ({
            ...s,
            modelId: '',
          })),
        ],
        auditRecord.correctedAt
      );

      const rpcPayload: SupabaseBulkRpcPayload = {
        lockKeys: plan.lockKeys,
        batterySerialUpdates: plan.batterySerialUpdates,
        batterySerialDeletes: plan.batterySerialDeletes,
        stockRecordUpserts: plan.stockRecordUpserts,
        metadataUpserts: plan.metadataUpserts,
        auditRecord,
        tombstones,
      };

      if (process.env.NODE_ENV !== 'production' && reconciliationTestAdapters.beforeRpcApply) {
        await reconciliationTestAdapters.beforeRpcApply(rpcPayload);
      }

      if (typeof (sb as any).rpc !== 'function') {
        throw new ReconciliationAuditError(
          'Atomic Supabase reconciliation RPC is unavailable on this client. Apply migration 20261227010000_reconciliation_bulk_rpc.sql and upgrade Supabase client before applying bulk reconciliation.'
        );
      }

      const { data: rpcData, error: rpcErr } = await (sb as any).rpc(
        'rpc_apply_reconciliation_bulk',
        { p_payload: rpcPayload }
      );

      if (rpcErr) {
        const code = String(rpcErr.code || '');
        const msg = String(rpcErr.message || '');
        const detail = String(rpcErr.details || rpcErr.detail || '');
        if (
          code === '42883' ||
          code === 'PGRST202' ||
          /could not find the function|function .*rpc_apply_reconciliation_bulk.* does not exist/i.test(msg)
        ) {
          throw new ReconciliationAuditError(
            'Atomic reconciliation RPC (rpc_apply_reconciliation_bulk) is missing. Apply migration 20261227010000_reconciliation_bulk_rpc.sql before applying bulk corrections.'
          );
        }
        if (/CONFLICT_CONCURRENT_INSERT/i.test(detail) || /inserted concurrently/i.test(msg)) {
          throw new ReconciliationStaleReportError(
            'A competing writer inserted a conflicting stock record or metadata row before the reconciliation transaction could commit. Refresh and generate a new reconciliation report.'
          );
        }
        if (code === '23505' || /DUPLICATE_RECONCILIATION_CORRECTION/i.test(detail)) {
          throw new ReconciliationConflictError(
            'This reconciliation report discrepancy has already been applied.'
          );
        }
        if (
          code === '40001' ||
          /CONFLICT_STALE_DATA/i.test(detail) ||
          /stale or concurrently modified|disappeared during/i.test(msg)
        ) {
          throw new ReconciliationStaleReportError(
            'Inventory changed concurrently before the reconciliation transaction could commit. Refresh and generate a new reconciliation report.'
          );
        }
        if (code === '42P01' || code === 'PGRST205') {
          throw new ReconciliationAuditError(
            'Required reconciliation database table is missing. Ensure all Supabase migrations are applied before retrying.'
          );
        }
        console.error('[Reconciliation] Supabase bulk RPC error:', {
          code,
          message: msg.replace(/postgres(?:ql)?:\/\/\S+/gi, '[db-url]'),
          detail: detail.replace(/postgres(?:ql)?:\/\/\S+/gi, '[db-url]'),
        });
        throw new ReconciliationAuditError(
          sanitizeDbErrorMessage(rpcErr) ||
            'Atomic bulk reconciliation transaction failed and was rolled back.'
        );
      }

      if (!rpcData || (rpcData as any).ok !== true) {
        throw new ReconciliationAuditError(
          'Atomic bulk reconciliation RPC did not confirm commit. Refusing to report success.'
        );
      }

      // Only AFTER confirmed database commit: mirror tombstones into process memory
      if (tombstones.length > 0) {
        for (let i = tombstones.length - 1; i >= 0; i--) {
          const t = tombstones[i];
          memoryTombstones.unshift({
            id: nextLocalTombstoneId++,
            entityType: t.entityType,
            entityKey: t.entityKey,
            branchId: t.branchId,
            category: t.category,
            deletedAt: t.deletedAt,
          });
        }
        if (memoryTombstones.length > MAX_TOMBSTONES) {
          memoryTombstones = memoryTombstones.slice(0, MAX_TOMBSTONES);
        }
        setTombstonesTracked(memoryTombstones.length);
      }

      lastVerifiedAt = new Date().toISOString();
      supabaseLastError = '';

      return {
        auditRecord,
        reconciled: plan.reconciled,
        purged: plan.purged,
        totalApplied,
      };
    });

    if (sbResult.totalApplied > 0) {
      scheduleCloudSpaceBackup(`reconcileSerials:${sbResult.totalApplied}`);
    }

    const report = await generateReconciliationReport({
      categories: options.categories,
      branchId: options.branchId,
      reconciledCountOverride: sbResult.totalApplied,
    });
    return {
      correctionAuditId: sbResult.auditRecord.correctionId,
      reconciled: sbResult.reconciled,
      purged: sbResult.purged,
      report,
    };
  }

  // -----------------------------------------------------------------------
  // PATH C: Local JSON — Single locked snapshot covering reconcile, optional
  // purge, strict audit, and tombstones with VERIFIED rollback on any failure.
  // -----------------------------------------------------------------------
  if (isStrictRemoteRequired()) {
    throw new ReconciliationAuditError('Remote database disconnected; audit could not be persisted.');
  }

  const localResult = await withOrderedDbKeyLocks(lockKeys, async () => {
    const verifiedSnapshotVersion = await verifySnapshotIfRequired();
    const activeFile = getActiveDataFile();
    const localSnapshotBeforeBulk = fs.existsSync(activeFile)
      ? fs.readFileSync(activeFile, 'utf-8')
      : null;
    const expectedSnapshotHash =
      localSnapshotBeforeBulk !== null
        ? computeCanonicalHash(JSON.parse(localSnapshotBeforeBulk))
        : null;
    const prevMemoryTombstones = memoryTombstones.slice();

    let pendingAuditRecord: ReconciliationCorrectionAuditRecord = buildBulkAuditRecord(
      { removedCount: 0, removed: [] },
      undefined,
      verifiedSnapshotVersion
    ).auditRecord;

    try {
      const reconciled = await reconcileZeroStockAndExcessSerialsServer({
        categories: options.categories,
        branchId: options.branchId,
        silentAudit: true,
        deferEffects: true,
        strictErrors: true,
        confirmedByAdmin: true,
      });

      const purged = includePurge
        ? await purgeSerialLessStockServer({
            categories: options.categories,
            silentAudit: true,
            deferEffects: true,
            strictErrors: true,
            confirmedByAdmin: true,
          })
        : undefined;

      const built = buildBulkAuditRecord(reconciled, purged, verifiedSnapshotVersion);
      pendingAuditRecord = built.auditRecord;

      const localState = readLocalFileStrictForReconciliation();
      const existingAudits = Array.isArray(localState.reconciliationCorrectionAudits)
        ? localState.reconciliationCorrectionAudits
        : [];
      if (
        existingAudits.some(
          (a) =>
            a &&
            a.reportId === pendingAuditRecord.reportId &&
            a.discrepancyId === pendingAuditRecord.discrepancyId
        )
      ) {
        throw new ReconciliationConflictError(
          `Discrepancy "${pendingAuditRecord.discrepancyId}" from report "${pendingAuditRecord.reportId}" has already been applied.`
        );
      }

      const injectedAuditFail = reconciliationTestAdapters.failAuditPersist;
      if (injectedAuditFail) {
        const err =
          typeof injectedAuditFail === 'function'
            ? injectedAuditFail(pendingAuditRecord)
            : new Error('Simulated local bulk reconciliation audit persistence failure');
        if (err) {
          throw new ReconciliationAuditError(err.message || 'Audit persistence failed');
        }
      }

      const tombstoneEntries = buildDeduplicatedTombstoneEntries(
        [
          ...reconciled.removed,
          ...(purged?.removedSyntheticSerials || []).map((s) => ({
            ...s,
            modelId: '',
          })),
        ],
        pendingAuditRecord.correctedAt
      ).map((t, idx) => {
        const entry: SyncTombstoneEntry = {
          id: nextLocalTombstoneId++,
          entityType: t.entityType,
          entityKey: t.entityKey,
          branchId: t.branchId,
          category: t.category,
          deletedAt: t.deletedAt,
        };
        if (process.env.NODE_ENV !== 'production' && reconciliationTestAdapters.failTombstonePersist) {
          const injected = reconciliationTestAdapters.failTombstonePersist;
          const tErr =
            typeof injected === 'function'
              ? injected(entry, idx)
              : new Error('Simulated local bulk tombstone persistence failure');
          if (tErr) {
            throw new ReconciliationAuditError(tErr.message || 'Tombstone persistence failed');
          }
        }
        return entry;
      });

      localState.reconciliationCorrectionAudits = [pendingAuditRecord, ...existingAudits];
      if (tombstoneEntries.length > 0) {
        const existingTombstones = Array.isArray((localState as any).syncTombstones)
          ? (localState as any).syncTombstones
          : [];
        (localState as any).syncTombstones = [...tombstoneEntries, ...existingTombstones].slice(
          0,
          MAX_TOMBSTONES
        );
      }

      if (process.env.NODE_ENV !== 'production' && reconciliationTestAdapters.failLocalSave) {
        const injected = reconciliationTestAdapters.failLocalSave;
        const saveErr =
          typeof injected === 'function'
            ? injected('apply')
            : new Error('Simulated local JSON atomic save failure');
        if (saveErr) {
          throw saveErr;
        }
      }

      writeJsonFileAtomically(activeFile, JSON.stringify(localState, null, 2));

      // Update in-memory tombstones ONLY after final atomic write succeeds
      if (tombstoneEntries.length > 0) {
        for (let i = tombstoneEntries.length - 1; i >= 0; i--) {
          memoryTombstones.unshift(tombstoneEntries[i]);
        }
        if (memoryTombstones.length > MAX_TOMBSTONES) {
          memoryTombstones = memoryTombstones.slice(0, MAX_TOMBSTONES);
        }
        setTombstonesTracked(memoryTombstones.length);
      }

      return {
        auditRecord: pendingAuditRecord,
        reconciled,
        purged,
        totalApplied: built.totalApplied,
      };
    } catch (bulkErr) {
      // Restore original local JSON snapshot and VERIFY read-back equality!
      const failedSteps: string[] = [];
      memoryTombstones = prevMemoryTombstones;
      setTombstonesTracked(memoryTombstones.length);

      if (localSnapshotBeforeBulk !== null) {
        try {
          if (process.env.NODE_ENV !== 'production' && reconciliationTestAdapters.failLocalSave) {
            const injected = reconciliationTestAdapters.failLocalSave;
            const rbErr = typeof injected === 'function' ? injected('rollback') : null;
            if (rbErr) throw rbErr;
          }
          writeJsonFileAtomically(activeFile, localSnapshotBeforeBulk);

          // Read back & verify canonical hash matches original pre-mutation snapshot
          const restoredRaw = fs.readFileSync(activeFile, 'utf-8');
          const restoredParsed =
            process.env.NODE_ENV !== 'production' &&
            reconciliationTestAdapters.corruptLocalRollbackReadBack
              ? { __corrupted__: true }
              : JSON.parse(restoredRaw);
          if (computeCanonicalHash(restoredParsed) !== expectedSnapshotHash) {
            failedSteps.push(
              'Local JSON rollback verification failed: restored file hash mismatches pre-mutation snapshot'
            );
          }
        } catch (rbErr: any) {
          failedSteps.push(
            `Local JSON rollback failed: ${rbErr?.message || 'unable to restore original file'}`
          );
        }
      }

      if (failedSteps.length > 0) {
        console.error('[CRITICAL][RECONCILIATION] Local JSON rollback verification failed:', {
          correctionId: pendingAuditRecord.correctionId,
          reportId: pendingAuditRecord.reportId,
          discrepancyId: pendingAuditRecord.discrepancyId,
          failedSteps,
        });
        throw new ReconciliationRollbackError({
          correctionId: pendingAuditRecord.correctionId,
          reportId: pendingAuditRecord.reportId,
          discrepancyId: pendingAuditRecord.discrepancyId,
          failedSteps,
          originalError: bulkErr,
          recoverySnapshot:
            localSnapshotBeforeBulk !== null ? { storage: 'local_json', filePath: activeFile } : {},
        });
      }

      throw bulkErr;
    }
  });

  if (localResult.totalApplied > 0) {
    scheduleCloudSpaceBackup(`reconcileSerials:${localResult.totalApplied}`);
  }

  const report = await generateReconciliationReport({
    categories: options.categories,
    branchId: options.branchId,
    reconciledCountOverride: localResult.totalApplied,
  });

  return {
    correctionAuditId: localResult.auditRecord.correctionId,
    reconciled: localResult.reconciled,
    purged: localResult.purged,
    report,
  };
}

// =========================================================================
// Cursor-Based Incremental Delta Sync (zero missed updates past batch limits!)
// =========================================================================

export interface IncrementalSyncCursor {
  recTs?: string;
  recKey?: string;
  serTs?: string;
  serKey?: string;
  tombTs?: string;
  tombId?: number;
  tombKey?: string;
  metaTs?: string;
  metaKey?: string;
  metaDone?: boolean;
}

export interface IncrementalDeltaResult {
  serverTime: string;
  checkpointAt?: string;
  since: string;
  hasChanges: boolean;
  hasMore: boolean;
  nextCursor?: IncrementalSyncCursor | null;
  resetEpoch?: string;
  resetDateIST?: string;
  changedMetaKeys: string[];
  records: Record<string, DayRecord>;
  serials: Record<string, BatterySerialItem>;
  columns?: BatteryColumn[];
  teamMembers?: TeamMember[];
  chargerLedgers?: Record<string, DayRecord>;
  chargerColumns?: BatteryColumn[];
  chargerSerials?: Record<string, BatterySerialItem>;
  chargerBoxes?: Record<string, ChargerBox>;
  chargerBoxTransactions?: ChargerBoxTransaction[];
  chargerRecords?: Record<string, any>;
  vehicleLedgers?: Record<string, DayRecord>;
  vehicleColumns?: BatteryColumn[];
  vehicleSerials?: Record<string, BatterySerialItem>;
  vehicleRecords?: Record<string, any>;
  chassisLedgers?: Record<string, DayRecord>;
  chassisColumns?: BatteryColumn[];
  chassisSerials?: Record<string, BatterySerialItem>;
  motorLedgers?: Record<string, DayRecord>;
  motorColumns?: BatteryColumn[];
  motorSerials?: Record<string, BatterySerialItem>;
  controllerLedgers?: Record<string, DayRecord>;
  controllerColumns?: BatteryColumn[];
  controllerSerials?: Record<string, BatterySerialItem>;
  manufacturingLogs?: Record<string, ManufacturingRecord>;
  transfers?: BranchTransfer[];
  tombstones: SyncTombstoneEntry[];
}

function compareIsoWithMicroseconds(a: string, b: string): number {
  const pa = Date.parse(a);
  const pb = Date.parse(b);
  if (Number.isFinite(pa) && Number.isFinite(pb) && pa !== pb) {
    return pa < pb ? -1 : 1;
  }
  const frac = (s: string) => {
    const m = s.match(/\.(\d+)/);
    return m ? m[1].padEnd(6, '0').slice(0, 6) : '000000';
  };
  const fa = frac(a);
  const fb = frac(b);
  if (fa !== fb) return fa < fb ? -1 : 1;
  return 0;
}

export async function getIncrementalSyncDelta(params: {
  since: string;
  cursor?: IncrementalSyncCursor | null;
  recordBatchLimit?: number;
  serialBatchLimit?: number;
  tombstoneBatchLimit?: number;
  metaBatchLimit?: number;
  allowedBranchIds: string[];
  allowedCategories: StockCategoryId[];
  isMaster: boolean;
}): Promise<IncrementalDeltaResult> {
  await assertRemoteDbReadyIfConfigured();
  const serverTime = new Date().toISOString();
  const sinceMs = Date.parse(params.since);
  const effectiveSinceIso = Number.isFinite(sinceMs)
    ? new Date(Math.max(0, sinceMs - 2000)).toISOString()
    : new Date(0).toISOString();

  const recLimit = Math.max(10, Math.min(500, params.recordBatchLimit || 250));
  const serLimit = Math.max(10, Math.min(1000, params.serialBatchLimit || 500));
  const tombLimit = Math.max(10, Math.min(500, params.tombstoneBatchLimit || 200));
  const metaLimit = Math.max(1, Math.min(100, params.metaBatchLimit || 50));

  const cursor = params.cursor || {};
  const recStartTs = cursor.recTs && Number.isFinite(Date.parse(cursor.recTs)) ? cursor.recTs : effectiveSinceIso;
  const recStartKey = typeof cursor.recKey === 'string' ? cursor.recKey : '';
  const serStartTs = cursor.serTs && Number.isFinite(Date.parse(cursor.serTs)) ? cursor.serTs : effectiveSinceIso;
  const serStartKey = typeof cursor.serKey === 'string' ? cursor.serKey : '';
  const tombStartTs = cursor.tombTs && Number.isFinite(Date.parse(cursor.tombTs)) ? cursor.tombTs : effectiveSinceIso;
  const tombStartId = typeof cursor.tombId === 'number' && Number.isFinite(cursor.tombId) ? Math.max(0, Math.floor(cursor.tombId)) : 0;
  const tombStartKey = typeof cursor.tombKey === 'string' ? cursor.tombKey : '';
  const metaStartTs = cursor.metaTs && Number.isFinite(Date.parse(cursor.metaTs)) ? cursor.metaTs : effectiveSinceIso;
  const metaStartKey = typeof cursor.metaKey === 'string' ? cursor.metaKey : '';
  const shouldFetchMeta = cursor.metaDone !== true;

  const branchSet = new Set(params.allowedBranchIds);
  const catSet = new Set(params.allowedCategories);
  const canBranch = (branchId?: string | null) => {
    if (params.isMaster) return true;
    const b = branchId && String(branchId).trim() ? String(branchId).trim() : DEFAULT_BRANCH_ID;
    return branchSet.has(b);
  };
  const canCat = (cat: StockCategoryId) => params.isMaster || catSet.has(cat);

  const result: IncrementalDeltaResult = {
    serverTime,
    since: params.since,
    hasChanges: false,
    hasMore: false,
    nextCursor: null,
    resetEpoch: getResetEpoch(),
    resetDateIST: getResetDateIST(),
    changedMetaKeys: [],
    records: {},
    serials: {},
    tombstones: [],
  };

  // CRITICAL: Never mark metaDone=true before metadata sync actually finishes!
  const nextCursor: IncrementalSyncCursor = {
    recTs: recStartTs,
    recKey: recStartKey,
    serTs: serStartTs,
    serKey: serStartKey,
    tombTs: tombStartTs,
    tombId: tombStartId,
    tombKey: tombStartKey,
    metaTs: metaStartTs,
    metaKey: metaStartKey,
    metaDone: cursor.metaDone === true,
  };
  let hasMoreRecords = false;
  let hasMoreSerials = false;
  let hasMoreTombstones = false;
  let hasMoreMeta = false;

  // Map metadata keys -> allowed category gate (strict allowlist excludes all credentials/secrets/internal lock meta)
  const META_CATEGORY_MAP: Record<string, StockCategoryId | 'any' | 'factory'> = {
    columns: 'battery',
    team_members: 'any',
    charger_ledgers: 'charger',
    charger_columns: 'charger',
    charger_serials: 'charger',
    charger_boxes: 'charger',
    charger_box_transactions: 'charger',
    charger_records: 'charger',
    vehicle_ledgers: 'vehicle',
    vehicle_columns: 'vehicle',
    vehicle_serials: 'vehicle',
    vehicle_records: 'vehicle',
    chassis_ledgers: 'chassis',
    chassis_columns: 'chassis',
    chassis_serials: 'chassis',
    motor_ledgers: 'motor',
    motor_columns: 'motor',
    motor_serials: 'motor',
    controller_ledgers: 'controller',
    controller_columns: 'controller',
    controller_serials: 'controller',
    manufacturing_logs: 'factory',
    branch_transfers: 'any',
    system_meta: 'any',
  };

  const isMetaKeyAllowed = (key: string): boolean => {
    const rule = META_CATEGORY_MAP[key];
    if (!rule) return false;
    if (rule === 'any') return true;
    if (rule === 'factory') return params.isMaster || branchSet.has(FACTORY_BRANCH_ID);
    return canCat(rule);
  };

  const applyChangedMeta = (key: string, rawVal: any) => {
    if (!isMetaKeyAllowed(key)) return;
    const val = typeof rawVal === 'string' ? JSON.parse(rawVal) : rawVal;
    if (!val) return;
    if (key === 'system_meta') {
      if (val.resetEpoch) result.resetEpoch = val.resetEpoch;
      if (val.resetDateIST) result.resetDateIST = val.resetDateIST;
      result.changedMetaKeys.push(key);
      result.hasChanges = true;
      return;
    }
    if (key === 'columns' && Array.isArray(val)) result.columns = val;
    else if (key === 'team_members' && Array.isArray(val)) result.teamMembers = val;
    else if (key === 'charger_columns' && Array.isArray(val)) result.chargerColumns = val;
    else if (key === 'vehicle_columns' && Array.isArray(val)) result.vehicleColumns = val;
    else if (key === 'chassis_columns' && Array.isArray(val)) result.chassisColumns = val;
    else if (key === 'motor_columns' && Array.isArray(val)) result.motorColumns = val;
    else if (key === 'controller_columns' && Array.isArray(val)) result.controllerColumns = val;
    else if (key === 'branch_transfers' && Array.isArray(val)) {
      result.transfers = val.filter(
        (t: any) =>
          (canBranch(t?.fromBranchId) || canBranch(t?.toBranchId)) &&
          canCat((t?.category || 'battery') as StockCategoryId)
      );
    } else if (key === 'manufacturing_logs' && typeof val === 'object') {
      result.manufacturingLogs = val;
    } else if (key === 'charger_box_transactions' && Array.isArray(val)) {
      result.chargerBoxTransactions = val.filter(
        (t: any) =>
          params.isMaster ||
          canBranch(t?.sourceBranchId) ||
          canBranch(t?.destinationBranchId)
      );
    } else if (key === 'charger_boxes' && typeof val === 'object') {
      const filteredBoxes: Record<string, ChargerBox> = {};
      Object.entries(val).forEach(([boxKey, boxVal]: [string, any]) => {
        if (!boxVal || !isChargerBoxActive(boxVal)) return;
        if (canBranch(boxVal.branchId) || canBranch(boxVal.destinationBranchId)) {
          filteredBoxes[boxKey] = boxVal;
        }
      });
      if (Object.keys(filteredBoxes).length === 0) return;
      result.chargerBoxes = filteredBoxes;
    } else if (typeof val === 'object') {
      const filtered: Record<string, any> = {};
      Object.entries(val).forEach(([entryKey, item]: [string, any]) => {
        if (!item) return;
        const bId =
          item.branchId ||
          (key.endsWith('_ledgers') ? parseBatteryRecordKey(entryKey).branchId : undefined);
        if (bId && !canBranch(bId)) return;
        const itemTs = Date.parse(item.lastModified || item.updatedAt || '');
        if (Number.isFinite(itemTs) && Number.isFinite(sinceMs) && itemTs < sinceMs - 2000) {
          return;
        }
        filtered[entryKey] = item;
      });
      if (Object.keys(filtered).length === 0) return;
      if (key === 'charger_ledgers') result.chargerLedgers = filtered;
      else if (key === 'charger_serials') result.chargerSerials = filtered;
      else if (key === 'charger_records') result.chargerRecords = filtered;
      else if (key === 'vehicle_ledgers') result.vehicleLedgers = filtered;
      else if (key === 'vehicle_serials') result.vehicleSerials = filtered;
      else if (key === 'vehicle_records') result.vehicleRecords = filtered;
      else if (key === 'chassis_ledgers') result.chassisLedgers = filtered;
      else if (key === 'chassis_serials') result.chassisSerials = filtered;
      else if (key === 'motor_ledgers') result.motorLedgers = filtered;
      else if (key === 'motor_serials') result.motorSerials = filtered;
      else if (key === 'controller_ledgers') result.controllerLedgers = filtered;
      else if (key === 'controller_serials') result.controllerSerials = filtered;
    } else {
      return;
    }
    result.changedMetaKeys.push(key);
    result.hasChanges = true;
  };

  // Helper to apply tombstone slice consistently with branch/category checks
  const applyTombstoneRows = (rows: any[], limit: number, fromSql: boolean) => {
    hasMoreTombstones = rows.length > limit;
    const slice = hasMoreTombstones ? rows.slice(0, limit) : rows;
    slice.forEach((r: any) => {
      const tsIso = fromSql ? formatPgRowCursorTs(r, 'deleted_at') : String(r.deletedAt || '');
      const rowId = r.id !== undefined ? Number(r.id) : 0;
      const entityKey = String(r.entity_key ?? r.entityKey ?? '');
      nextCursor.tombTs = tsIso;
      if (Number.isFinite(rowId) && rowId > 0) nextCursor.tombId = rowId;
      nextCursor.tombKey = entityKey;
      const cat = (r.category || undefined) as StockCategoryId | undefined;
      const branchId = (r.branch_id ?? r.branchId ?? undefined) as string | undefined;
      if (cat && !canCat(cat)) return;
      if (!params.isMaster && branchId && !canBranch(branchId)) return;
      result.tombstones.push({
        id: rowId > 0 ? rowId : undefined,
        entityType: r.entity_type ?? r.entityType,
        entityKey,
        branchId,
        category: cat,
        deletedAt: tsIso,
      });
      result.hasChanges = true;
    });
  };

  // -------------------------------------------------------------------------
  // MODE A: Direct PostgreSQL (exact row-value tuple keyset pagination)
  // -------------------------------------------------------------------------
  if (isPostgresConnected && pgPool) {
    const queries: Array<Promise<void>> = [];

    // A1. Durable tombstones keyed by unique (deleted_at, id)
    if (tombstonesTableAvailable !== false) {
      queries.push(
        (async () => {
          try {
            recordDbQuery(true);
            const tRes = await pgQueryWithRetry(
              `SELECT id, entity_type, entity_key, branch_id, category, deleted_at,
                      to_char(deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
               FROM sync_tombstones
               WHERE (deleted_at, id) > ($1::timestamptz, $2::bigint)
               ORDER BY deleted_at ASC, id ASC
               LIMIT $3`,
              [tombStartTs, tombStartId, tombLimit + 1]
            );
            tombstonesTableAvailable = true;
            applyTombstoneRows(tRes.rows || [], tombLimit, true);
          } catch (err: any) {
            if (isMissingTableError(err)) {
              tombstonesTableAvailable = false;
              const fallbackTombs = await getSyncTombstonesSince(
                tombStartTs,
                params.isMaster ? [] : params.allowedBranchIds,
                params.allowedCategories
              );
              const ordered = fallbackTombs
                .sort((a, b) => compareIsoWithMicroseconds(a.deletedAt, b.deletedAt) || (a.id || 0) - (b.id || 0) || a.entityKey.localeCompare(b.entityKey))
                .filter((t) => {
                  const cmp = compareIsoWithMicroseconds(t.deletedAt, tombStartTs);
                  if (cmp > 0) return true;
                  if (cmp < 0) return false;
                  if (tombStartId > 0 && t.id !== undefined) return t.id > tombStartId;
                  return t.entityKey > tombStartKey;
                });
              applyTombstoneRows(ordered, tombLimit, false);
            } else {
              throw err;
            }
          }
        })()
      );
    }

    if (canCat('battery')) {
      // A2. Stock records keyed by unique (updated_at, date)
      queries.push(
        (async () => {
          recordDbQuery(true);
          const recRes = await pgQueryWithRetry(
            `SELECT date, data, updated_at,
                    to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
             FROM stock_records
             WHERE (updated_at, date::text) > ($1::timestamptz, $2::text)
             ORDER BY updated_at ASC, date ASC
             LIMIT $3`,
            [recStartTs, recStartKey, recLimit + 1]
          );
          const rows = recRes.rows || [];
          hasMoreRecords = rows.length > recLimit;
          const slice = hasMoreRecords ? rows.slice(0, recLimit) : rows;
          slice.forEach((row: any) => {
            nextCursor.recTs = formatPgRowCursorTs(row, 'updated_at');
            nextCursor.recKey = String(row.date);
            const parsed = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
            const bId = parsed?.branchId || parseBatteryRecordKey(row.date).branchId;
            if (canBranch(bId)) {
              result.records[row.date] = parsed;
              result.hasChanges = true;
            }
          });
        })()
      );

      // A3. Battery serials keyed by unique (updated_at, serial_no)
      queries.push(
        (async () => {
          recordDbQuery(true);
          const serRes = await pgQueryWithRetry(
            `SELECT serial_no, data, updated_at,
                    to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
             FROM battery_serials
             WHERE (updated_at, serial_no::text) > ($1::timestamptz, $2::text)
             ORDER BY updated_at ASC, serial_no ASC
             LIMIT $3`,
            [serStartTs, serStartKey, serLimit + 1]
          );
          const rows = serRes.rows || [];
          hasMoreSerials = rows.length > serLimit;
          const slice = hasMoreSerials ? rows.slice(0, serLimit) : rows;
          slice.forEach((row: any) => {
            nextCursor.serTs = formatPgRowCursorTs(row, 'updated_at');
            nextCursor.serKey = String(row.serial_no);
            const parsed = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
            if (canBranch(parsed?.branchId)) {
              result.serials[row.serial_no] = parsed;
              result.hasChanges = true;
            }
          });
        })()
      );
    }

    // A4. Metadata keyed by unique (updated_at, key), only until metaDone=true
    if (shouldFetchMeta) {
      queries.push(
        (async () => {
          recordDbQuery(true);
          const metaRes = await pgQueryWithRetry(
            `SELECT key, data, updated_at,
                    to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
             FROM battery_metadata
             WHERE (updated_at, key::text) > ($1::timestamptz, $2::text)
               AND key NOT IN ('admin_credentials', 'branch_credentials', 'session_signing_secrets', 'backup_meta', 'sync_tombstones')
             ORDER BY updated_at ASC, key ASC
             LIMIT $3`,
            [metaStartTs, metaStartKey, metaLimit + 1]
          );
          const rows = metaRes.rows || [];
          hasMoreMeta = rows.length > metaLimit;
          const slice = hasMoreMeta ? rows.slice(0, metaLimit) : rows;
          slice.forEach((r: any) => {
            nextCursor.metaTs = formatPgRowCursorTs(r, 'updated_at');
            nextCursor.metaKey = String(r.key);
            applyChangedMeta(String(r.key), r.data);
          });
          nextCursor.metaDone = !hasMoreMeta;
        })()
      );
    }

    await Promise.all(queries);
    result.hasMore = hasMoreRecords || hasMoreSerials || hasMoreTombstones || hasMoreMeta;
    result.nextCursor = result.hasMore ? nextCursor : null;
    result.checkpointAt = result.hasMore ? undefined : serverTime;
    return result;
  }

  // -------------------------------------------------------------------------
  // MODE B: Supabase REST (secured DB keyset RPCs + PostgREST .or() DB keyset fallback)
  // -------------------------------------------------------------------------
  if (isSupabaseReady && supabaseClient) {
    const queries: Array<Promise<void>> = [];
    const warnRpcOnce = (rpcName: string) => {
      if (!hasWarnedMissingKeysetRpc) {
        hasWarnedMissingKeysetRpc = true;
        console.warn(
          `[DBMS] Supabase RPC "${rpcName}" not found; using DB-level PostgREST keyset filter fallback. Apply supabase/migrations/20261223020000_keyset_sync_rpc_and_audit.sql for microsecond-accurate keyset RPCs.`
        );
      }
    };

    // B1. Tombstones via RPC or DB-level PostgREST keyset filter
    queries.push(
      (async () => {
        recordDbQuery(true);
        const { data: rpcData, error: rpcErr } = await supabaseClient!.rpc('rpc_sync_tombstones_page', {
          p_cursor_ts: tombStartTs,
          p_cursor_id: tombStartId,
          p_limit: tombLimit + 1,
        });
        if (!rpcErr && Array.isArray(rpcData)) {
          tombstonesTableAvailable = true;
          applyTombstoneRows(rpcData, tombLimit, true);
          return;
        }
        if (rpcErr && !isMissingRelationOrRpcError(rpcErr)) {
          throw rpcErr;
        }
        if (rpcErr) warnRpcOnce('rpc_sync_tombstones_page');
        const orFilter = buildPostgrestNumericKeysetOrFilter('deleted_at', 'id', tombStartTs, tombStartId);
        const { data, error } = await supabaseClient!
          .from('sync_tombstones')
          .select('id, entity_type, entity_key, branch_id, category, deleted_at')
          .or(orFilter)
          .order('deleted_at', { ascending: true })
          .order('id', { ascending: true })
          .limit(tombLimit + 1);
        if (error) {
          if (isMissingTableError(error)) {
            if (isStrictRemoteRequired()) {
              throw new Error(
                'Required table "sync_tombstones" is missing in Supabase. Run supabase/migrations/20261223020000_keyset_sync_rpc_and_audit.sql.'
              );
            }
            tombstonesTableAvailable = false;
            return;
          }
          throw error;
        }
        tombstonesTableAvailable = true;
        applyTombstoneRows(data || [], tombLimit, true);
      })()
    );

    if (canCat('battery')) {
      // B2. Stock records via RPC or DB-level PostgREST keyset filter
      queries.push(
        (async () => {
          recordDbQuery(true);
          const { data: rpcData, error: rpcErr } = await supabaseClient!.rpc('rpc_sync_records_page', {
            p_cursor_ts: recStartTs,
            p_cursor_key: recStartKey,
            p_limit: recLimit + 1,
          });
          let rows: any[];
          if (!rpcErr && Array.isArray(rpcData)) {
            rows = rpcData;
          } else {
            if (rpcErr && !isMissingRelationOrRpcError(rpcErr)) throw rpcErr;
            if (rpcErr) warnRpcOnce('rpc_sync_records_page');
            const orFilter = buildPostgrestKeysetOrFilter('updated_at', 'date', recStartTs, recStartKey);
            const { data, error } = await supabaseClient!
              .from('stock_records')
              .select('date, data, updated_at')
              .or(orFilter)
              .order('updated_at', { ascending: true })
              .order('date', { ascending: true })
              .limit(recLimit + 1);
            if (error) throw error;
            rows = data || [];
          }
          hasMoreRecords = rows.length > recLimit;
          const slice = hasMoreRecords ? rows.slice(0, recLimit) : rows;
          slice.forEach((row: any) => {
            nextCursor.recTs = formatPgRowCursorTs(row, 'updated_at');
            nextCursor.recKey = String(row.date);
            const parsed = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
            const bId = parsed?.branchId || parseBatteryRecordKey(row.date).branchId;
            if (canBranch(bId)) {
              result.records[row.date] = parsed;
              result.hasChanges = true;
            }
          });
        })()
      );

      // B3. Battery serials via RPC or DB-level PostgREST keyset filter
      queries.push(
        (async () => {
          recordDbQuery(true);
          const { data: rpcData, error: rpcErr } = await supabaseClient!.rpc('rpc_sync_serials_page', {
            p_cursor_ts: serStartTs,
            p_cursor_key: serStartKey,
            p_limit: serLimit + 1,
          });
          let rows: any[];
          if (!rpcErr && Array.isArray(rpcData)) {
            rows = rpcData;
          } else {
            if (rpcErr && !isMissingRelationOrRpcError(rpcErr)) throw rpcErr;
            if (rpcErr) warnRpcOnce('rpc_sync_serials_page');
            const orFilter = buildPostgrestKeysetOrFilter('updated_at', 'serial_no', serStartTs, serStartKey);
            const { data, error } = await supabaseClient!
              .from('battery_serials')
              .select('serial_no, data, updated_at')
              .or(orFilter)
              .order('updated_at', { ascending: true })
              .order('serial_no', { ascending: true })
              .limit(serLimit + 1);
            if (error) throw error;
            rows = data || [];
          }
          hasMoreSerials = rows.length > serLimit;
          const slice = hasMoreSerials ? rows.slice(0, serLimit) : rows;
          slice.forEach((row: any) => {
            nextCursor.serTs = formatPgRowCursorTs(row, 'updated_at');
            nextCursor.serKey = String(row.serial_no);
            const parsed = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
            if (canBranch(parsed?.branchId)) {
              result.serials[row.serial_no] = parsed;
              result.hasChanges = true;
            }
          });
        })()
      );
    }

    // B4. Metadata via RPC or DB-level PostgREST keyset filter
    if (shouldFetchMeta) {
      queries.push(
        (async () => {
          recordDbQuery(true);
          const { data: rpcData, error: rpcErr } = await supabaseClient!.rpc('rpc_sync_metadata_page', {
            p_cursor_ts: metaStartTs,
            p_cursor_key: metaStartKey,
            p_limit: metaLimit + 1,
          });
          let rows: any[];
          if (!rpcErr && Array.isArray(rpcData)) {
            rows = rpcData;
          } else {
            if (rpcErr && !isMissingRelationOrRpcError(rpcErr)) throw rpcErr;
            if (rpcErr) warnRpcOnce('rpc_sync_metadata_page');
            const orFilter = buildPostgrestKeysetOrFilter('updated_at', 'key', metaStartTs, metaStartKey);
            const { data, error } = await supabaseClient!
              .from('battery_metadata')
              .select('key, data, updated_at')
              .or(orFilter)
              .not('key', 'in', '("admin_credentials","branch_credentials","session_signing_secrets","backup_meta","sync_tombstones")')
              .order('updated_at', { ascending: true })
              .order('key', { ascending: true })
              .limit(metaLimit + 1);
            if (error) throw error;
            rows = data || [];
          }
          hasMoreMeta = rows.length > metaLimit;
          const slice = hasMoreMeta ? rows.slice(0, metaLimit) : rows;
          slice.forEach((r: any) => {
            nextCursor.metaTs = formatPgRowCursorTs(r, 'updated_at');
            nextCursor.metaKey = String(r.key);
            applyChangedMeta(String(r.key), r.data);
          });
          nextCursor.metaDone = !hasMoreMeta;
        })()
      );
    }

    await Promise.all(queries);
    result.hasMore = hasMoreRecords || hasMoreSerials || hasMoreTombstones || hasMoreMeta;
    result.nextCursor = result.hasMore ? nextCursor : null;
    result.checkpointAt = result.hasMore ? undefined : serverTime;
    return result;
  }

  // -------------------------------------------------------------------------
  // MODE C: Local JSON fallback (dev / isolated test mode ONLY)
  // -------------------------------------------------------------------------
  const local = readLocalFile() as any;

  // C1. Local tombstones keyed by (deletedAt, id)
  await ensureTombstonesLoaded();
  const localTombs: SyncTombstoneEntry[] = Array.isArray(local.syncTombstones)
    ? local.syncTombstones
    : memoryTombstones;
  const orderedTombs = [...localTombs]
    .sort((a, b) => compareIsoWithMicroseconds(a.deletedAt, b.deletedAt) || (a.id || 0) - (b.id || 0) || a.entityKey.localeCompare(b.entityKey))
    .filter((t) => {
      const cmp = compareIsoWithMicroseconds(t.deletedAt, tombStartTs);
      if (cmp > 0) return true;
      if (cmp < 0) return false;
      if (tombStartId > 0 && t.id !== undefined) return t.id > tombStartId;
      return t.entityKey > tombStartKey;
    });
  applyTombstoneRows(orderedTombs, tombLimit, false);

  if (canCat('battery')) {
    const recEntries = Object.entries(local.records || {})
      .map(([k, r]: [string, any]) => ({
        key: k,
        val: r,
        ts: r?.lastModified && Number.isFinite(Date.parse(r.lastModified)) ? new Date(r.lastModified).toISOString() : '',
      }))
      .filter((e) => {
        if (!e.ts) return false;
        const cmp = compareIsoWithMicroseconds(e.ts, recStartTs);
        return cmp > 0 || (cmp === 0 && e.key > recStartKey);
      })
      .sort((a, b) => compareIsoWithMicroseconds(a.ts, b.ts) || a.key.localeCompare(b.key));
    hasMoreRecords = recEntries.length > recLimit;
    (hasMoreRecords ? recEntries.slice(0, recLimit) : recEntries).forEach((e) => {
      nextCursor.recTs = e.ts;
      nextCursor.recKey = e.key;
      if (canBranch(e.val?.branchId || parseBatteryRecordKey(e.key).branchId)) {
        result.records[e.key] = e.val;
        result.hasChanges = true;
      }
    });

    const serEntries = Object.entries(local.serials || {})
      .map(([k, s]: [string, any]) => ({
        key: k,
        val: s,
        ts:
          (s?.updatedAt || s?.lastModified) && Number.isFinite(Date.parse(s.updatedAt || s.lastModified))
            ? new Date(s.updatedAt || s.lastModified).toISOString()
            : '',
      }))
      .filter((e) => {
        if (!e.ts) return false;
        const cmp = compareIsoWithMicroseconds(e.ts, serStartTs);
        return cmp > 0 || (cmp === 0 && e.key > serStartKey);
      })
      .sort((a, b) => compareIsoWithMicroseconds(a.ts, b.ts) || a.key.localeCompare(b.key));
    hasMoreSerials = serEntries.length > serLimit;
    (hasMoreSerials ? serEntries.slice(0, serLimit) : serEntries).forEach((e) => {
      nextCursor.serTs = e.ts;
      nextCursor.serKey = e.key;
      if (canBranch(e.val?.branchId)) {
        result.serials[e.key] = e.val;
        result.hasChanges = true;
      }
    });
  }

  // C4. Local metadata sync with keyset pagination
  if (shouldFetchMeta) {
    const localMetaUpdatedAt: Record<string, string> = local.metaUpdatedAt || {};
    const localMetaCandidates: Array<{ key: string; val: any; ts: string }> = [
      { key: 'columns', val: local.columns, ts: localMetaUpdatedAt.columns || '' },
      { key: 'team_members', val: local.teamMembers, ts: localMetaUpdatedAt.team_members || '' },
      { key: 'charger_columns', val: local.chargerColumns, ts: localMetaUpdatedAt.charger_columns || '' },
      { key: 'charger_ledgers', val: local.chargerLedgers, ts: localMetaUpdatedAt.charger_ledgers || '' },
      { key: 'charger_serials', val: local.chargerSerials, ts: localMetaUpdatedAt.charger_serials || '' },
      { key: 'charger_boxes', val: local.chargerBoxes, ts: localMetaUpdatedAt.charger_boxes || '' },
      { key: 'charger_box_transactions', val: local.chargerBoxTransactions, ts: localMetaUpdatedAt.charger_box_transactions || '' },
      { key: 'charger_records', val: local.chargerRecords, ts: localMetaUpdatedAt.charger_records || '' },
      { key: 'vehicle_columns', val: local.vehicleColumns, ts: localMetaUpdatedAt.vehicle_columns || '' },
      { key: 'vehicle_ledgers', val: local.vehicleLedgers, ts: localMetaUpdatedAt.vehicle_ledgers || '' },
      { key: 'vehicle_serials', val: local.vehicleSerials, ts: localMetaUpdatedAt.vehicle_serials || '' },
      { key: 'vehicle_records', val: local.vehicleRecords, ts: localMetaUpdatedAt.vehicle_records || '' },
      { key: 'chassis_columns', val: local.chassisColumns, ts: localMetaUpdatedAt.chassis_columns || '' },
      { key: 'chassis_ledgers', val: local.chassisLedgers, ts: localMetaUpdatedAt.chassis_ledgers || '' },
      { key: 'chassis_serials', val: local.chassisSerials, ts: localMetaUpdatedAt.chassis_serials || '' },
      { key: 'motor_columns', val: local.motorColumns, ts: localMetaUpdatedAt.motor_columns || '' },
      { key: 'motor_ledgers', val: local.motorLedgers, ts: localMetaUpdatedAt.motor_ledgers || '' },
      { key: 'motor_serials', val: local.motorSerials, ts: localMetaUpdatedAt.motor_serials || '' },
      { key: 'controller_columns', val: local.controllerColumns, ts: localMetaUpdatedAt.controller_columns || '' },
      { key: 'controller_ledgers', val: local.controllerLedgers, ts: localMetaUpdatedAt.controller_ledgers || '' },
      { key: 'controller_serials', val: local.controllerSerials, ts: localMetaUpdatedAt.controller_serials || '' },
      { key: 'manufacturing_logs', val: local.manufacturingLogs, ts: localMetaUpdatedAt.manufacturing_logs || '' },
      { key: 'branch_transfers', val: local.transfers, ts: localMetaUpdatedAt.branch_transfers || '' },
      { key: 'system_meta', val: { resetEpoch: getResetEpoch(), resetDateIST: getResetDateIST() }, ts: localMetaUpdatedAt.system_meta || '' },
    ]
      .filter((m) => m.val !== undefined && m.ts && Number.isFinite(Date.parse(m.ts)))
      .filter((m) => {
        const cmp = compareIsoWithMicroseconds(m.ts, metaStartTs);
        return cmp > 0 || (cmp === 0 && m.key > metaStartKey);
      })
      .sort((a, b) => compareIsoWithMicroseconds(a.ts, b.ts) || a.key.localeCompare(b.key));

    hasMoreMeta = localMetaCandidates.length > metaLimit;
    (hasMoreMeta ? localMetaCandidates.slice(0, metaLimit) : localMetaCandidates).forEach((m) => {
      nextCursor.metaTs = m.ts;
      nextCursor.metaKey = m.key;
      applyChangedMeta(m.key, m.val);
    });
    nextCursor.metaDone = !hasMoreMeta;
  }

  result.hasMore = hasMoreRecords || hasMoreSerials || hasMoreTombstones || hasMoreMeta;
  result.nextCursor = result.hasMore ? nextCursor : null;
  result.checkpointAt = result.hasMore ? undefined : serverTime;
  return result;
}

// =========================================================================
// CHARGER BOX-WISE INVENTORY MANAGEMENT (Capacity = 30, Atomic & Locked)
// =========================================================================

interface ChargerBoxStoreSnapshot {
  chargerBoxes: Record<string, ChargerBox>;
  chargerBoxTransactions: ChargerBoxTransaction[];
  chargerSerials: Record<string, BatterySerialItem>;
  chargerLedgers: Record<string, DayRecord>;
  chargerColumns: BatteryColumn[];
  branchTransfers: BranchTransfer[];
}

function buildOrCarryForwardChargerLedger(
  allLedgers: Record<string, DayRecord>,
  branchId: string,
  targetDate: string,
  columns: BatteryColumn[]
): DayRecord {
  const key = getBatteryRecordKey(branchId, targetDate);
  const existing = allLedgers[key];
  const cols = columns.length > 0 ? columns : DEFAULT_CHARGER_COLUMNS;
  if (existing) {
    return {
      ...existing,
      branchId,
      date: targetDate,
      stock: { ...(existing.stock || {}) },
      inStock: { ...(existing.inStock || {}) },
      inCause: { ...(existing.inCause || {}) },
      outStock: { ...(existing.outStock || {}) },
      outCause: { ...(existing.outCause || {}) },
      transactions: Array.isArray(existing.transactions) ? [...existing.transactions] : [],
    };
  }

  const parseD = (d: string) => {
    const parts = String(d || '').split('-');
    if (parts.length !== 3) return '';
    return `${parts[2]}-${parts[1]}-${parts[0]}`;
  };
  const targetIso = parseD(targetDate);
  const branchEntries = Object.entries(allLedgers || {})
    .filter(([k, r]) => (r?.branchId || parseBatteryRecordKey(k).branchId) === branchId && r?.date)
    .map(([, r]) => r)
    .filter((r) => !targetIso || parseD(r.date) <= targetIso)
    .sort((a, b) => parseD(a.date).localeCompare(parseD(b.date)));

  const stock: Record<string, number> = {};
  const inStock: Record<string, number> = {};
  const inCause: Record<string, string> = {};
  const outStock: Record<string, number> = {};
  const outCause: Record<string, string> = {};
  const prev = branchEntries.length > 0 ? branchEntries[branchEntries.length - 1] : null;
  cols.forEach((c) => {
    const closing = prev
      ? Number(prev.stock?.[c.id] || 0) + Number(prev.inStock?.[c.id] || 0) + Number(prev.outStock?.[c.id] || 0)
      : 0;
    stock[c.id] = Math.max(0, closing);
    inStock[c.id] = 0;
    inCause[c.id] = '';
    outStock[c.id] = 0;
    outCause[c.id] = '';
  });
  return {
    date: targetDate,
    branchId,
    stock,
    inStock,
    inCause,
    outStock,
    outCause,
    repairInCause: '',
    repairOutCause: '',
    totalInCause: '',
    totalOutCause: '',
    transactions: [],
    lastModified: new Date().toISOString(),
  };
}

async function withAtomicChargerBoxStore<T>(
  reason: string,
  fn: (store: ChargerBoxStoreSnapshot) => Promise<{
    updates: Array<{ key: string; value: any }>;
    value: T;
  }>,
  options?: {
    includeBranchTransfers?: boolean;
    afterWrites?: (value: T) => Promise<void>;
  }
): Promise<{ value: T; persistedToRemote: boolean; remoteError?: string }> {
  const lockKeys = options?.includeBranchTransfers
    ? ['meta:branch_transfers', 'atomic:charger_box_store', 'meta:charger_ledgers', 'meta:charger_serials']
    : ['atomic:charger_box_store', 'meta:charger_ledgers', 'meta:charger_serials'];

  return withOrderedDbKeyLocks(lockKeys, async () => {
    await assertRemoteDbReadyIfConfigured();

    // Direct PostgreSQL: real ACID transaction + canonical cross-instance advisory locks + FOR UPDATE row locks
    if (isPostgresConnected && pgPool) {
      const runWithClient = async (client: pg.PoolClient, ctx?: PgTxContext | null) => {
        await ensurePgSharedMaintenanceLock(client, ctx, `charger_box:${reason}`);
        const metaKeys = [
          'charger_boxes',
          'charger_box_transactions',
          'charger_serials',
          'charger_ledgers',
          'charger_columns',
          'branch_transfers',
        ];
        const res = await client.query(
          'SELECT key, data FROM battery_metadata WHERE key = ANY($1::text[]) FOR UPDATE',
          [metaKeys]
        );
        const rawMap: Record<string, any> = {};
        (res.rows || []).forEach((r: any) => {
          rawMap[r.key] = typeof r.data === 'string' ? JSON.parse(r.data) : r.data;
        });

        const snapshot: ChargerBoxStoreSnapshot = {
          chargerBoxes:
            rawMap.charger_boxes && typeof rawMap.charger_boxes === 'object' && !Array.isArray(rawMap.charger_boxes)
              ? rawMap.charger_boxes
              : {},
          chargerBoxTransactions: Array.isArray(rawMap.charger_box_transactions)
            ? rawMap.charger_box_transactions
            : [],
          chargerSerials:
            rawMap.charger_serials && typeof rawMap.charger_serials === 'object' && !Array.isArray(rawMap.charger_serials)
              ? rawMap.charger_serials
              : {},
          chargerLedgers:
            rawMap.charger_ledgers && typeof rawMap.charger_ledgers === 'object' && !Array.isArray(rawMap.charger_ledgers)
              ? rawMap.charger_ledgers
              : {},
          chargerColumns:
            Array.isArray(rawMap.charger_columns) && rawMap.charger_columns.length > 0
              ? rawMap.charger_columns
              : DEFAULT_CHARGER_COLUMNS,
          branchTransfers: Array.isArray(rawMap.branch_transfers) ? rawMap.branch_transfers : [],
        };

        const out = await fn(snapshot);
        for (const entry of out.updates) {
          await client.query(
            `INSERT INTO battery_metadata (key, data, updated_at)
             VALUES ($1, $2, NOW())
             ON CONFLICT (key) DO UPDATE SET data = $2, updated_at = NOW()`,
            [entry.key, JSON.stringify(entry.value)]
          );
        }
        if (options?.afterWrites) {
          await options.afterWrites(out.value);
        }
        return out;
      };

      const activeTx = pgTxStorage.getStore();
      if (activeTx) {
        try {
          const out = await withPgSavepoint(() => runWithClient(activeTx.client, activeTx));
          lastVerifiedAt = new Date().toISOString();
          supabaseLastError = '';
          scheduleCloudSpaceBackup(reason);
          return { value: out.value, persistedToRemote: true };
        } catch (err: any) {
          maybeRethrowPgConflictError(err, `charger_box:${reason}`);
          throw err;
        }
      }

      const client = await pgPool.connect();
      const txCtx: PgTxContext = {
        client,
        heldLocks: new Set(inProcessLockStorage.getStore() || []),
        savepointSeq: 0,
        aborted: false,
        pendingTombstones: [],
      };
      try {
        await client.query('BEGIN');
        const out = await pgTxStorage.run(txCtx, () => runWithClient(client, txCtx));
        await client.query('COMMIT');
        if (txCtx.pendingTombstones.length > 0) {
          for (const tb of txCtx.pendingTombstones) {
            memoryTombstones.unshift(tb);
          }
          if (memoryTombstones.length > MAX_TOMBSTONES) {
            memoryTombstones = memoryTombstones.slice(0, MAX_TOMBSTONES);
          }
          setTombstonesTracked(memoryTombstones.length);
        }
        lastVerifiedAt = new Date().toISOString();
        supabaseLastError = '';
        scheduleCloudSpaceBackup(reason);
        return { value: out.value, persistedToRemote: true };
      } catch (err: any) {
        await client.query('ROLLBACK').catch(() => {});
        maybeRethrowPgConflictError(err, `charger_box:${reason}`);
        throw err;
      } finally {
        client.release();
      }
    }

    // Supabase REST or Local JSON fallback
    const [boxes, boxTxs, serials, ledgers, cols, transfers] = await Promise.all([
      getChargerBoxes(),
      getChargerBoxTransactions(),
      getAllChargerSerials(),
      getAllChargerLedgers(),
      getChargerColumns(),
      readRawBranchTransfers(),
    ]);

    const out = await fn({
      chargerBoxes: boxes,
      chargerBoxTransactions: boxTxs,
      chargerSerials: serials,
      chargerLedgers: ledgers,
      chargerColumns: cols.length > 0 ? cols : DEFAULT_CHARGER_COLUMNS,
      branchTransfers: transfers,
    });

    if (out.updates.length === 0) {
      if (options?.afterWrites) {
        await options.afterWrites(out.value);
      }
      return { value: out.value, persistedToRemote: isRemoteDbConfigured() };
    }

    const writeRes = await writeMetadataBatch(out.updates, reason);
    if (options?.afterWrites && (!isStrictRemoteRequired() || writeRes.persistedToRemote)) {
      await options.afterWrites(out.value);
    }
    return {
      value: out.value,
      persistedToRemote: writeRes.persistedToRemote,
      remoteError: writeRes.remoteError,
    };
  });
}

export async function getChargerBoxes(): Promise<Record<string, ChargerBox>> {
  const remoteMap = await readMetadataMap<ChargerBox>('charger_boxes');
  if (remoteMap !== null) {
    const clean: Record<string, ChargerBox> = {};
    Object.entries(remoteMap).forEach(([k, v]) => {
      if (v && (v.id || v.boxCode)) clean[v.id || k] = v;
    });
    return clean;
  }
  const local = readLocalFile();
  return local.chargerBoxes || {};
}

export async function getChargerBoxTransactions(): Promise<ChargerBoxTransaction[]> {
  if (isPostgresConnected && pgPool) {
    const res = await pgQueryWithRetry(
      "SELECT data FROM battery_metadata WHERE key = 'charger_box_transactions'"
    );
    recordSupabaseMetaReadSnapshot('charger_box_transactions', res.rows.length > 0, res.rows[0]?.data);
    if (res.rows.length > 0 && res.rows[0].data) {
      const parsed = typeof res.rows[0].data === 'string' ? JSON.parse(res.rows[0].data) : res.rows[0].data;
      return Array.isArray(parsed) ? parsed : [];
    }
    return [];
  }
  if (isSupabaseReady && supabaseClient) {
    const { data, error } = await supabaseClient
      .from('battery_metadata')
      .select('data')
      .eq('key', 'charger_box_transactions')
      .maybeSingle();
    if (error) throw new Error(error.message || 'Failed to read charger_box_transactions');
    recordSupabaseMetaReadSnapshot('charger_box_transactions', Boolean(data?.data), data?.data);
    if (!data?.data) return [];
    const parsed = typeof data.data === 'string' ? JSON.parse(data.data) : data.data;
    return Array.isArray(parsed) ? parsed : [];
  }
  const local = readLocalFile();
  return Array.isArray(local.chargerBoxTransactions) ? local.chargerBoxTransactions : [];
}

export async function getNextChargerBoxCode(): Promise<string> {
  // Automatic charger box number generation is permanently disabled.
  // Users must always enter the actual physical charger box number.
  return '';
}

export async function getChargerBoxSummaries(): Promise<{
  boxes: ChargerBoxSummary[];
  transactions: ChargerBoxTransaction[];
  looseChargerSerials: BatterySerialItem[];
}> {
  const [boxesMap, serialsMap, transactions, transfers] = await Promise.all([
    getChargerBoxes(),
    getAllChargerSerials(),
    getChargerBoxTransactions(),
    readRawBranchTransfers(),
  ]);

  const pendingChargerSerials = new Set<string>();

  transfers.forEach((trf) => {
    if (!trf || trf.category !== 'charger' || trf.status === 'received') return;
    (trf.items || []).forEach((it) => {
      if (!it || it.received || it.discarded) return;
      (it.serialNos || []).forEach((sn) => pendingChargerSerials.add(normalizeChargerSerial(sn)));
    });
  });

  // Never include empty / zero-active-serial boxes in active inventory, listings, search, or counts.
  const boxes = Object.values(boxesMap)
    .map((b) => computeChargerBoxSummary(b, serialsMap, pendingChargerSerials))
    .filter((b) => isChargerBoxActive(b))
    .sort((a, b) => Date.parse(b.updatedAt || b.createdAt || '') - Date.parse(a.updatedAt || a.createdAt || ''));

  const boxedSerialSet = new Set<string>();
  boxes.forEach((b) => {
    (b.serialNos || []).forEach((s) => boxedSerialSet.add(normalizeChargerSerial(s)));
  });

  const looseChargerSerials = Object.values(serialsMap).filter((s) => {
    if (!s || !s.serialNo) return false;
    return !boxedSerialSet.has(normalizeChargerSerial(s.serialNo));
  });

  return { boxes, transactions, looseChargerSerials };
}

export async function validateChargerBoxSerials(params: {
  serials: unknown[];
  branchId: string;
  autoCreateBoxes?: boolean;
}) {
  const [existingSerials, existingBoxes] = await Promise.all([
    getAllChargerSerials(),
    getChargerBoxes(),
  ]);
  const rows = (Array.isArray(params.serials) ? params.serials : []).map((value, idx) => ({
    rowNumber: idx + 1,
    value,
  }));
  return validateChargerSerialBatch(
    rows,
    existingSerials,
    existingBoxes,
    params.branchId || DEFAULT_BRANCH_ID,
    params.autoCreateBoxes !== false
  );
}

async function syncChargerBoxesForIndividualMovement(
  movedSerials: BatterySerialItem[],
  movementType: 'individual_outward' | 'individual_inward',
  latestSerialsMap: Record<string, BatterySerialItem>,
  actorLoginId: string,
  date: string
): Promise<{
  persistedToRemote: boolean;
  remoteError?: string;
  updatedBoxes?: Record<string, ChargerBox>;
  updatedTransactions?: ChargerBoxTransaction[];
}> {
  const boxes = await getChargerBoxes();
  if (!boxes || Object.keys(boxes).length === 0) {
    return { persistedToRemote: true };
  }

  const serialToBoxId = new Map<string, string>();
  Object.values(boxes).forEach((box) => {
    (box.serialNos || []).forEach((sn) => {
      serialToBoxId.set(normalizeChargerSerial(sn), box.id);
    });
  });

  const affected = new Map<string, string[]>();
  movedSerials.forEach((item) => {
    const norm = normalizeChargerSerial(item.serialNo);
    const boxId = item.boxId || serialToBoxId.get(norm);
    if (!boxId || !boxes[boxId]) return;
    const list = affected.get(boxId) || [];
    list.push(norm);
    affected.set(boxId, list);
  });
  if (affected.size === 0) {
    return { persistedToRemote: true };
  }

  const now = new Date().toISOString();
  const nextBoxes = { ...boxes };
  const nextTx = [...(await getChargerBoxTransactions())];
  const removedBoxes: ChargerBox[] = [];

  affected.forEach((serialList, boxId) => {
    const box = nextBoxes[boxId];
    const summary = computeChargerBoxSummary(box, latestSerialsMap);
    nextTx.unshift({
      id: `btx_ind_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      boxId: box.id,
      boxCode: box.boxCode,
      transactionType: movementType,
      sourceBranchId: box.branchId,
      remarks: `${serialList.length} individual charger(s) ${
        movementType === 'individual_outward' ? 'outwarded' : 'inwarded'
      } — box status updated to ${summary.status.toUpperCase()} (${summary.availableCount}/${summary.totalCount} available)`,
      serialNos: serialList,
      quantity: serialList.length,
      date,
      performedBy: actorLoginId || 'system',
      status: 'completed',
      createdAt: now,
    });
    if (!isChargerBoxActive(summary)) {
      delete nextBoxes[boxId];
      removedBoxes.push(box);
      nextTx.unshift(
        buildBoxRemovedTransaction(
          box,
          `Box ${box.boxCode} automatically removed from active inventory after reaching zero active serials. Historical transactions preserved.`,
          now,
          actorLoginId || 'system',
          date
        )
      );
    } else {
      nextBoxes[boxId] = {
        ...box,
        status: summary.status,
        updatedAt: now,
      };
    }
  });

  const trimmedTx = nextTx.slice(0, 1000);
  const res = await writeMetadataBatch(
    [
      { key: 'charger_boxes', value: nextBoxes },
      { key: 'charger_box_transactions', value: trimmedTx },
    ],
    `syncChargerBoxesForIndividualMovement:${movementType}`
  );
  if (!res.persistedToRemote && (isStrictRemoteRequired() || pgTxStorage.getStore())) {
    const activeTx = pgTxStorage.getStore();
    if (activeTx) {
      activeTx.aborted = true;
    }
    throw new Error(
      res.remoteError || 'Failed to synchronize charger box state after individual charger movement'
    );
  }
  for (const removedBox of removedBoxes) {
    try {
      await recordSyncTombstone('charger_box', removedBox.id, removedBox.branchId, 'charger');
    } catch (err: any) {
      if (isStrictRemoteRequired()) {
        throw new Error(err?.message || 'Tombstone persistence failed');
      }
    }
  }
  return {
    persistedToRemote: res.persistedToRemote,
    remoteError: res.remoteError,
    updatedBoxes: nextBoxes,
    updatedTransactions: trimmedTx,
  };
}

export async function createAndInwardChargerBox(
  input: {
    boxCode?: string;
    boxName?: string;
    modelId: string;
    modelName?: string;
    branchId: string;
    serialNos: string[];
    supplier?: string;
    referenceNo?: string;
    inwardDate: string;
    remarks?: string;
  },
  actorLoginId?: string
): Promise<{
  box: ChargerBox;
  summary: ChargerBoxSummary;
  transaction: ChargerBoxTransaction;
  updatedLedger: DayRecord;
  serials: BatterySerialItem[];
  boxes: Record<string, ChargerBox>;
  transactions: ChargerBoxTransaction[];
  ledgers: Record<string, DayRecord>;
  serialsMap: Record<string, BatterySerialItem>;
  persistedToRemote: boolean;
  remoteError?: string;
}> {
  const branchId = String(input.branchId || '').trim();
  const modelId = String(input.modelId || '').trim();
  const inwardDate = String(input.inwardDate || '').trim() || getIndianTodayDateServer();
  const cleanActor = actorLoginId ? String(actorLoginId).trim().toLowerCase() : 'system';

  if (!branchId || !BRANCHES.some((b) => b.id === branchId)) {
    throw createSerialCapacityError('A valid destination branch is required.');
  }
  if (!modelId) {
    throw createSerialCapacityError('A valid charger model is required.');
  }
  const rawSerials = Array.isArray(input.serialNos) ? input.serialNos : [];
  if (rawSerials.length !== CHARGER_BOX_CAPACITY) {
    throw createSerialCapacityError(
      `A complete charger box must contain exactly ${CHARGER_BOX_CAPACITY} serial numbers (received ${rawSerials.length}).`
    );
  }

  const boxCodeCheck = validateChargerBoxCodeInput(input.boxCode);
  if (boxCodeCheck.error) {
    const err = new Error(boxCodeCheck.error) as Error & { statusCode: number };
    err.statusCode = 400;
    throw err;
  }
  const boxCode = boxCodeCheck.normalized;

  const out = await withAtomicChargerBoxStore('createAndInwardChargerBox', async (store) => {
    const validation = validateChargerSerialBatch(
      rawSerials.map((v, idx) => ({ rowNumber: idx + 1, value: v })),
      store.chargerSerials,
      store.chargerBoxes,
      branchId,
      true
    );

    if (validation.allIssues.length > 0 || validation.validSerials.length !== CHARGER_BOX_CAPACITY) {
      const firstIssue = validation.allIssues[0]?.message || 'Invalid serial numbers in box.';
      const err = new Error(
        `Box creation rejected (${validation.allIssues.length} issue(s)): ${firstIssue}`
      ) as Error & { statusCode: number; issues?: any[] };
      err.statusCode = 400;
      err.issues = validation.allIssues;
      throw err;
    }

    const prunedLegacy = pruneInactiveLegacyChargerBoxes(store.chargerBoxes, store.chargerSerials);
    const conflict = Object.values(prunedLegacy.nextBoxes).some(
      (b) => isChargerBoxActive(b) && normalizeChargerBoxCode(b.boxCode || b.id) === boxCode
    );
    if (conflict) {
      const conflictErr = new Error(
        `Charger box number "${boxCode}" already exists in active inventory. Enter a different physical box number.`
      ) as Error & { statusCode: number };
      conflictErr.statusCode = 409;
      throw conflictErr;
    }

    const colMatch = store.chargerColumns.find((c) => c.id === modelId);
    const modelName = String(input.modelName || colMatch?.name || modelId).trim();
    const branchName = BRANCHES.find((b) => b.id === branchId)?.name || branchId;
    const now = new Date().toISOString();
    const cleanSerials = validation.validSerials;

    const box: ChargerBox = {
      id: boxCode,
      boxCode,
      boxName: (input.boxName && input.boxName.trim()) || `${boxCode} (${modelName})`,
      productType: 'charger',
      modelId,
      modelName,
      capacity: CHARGER_BOX_CAPACITY,
      branchId,
      status: 'full',
      serialNos: cleanSerials,
      supplier: input.supplier?.trim() || undefined,
      referenceNo: input.referenceNo?.trim() || undefined,
      inwardDate,
      remarks: input.remarks?.trim() || undefined,
      createdBy: cleanActor,
      createdAt: now,
      updatedAt: now,
    };

    const causeStr = [
      `Box Inward ${boxCode} (${CHARGER_BOX_CAPACITY} ${modelName} chargers)`,
      input.supplier?.trim() ? `Supplier: ${input.supplier.trim()}` : '',
      input.referenceNo?.trim() ? `Ref: ${input.referenceNo.trim()}` : '',
      input.remarks?.trim() || '',
    ]
      .filter(Boolean)
      .join(' · ');

    const nextSerials = { ...store.chargerSerials };
    const createdSerialItems: BatterySerialItem[] = [];
    for (const sn of cleanSerials) {
      const prev = nextSerials[sn];
      const hist: BatteryMovementEvent[] = Array.isArray(prev?.history) ? [...prev.history] : [];
      hist.push({
        id: `evt_box_in_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        timestamp: now,
        date: inwardDate,
        type: 'in',
        cause: causeStr,
        partner: input.supplier?.trim() || 'Box Supplier',
        vehicleOrLocation: branchName,
        branchId,
        notes: `Assigned to box ${boxCode}`,
        performedBy: cleanActor,
      });
      const item: BatterySerialItem = {
        serialNo: sn,
        batchNo: modelName,
        modelId,
        modelName,
        branchId,
        boxId: box.id,
        boxCode: box.boxCode,
        status: 'in_stock',
        inwardDate,
        inwardCause: causeStr,
        inwardPartner: input.supplier?.trim() || undefined,
        inwardBy: cleanActor,
        lastUpdatedBy: cleanActor,
        currentHolderOrLocation: branchName,
        history: hist,
      };
      nextSerials[sn] = item;
      createdSerialItems.push(item);
    }

    const ledgerKey = getBatteryRecordKey(branchId, inwardDate);
    const baseLedger = buildOrCarryForwardChargerLedger(store.chargerLedgers, branchId, inwardDate, store.chargerColumns);
    const updatedLedger: DayRecord = {
      ...baseLedger,
      date: inwardDate,
      branchId,
      inStock: {
        ...baseLedger.inStock,
        [modelId]: Number(baseLedger.inStock?.[modelId] || 0) + CHARGER_BOX_CAPACITY,
      },
      inCause: {
        ...baseLedger.inCause,
        [modelId]: baseLedger.inCause?.[modelId]
          ? `${baseLedger.inCause[modelId]}\n${causeStr}`
          : causeStr,
      },
      totalInCause: baseLedger.totalInCause ? `${baseLedger.totalInCause}\n${causeStr}` : causeStr,
      lastModified: now,
      lastModifiedBy: cleanActor,
      isAutoGenerated: false,
      transactions: [
        ...(Array.isArray(baseLedger.transactions) ? baseLedger.transactions : []),
        {
          id: `tx_box_in_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          timestamp: now,
          date: inwardDate,
          branchId,
          category: 'charger' as const,
          action: 'in' as const,
          modelId,
          modelName,
          quantity: CHARGER_BOX_CAPACITY,
          cause: causeStr,
          partner: input.supplier?.trim() || undefined,
          serialNos: cleanSerials,
          performedBy: cleanActor,
        },
      ].slice(-500),
    };

    const nextLedgers = { ...store.chargerLedgers, [ledgerKey]: updatedLedger };
    const healedBoxes = detachSerialsFromChargerBoxesMap(
      prunedLegacy.nextBoxes,
      cleanSerials,
      store.chargerSerials,
      now
    );
    const nextBoxes = { ...healedBoxes.nextBoxes, [box.id]: box };
    const transaction: ChargerBoxTransaction = {
      id: `btx_in_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      boxId: box.id,
      boxCode: box.boxCode,
      transactionType: 'box_inward',
      destinationBranchId: branchId,
      referenceNumber: input.referenceNo?.trim() || undefined,
      partner: input.supplier?.trim() || undefined,
      remarks: causeStr,
      serialNos: cleanSerials,
      quantity: CHARGER_BOX_CAPACITY,
      date: inwardDate,
      performedBy: cleanActor,
      status: 'completed',
      createdAt: now,
    };
    const removalTxs = healedBoxes.removedBoxes.map((b) =>
      buildBoxRemovedTransaction(
        b,
        `Box ${b.boxCode} automatically removed from active inventory after its serials were reassigned. Historical transactions preserved.`,
        now,
        cleanActor,
        inwardDate
      )
    );
    const nextTx = [transaction, ...removalTxs, ...store.chargerBoxTransactions].slice(0, 1000);

    return {
      updates: [
        { key: 'charger_boxes', value: nextBoxes },
        { key: 'charger_box_transactions', value: nextTx },
        { key: 'charger_serials', value: nextSerials },
        { key: 'charger_ledgers', value: nextLedgers },
      ],
      value: {
        box,
        summary: computeChargerBoxSummary(box, nextSerials),
        transaction,
        updatedLedger,
        serials: createdSerialItems,
        boxes: nextBoxes,
        transactions: nextTx,
        ledgers: nextLedgers,
        serialsMap: nextSerials,
      },
    };
  });

  if (!isStrictRemoteRequired() || out.persistedToRemote) {
    mirrorToLocalFile((local) => {
      local.chargerBoxes = out.value.boxes;
      local.chargerBoxTransactions = out.value.transactions;
      local.chargerSerials = out.value.serialsMap;
      local.chargerLedgers = out.value.ledgers;
    });
    await logAudit('CHARGER_BOX_INWARD', {
      boxCode: out.value.box.boxCode,
      branchId,
      modelId,
      quantity: CHARGER_BOX_CAPACITY,
      performedBy: cleanActor,
    });
  }

  return {
    ...out.value,
    persistedToRemote: out.persistedToRemote,
    remoteError: out.remoteError,
  };
}

export async function bulkInwardChargerExcel(
  input: {
    serialNos?: string[];
    boxCodes?: string[];
    boxGroups?: Array<{ boxCode?: string; boxCodes?: string[]; boxName?: string; serialNos: string[] }>;
    modelId: string;
    modelName?: string;
    branchId: string;
    supplier?: string;
    referenceNo?: string;
    inwardDate: string;
    remarks?: string;
    autoCreateBoxes?: boolean;
  },
  actorLoginId?: string
): Promise<{
  createdBoxes: ChargerBox[];
  looseSerials: string[];
  totalInwarded: number;
  updatedLedger: DayRecord;
  boxes: Record<string, ChargerBox>;
  transactions: ChargerBoxTransaction[];
  ledgers: Record<string, DayRecord>;
  serialsMap: Record<string, BatterySerialItem>;
  persistedToRemote: boolean;
  remoteError?: string;
}> {
  const branchId = String(input.branchId || '').trim();
  const modelId = String(input.modelId || '').trim();
  const inwardDate = String(input.inwardDate || '').trim() || getIndianTodayDateServer();
  const cleanActor = actorLoginId ? String(actorLoginId).trim().toLowerCase() : 'system';
  const autoCreateBoxes = input.autoCreateBoxes !== false;

  if (!branchId || !BRANCHES.some((b) => b.id === branchId)) {
    throw createSerialCapacityError('A valid destination branch is required.');
  }
  if (!modelId) {
    throw createSerialCapacityError('A valid charger model is required.');
  }
  const sanitizeBoxName = (raw: unknown): string | undefined => {
    const cleaned = String(raw ?? '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);
    return cleaned || undefined;
  };
  const rawBoxGroups = Array.isArray(input.boxGroups)
    ? input.boxGroups
        .map((g) => ({
          boxCode: g?.boxCode ? normalizeChargerBoxCode(g.boxCode) : undefined,
          boxCodes: Array.isArray(g?.boxCodes)
            ? g.boxCodes.map((c) => normalizeChargerBoxCode(c))
            : undefined,
          boxName: sanitizeBoxName(g?.boxName),
          serialNos: Array.isArray(g?.serialNos) ? g.serialNos : [],
        }))
        .filter((g) => g.serialNos.length > 0)
    : [];
  const hasBoxGroups = rawBoxGroups.length > 0;
  const rawSerials = hasBoxGroups
    ? rawBoxGroups.flatMap((g) => g.serialNos)
    : Array.isArray(input.serialNos)
    ? input.serialNos
    : [];
  if (rawSerials.length === 0) {
    throw createSerialCapacityError('At least one valid charger serial number is required.');
  }
  if (rawSerials.length > 3000) {
    throw createSerialCapacityError('Maximum 3,000 charger serial numbers can be imported per batch.');
  }

  const validationRows = hasBoxGroups
    ? rawBoxGroups.flatMap((g, colIndex) => {
        const colLabel = excelColIndexToLabel(colIndex);
        return g.serialNos.map((v, rowIdx) => ({
          rowNumber: rowIdx + 2,
          colIndex,
          colLabel,
          boxName: g.boxName,
          value: v,
        }));
      })
    : rawSerials.map((v, idx) => ({ rowNumber: idx + 1, value: v }));

  const out = await withAtomicChargerBoxStore('bulkInwardChargerExcel', async (store) => {
    const validation = validateChargerSerialBatch(
      validationRows,
      store.chargerSerials,
      store.chargerBoxes,
      branchId,
      autoCreateBoxes
    );
    if (validation.allIssues.length > 0) {
      const firstIssue = validation.allIssues[0]?.message || 'Validation failed.';
      const err = new Error(
        `Excel inward rejected (${validation.allIssues.length} invalid/duplicate/existing serial(s)): ${firstIssue}`
      ) as Error & { statusCode: number; issues?: any[] };
      err.statusCode = 400;
      err.issues = validation.allIssues;
      throw err;
    }

    let boxChunks: Array<{ boxCode?: string; boxName?: string; serialNos: string[] }> = [];
    let looseSerials: string[] = [];
    if (hasBoxGroups) {
      let cursor = 0;
      const normalizedGroups = rawBoxGroups.map((g) => {
        const count = g.serialNos.length;
        const slice = validation.validSerials.slice(cursor, cursor + count);
        cursor += count;
        return { boxCode: g.boxCode, boxCodes: g.boxCodes, boxName: g.boxName, serialNos: slice };
      });
      const partitioned = partitionColumnGroupsIntoBoxes(
        normalizedGroups,
        autoCreateBoxes,
        CHARGER_BOX_CAPACITY
      );
      boxChunks = partitioned.boxChunks;
      looseSerials = partitioned.looseSerials;
    } else {
      const partitioned = partitionSerialsIntoBoxes(
        validation.validSerials,
        autoCreateBoxes,
        CHARGER_BOX_CAPACITY
      );
      boxChunks = partitioned.boxChunks.map((serialNos) => ({ serialNos }));
      looseSerials = partitioned.looseSerials;
    }

    const prunedLegacy = pruneInactiveLegacyChargerBoxes(store.chargerBoxes, store.chargerSerials);
    const requestedBoxCodes = boxChunks.map((chunk, idx) =>
      input.boxCodes && input.boxCodes[idx] !== undefined
        ? input.boxCodes[idx]
        : chunk.boxCode ?? ''
    );
    let validatedBoxCodes: string[] = [];
    if (boxChunks.length > 0) {
      const codeValidation = validateUniqueChargerBoxCodes(
        requestedBoxCodes,
        prunedLegacy.nextBoxes
      );
      if (codeValidation.errors.length > 0) {
        const hasConflict = codeValidation.errors.some((e) => e.reason === 'already_exists');
        const err = new Error(
          `Excel inward rejected: ${codeValidation.errors[0].message}`
        ) as Error & { statusCode: number; boxCodeErrors?: any[] };
        err.statusCode = hasConflict ? 409 : 400;
        err.boxCodeErrors = codeValidation.errors;
        throw err;
      }
      validatedBoxCodes = codeValidation.normalizedCodes;
    }

    const colMatch = store.chargerColumns.find((c) => c.id === modelId);
    const modelName = String(input.modelName || colMatch?.name || modelId).trim();
    const branchName = BRANCHES.find((b) => b.id === branchId)?.name || branchId;
    const now = new Date().toISOString();

    const healedBoxes = detachSerialsFromChargerBoxesMap(
      prunedLegacy.nextBoxes,
      validation.validSerials,
      store.chargerSerials,
      now
    );
    const nextBoxes = { ...healedBoxes.nextBoxes };
    const removalTxs = healedBoxes.removedBoxes.map((b) =>
      buildBoxRemovedTransaction(
        b,
        `Box ${b.boxCode} automatically removed from active inventory after its serials were reassigned during Excel inward. Historical transactions preserved.`,
        now,
        cleanActor,
        inwardDate
      )
    );
    const nextBoxTx = [...removalTxs, ...store.chargerBoxTransactions];
    const nextSerials = { ...store.chargerSerials };
    const createdBoxes: ChargerBox[] = [];

    for (let chunkIdx = 0; chunkIdx < boxChunks.length; chunkIdx += 1) {
      const chunk = boxChunks[chunkIdx];
      const boxCode = validatedBoxCodes[chunkIdx];
      const uploadedBoxName = chunk.boxName;
      const box: ChargerBox = {
        id: boxCode,
        boxCode,
        boxName: uploadedBoxName || `${boxCode} (${modelName})`,
        productType: 'charger',
        modelId,
        modelName,
        capacity: CHARGER_BOX_CAPACITY,
        branchId,
        status: 'full',
        serialNos: chunk.serialNos,
        supplier: input.supplier?.trim() || undefined,
        referenceNo: input.referenceNo?.trim() || undefined,
        inwardDate,
        remarks: input.remarks?.trim() || undefined,
        createdBy: cleanActor,
        createdAt: now,
        updatedAt: now,
      };
      nextBoxes[box.id] = box;
      createdBoxes.push(box);

      const boxCause = [
        `Excel Box Inward ${boxCode}${uploadedBoxName ? ` [${uploadedBoxName}]` : ''} (${chunk.serialNos.length} ${modelName})`,
        input.supplier?.trim() ? `Supplier: ${input.supplier.trim()}` : '',
        input.referenceNo?.trim() ? `Ref: ${input.referenceNo.trim()}` : '',
      ]
        .filter(Boolean)
        .join(' · ');

      for (const sn of chunk.serialNos) {
        const prev = nextSerials[sn];
        const hist: BatteryMovementEvent[] = Array.isArray(prev?.history) ? [...prev.history] : [];
        hist.push({
          id: `evt_xls_box_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          timestamp: now,
          date: inwardDate,
          type: 'in',
          cause: boxCause,
          partner: input.supplier?.trim() || 'Excel Import',
          vehicleOrLocation: branchName,
          branchId,
          notes: uploadedBoxName
            ? `Auto-grouped into ${boxCode} (${uploadedBoxName})`
            : `Auto-grouped into ${boxCode}`,
          performedBy: cleanActor,
        });
        nextSerials[sn] = {
          serialNo: sn,
          batchNo: modelName,
          modelId,
          modelName,
          branchId,
          boxId: box.id,
          boxCode: box.boxCode,
          status: 'in_stock',
          inwardDate,
          inwardCause: boxCause,
          inwardPartner: input.supplier?.trim() || undefined,
          inwardBy: cleanActor,
          lastUpdatedBy: cleanActor,
          currentHolderOrLocation: branchName,
          history: hist,
        };
      }

      nextBoxTx.unshift({
        id: `btx_xls_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        boxId: box.id,
        boxCode: box.boxCode,
        transactionType: 'box_inward',
        destinationBranchId: branchId,
        referenceNumber: input.referenceNo?.trim() || undefined,
        partner: input.supplier?.trim() || undefined,
        remarks: boxCause,
        serialNos: chunk.serialNos,
        quantity: chunk.serialNos.length,
        date: inwardDate,
        performedBy: cleanActor,
        status: 'completed',
        createdAt: now,
      });
    }

    // Handle remaining loose serials
    if (looseSerials.length > 0) {
      const looseCause = [
        `Excel Loose Charger Inward (${looseSerials.length} ${modelName})`,
        input.supplier?.trim() ? `Supplier: ${input.supplier.trim()}` : '',
        input.referenceNo?.trim() ? `Ref: ${input.referenceNo.trim()}` : '',
      ]
        .filter(Boolean)
        .join(' · ');

      for (const sn of looseSerials) {
        const prev = nextSerials[sn];
        const hist: BatteryMovementEvent[] = Array.isArray(prev?.history) ? [...prev.history] : [];
        hist.push({
          id: `evt_xls_loose_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          timestamp: now,
          date: inwardDate,
          type: 'in',
          cause: looseCause,
          partner: input.supplier?.trim() || 'Excel Import',
          vehicleOrLocation: branchName,
          branchId,
          performedBy: cleanActor,
        });
        nextSerials[sn] = {
          serialNo: sn,
          batchNo: modelName,
          modelId,
          modelName,
          branchId,
          status: 'in_stock',
          inwardDate,
          inwardCause: looseCause,
          inwardPartner: input.supplier?.trim() || undefined,
          inwardBy: cleanActor,
          lastUpdatedBy: cleanActor,
          currentHolderOrLocation: branchName,
          history: hist,
        };
      }
    }

    const totalInwarded = validation.validSerials.length;
    const summaryCause = [
      `Excel Charger Inward: ${totalInwarded} ${modelName}`,
      createdBoxes.length > 0
        ? `(${createdBoxes.length} box(es): ${createdBoxes
            .map((b) =>
              b.boxName && b.boxName !== `${b.boxCode} (${modelName})`
                ? `${b.boxCode} (${b.boxName})`
                : b.boxCode
            )
            .join(', ')}${looseSerials.length > 0 ? ` + ${looseSerials.length} loose` : ''})`
        : '(loose chargers)',
      input.supplier?.trim() ? `Supplier: ${input.supplier.trim()}` : '',
      input.referenceNo?.trim() ? `Ref: ${input.referenceNo.trim()}` : '',
    ]
      .filter(Boolean)
      .join(' ');

    const ledgerKey = getBatteryRecordKey(branchId, inwardDate);
    const baseLedger = buildOrCarryForwardChargerLedger(store.chargerLedgers, branchId, inwardDate, store.chargerColumns);
    const updatedLedger: DayRecord = {
      ...baseLedger,
      date: inwardDate,
      branchId,
      inStock: {
        ...baseLedger.inStock,
        [modelId]: Number(baseLedger.inStock?.[modelId] || 0) + totalInwarded,
      },
      inCause: {
        ...baseLedger.inCause,
        [modelId]: baseLedger.inCause?.[modelId]
          ? `${baseLedger.inCause[modelId]}\n${summaryCause}`
          : summaryCause,
      },
      totalInCause: baseLedger.totalInCause ? `${baseLedger.totalInCause}\n${summaryCause}` : summaryCause,
      lastModified: now,
      lastModifiedBy: cleanActor,
      isAutoGenerated: false,
      transactions: [
        ...(Array.isArray(baseLedger.transactions) ? baseLedger.transactions : []),
        {
          id: `tx_xls_in_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          timestamp: now,
          date: inwardDate,
          branchId,
          category: 'charger' as const,
          action: 'in' as const,
          modelId,
          modelName,
          quantity: totalInwarded,
          cause: summaryCause,
          partner: input.supplier?.trim() || undefined,
          serialNos: validation.validSerials,
          performedBy: cleanActor,
        },
      ].slice(-500),
    };
    const nextLedgers = { ...store.chargerLedgers, [ledgerKey]: updatedLedger };
    const trimmedTx = nextBoxTx.slice(0, 1000);

    return {
      updates: [
        { key: 'charger_boxes', value: nextBoxes },
        { key: 'charger_box_transactions', value: trimmedTx },
        { key: 'charger_serials', value: nextSerials },
        { key: 'charger_ledgers', value: nextLedgers },
      ],
      value: {
        createdBoxes,
        looseSerials,
        totalInwarded,
        updatedLedger,
        boxes: nextBoxes,
        transactions: trimmedTx,
        ledgers: nextLedgers,
        serialsMap: nextSerials,
      },
    };
  });

  if (!isStrictRemoteRequired() || out.persistedToRemote) {
    mirrorToLocalFile((local) => {
      local.chargerBoxes = out.value.boxes;
      local.chargerBoxTransactions = out.value.transactions;
      local.chargerSerials = out.value.serialsMap;
      local.chargerLedgers = out.value.ledgers;
    });
    await logAudit('CHARGER_EXCEL_INWARD', {
      branchId,
      modelId,
      totalInwarded: out.value.totalInwarded,
      boxesCreated: out.value.createdBoxes.length,
      looseCount: out.value.looseSerials.length,
      performedBy: cleanActor,
    });
  }

  return {
    ...out.value,
    persistedToRemote: out.persistedToRemote,
    remoteError: out.remoteError,
  };
}

export async function outwardChargerBox(
  input: {
    boxId: string;
    sourceBranchId: string;
    mode: 'transfer' | 'dispatch';
    destinationBranchId?: string;
    purpose?: string;
    partner?: string;
    referenceNo?: string;
    date: string;
    remarks?: string;
  },
  actorLoginId?: string
): Promise<{
  box: ChargerBox;
  summary: ChargerBoxSummary;
  transaction: ChargerBoxTransaction;
  createdTransfer?: BranchTransfer;
  updatedLedger: DayRecord;
  boxes: Record<string, ChargerBox>;
  transactions: ChargerBoxTransaction[];
  transfers: BranchTransfer[];
  ledgers: Record<string, DayRecord>;
  serialsMap: Record<string, BatterySerialItem>;
  persistedToRemote: boolean;
  remoteError?: string;
}> {
  const boxId = String(input.boxId || '').trim();
  const sourceBranchId = String(input.sourceBranchId || '').trim();
  const date = String(input.date || '').trim() || getIndianTodayDateServer();
  const mode = input.mode === 'transfer' ? 'transfer' : 'dispatch';
  const destinationBranchId = input.destinationBranchId ? String(input.destinationBranchId).trim() : '';
  const cleanActor = actorLoginId ? String(actorLoginId).trim().toLowerCase() : 'system';

  if (!boxId) throw createSerialCapacityError('Box ID is required.');
  if (mode === 'transfer') {
    if (!destinationBranchId || !BRANCHES.some((b) => b.id === destinationBranchId)) {
      throw createSerialCapacityError('A valid destination branch is required for full-box transfer.');
    }
    if (destinationBranchId === sourceBranchId) {
      throw createSerialCapacityError('Source and destination branches must be different.');
    }
  }

  const out = await withAtomicChargerBoxStore(
    'outwardChargerBox',
    async (store) => {
    const box = store.chargerBoxes[boxId] || Object.values(store.chargerBoxes).find((b) => b.boxCode === boxId);
    if (!box) {
      const err = new Error(`Charger box "${boxId}" not found.`) as Error & { statusCode: number };
      err.statusCode = 404;
      throw err;
    }
    if (box.branchId !== sourceBranchId) {
      const err = new Error(
        `Charger box ${box.boxCode} belongs to ${box.branchId}, not ${sourceBranchId}.`
      ) as Error & { statusCode: number };
      err.statusCode = 409;
      throw err;
    }

    const pendingSerials = new Set<string>();
    store.branchTransfers.forEach((trf) => {
      if (!trf || trf.category !== 'charger' || trf.status === 'received') return;
      (trf.items || []).forEach((it) => {
        if (it && !it.received && !it.discarded) {
          (it.serialNos || []).forEach((sn) => pendingSerials.add(normalizeChargerSerial(sn)));
        }
      });
    });

    const summary = computeChargerBoxSummary(box, store.chargerSerials, pendingSerials);
    if (box.status === 'in_transit' || summary.inTransitCount > 0) {
      const err = new Error(
        `Charger box ${box.boxCode} is already in transit and cannot be outwarded again.`
      ) as Error & { statusCode: number };
      err.statusCode = 409;
      throw err;
    }
    if (box.serialNos.length !== CHARGER_BOX_CAPACITY || summary.availableCount !== CHARGER_BOX_CAPACITY) {
      const err = new Error(
        `Complete box outward blocked: box ${box.boxCode} only has ${summary.availableCount}/${CHARGER_BOX_CAPACITY} chargers available (status: ${summary.status}). Only FULL 30-charger boxes can be outwarded as a complete box.`
      ) as Error & { statusCode: number };
      err.statusCode = 409;
      throw err;
    }

    const now = new Date().toISOString();
    const fromBranch = BRANCHES.find((b) => b.id === sourceBranchId);
    const toBranch = mode === 'transfer' ? BRANCHES.find((b) => b.id === destinationBranchId) : undefined;
    const referenceNumber =
      (input.referenceNo && input.referenceNo.trim()) ||
      `TR-BOX-${Date.now().toString(36).toUpperCase()}`;
    const targetLabel =
      mode === 'transfer'
        ? toBranch?.name || destinationBranchId
        : input.purpose?.trim() || input.partner?.trim() || 'Direct Outward / Sale';

    const causeStr = [
      mode === 'transfer'
        ? `Full Box Transfer ${box.boxCode} → ${targetLabel}`
        : `Full Box Outward ${box.boxCode} (${targetLabel})`,
      `Ref: ${referenceNumber}`,
      input.remarks?.trim() || '',
    ]
      .filter(Boolean)
      .join(' · ');

    const serialNos = box.serialNos.map((s) => normalizeChargerSerial(s));
    const nextSerials = { ...store.chargerSerials };

    for (const sn of serialNos) {
      const prevSer = nextSerials[sn];
      if (!prevSer || prevSer.status !== 'in_stock' || (prevSer.branchId || DEFAULT_BRANCH_ID) !== sourceBranchId) {
        const err = new Error(
          `Atomic check failed: charger serial "${sn}" in box ${box.boxCode} is not available at ${fromBranch?.name || sourceBranchId}.`
        ) as Error & { statusCode: number };
        err.statusCode = 409;
        throw err;
      }
      const hist: BatteryMovementEvent[] = Array.isArray(prevSer.history) ? [...prevSer.history] : [];
      hist.push({
        id: `evt_box_out_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        timestamp: now,
        date,
        type: 'out',
        cause: causeStr,
        partner: input.partner?.trim() || targetLabel,
        vehicleOrLocation: targetLabel,
        branchId: sourceBranchId,
        notes: causeStr,
        performedBy: cleanActor,
      });
      nextSerials[sn] = {
        ...prevSer,
        serialNo: sn,
        status: 'dispatched',
        outwardDate: date,
        outwardCause: causeStr,
        outwardPartner: input.partner?.trim() || targetLabel,
        outwardBy: cleanActor,
        lastUpdatedBy: cleanActor,
        currentHolderOrLocation: targetLabel,
        history: hist,
      };
    }

    const ledgerKey = getBatteryRecordKey(sourceBranchId, date);
    const baseLedger = buildOrCarryForwardChargerLedger(store.chargerLedgers, sourceBranchId, date, store.chargerColumns);
    const updatedLedger: DayRecord = {
      ...baseLedger,
      date,
      branchId: sourceBranchId,
      outStock: {
        ...baseLedger.outStock,
        [box.modelId]: Number(baseLedger.outStock?.[box.modelId] || 0) - serialNos.length,
      },
      outCause: {
        ...baseLedger.outCause,
        [box.modelId]: baseLedger.outCause?.[box.modelId]
          ? `${baseLedger.outCause[box.modelId]}\n${causeStr}`
          : causeStr,
      },
      totalOutCause: baseLedger.totalOutCause ? `${baseLedger.totalOutCause}\n${causeStr}` : causeStr,
      lastModified: now,
      lastModifiedBy: cleanActor,
      isAutoGenerated: false,
      transactions: [
        ...(Array.isArray(baseLedger.transactions) ? baseLedger.transactions : []),
        {
          id: `tx_box_out_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          timestamp: now,
          date,
          branchId: sourceBranchId,
          category: 'charger' as const,
          action: mode === 'transfer' ? ('transfer_out' as const) : ('out' as const),
          modelId: box.modelId,
          modelName: box.modelName,
          quantity: -serialNos.length,
          cause: causeStr,
          partner: input.partner?.trim() || targetLabel,
          serialNos,
          performedBy: cleanActor,
        },
      ].slice(-500),
    };
    const nextLedgers = { ...store.chargerLedgers, [ledgerKey]: updatedLedger };

    let createdTransfer: BranchTransfer | undefined;
    let nextTransfers = store.branchTransfers;
    if (mode === 'transfer') {
      createdTransfer = {
        id: `trf_box_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        fromBranchId: sourceBranchId,
        fromBranchName: fromBranch?.name || sourceBranchId,
        toBranchId: destinationBranchId,
        toBranchName: toBranch?.name || destinationBranchId,
        date,
        category: 'charger',
        isFullBoxTransfer: true,
        boxId: box.id,
        boxCode: box.boxCode,
        referenceNumber,
        partner: input.partner?.trim() || undefined,
        notes: causeStr,
        status: 'pending',
        createdAt: now,
        createdBy: cleanActor,
        items: [
          {
            id: `item_box_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            modelId: box.modelId,
            modelName: `${box.modelName} (Box ${box.boxCode})`,
            quantity: serialNos.length,
            batchNo: box.boxCode,
            serialNos,
            isFullBox: true,
            boxId: box.id,
            boxCode: box.boxCode,
            notes: causeStr,
            received: false,
          },
        ],
      };
      nextTransfers = [createdTransfer, ...store.branchTransfers];
    }

    const updatedBox: ChargerBox = {
      ...box,
      status: mode === 'transfer' ? 'in_transit' : 'empty',
      activeTransferId: createdTransfer?.id,
      destinationBranchId: mode === 'transfer' ? destinationBranchId : undefined,
      lastTransferDate: date,
      updatedAt: now,
    };
    const nextBoxes = { ...store.chargerBoxes };
    if (mode === 'transfer') {
      nextBoxes[box.id] = updatedBox;
    } else {
      // Full dispatch empties the box — remove it from active inventory immediately while keeping history.
      delete nextBoxes[box.id];
    }

    const transaction: ChargerBoxTransaction = {
      id: `btx_out_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      boxId: box.id,
      boxCode: box.boxCode,
      transactionType: mode === 'transfer' ? 'box_transfer_out' : 'box_outward',
      sourceBranchId,
      destinationBranchId: mode === 'transfer' ? destinationBranchId : undefined,
      referenceNumber,
      transferId: createdTransfer?.id,
      partner: input.partner?.trim() || targetLabel,
      remarks: causeStr,
      serialNos,
      quantity: serialNos.length,
      date,
      performedBy: cleanActor,
      status: mode === 'transfer' ? 'pending' : 'completed',
      createdAt: now,
    };
    const extraRemovalTx =
      mode === 'dispatch'
        ? [
            buildBoxRemovedTransaction(
              box,
              `Box ${box.boxCode} automatically removed from active inventory after full dispatch (${serialNos.length} chargers). Historical transactions preserved.`,
              now,
              cleanActor,
              date
            ),
          ]
        : [];
    const nextTx = [...extraRemovalTx, transaction, ...store.chargerBoxTransactions].slice(0, 1000);

    const updates: Array<{ key: string; value: any }> = [
      { key: 'charger_boxes', value: nextBoxes },
      { key: 'charger_box_transactions', value: nextTx },
      { key: 'charger_serials', value: nextSerials },
      { key: 'charger_ledgers', value: nextLedgers },
    ];
    if (createdTransfer) {
      updates.push({ key: 'branch_transfers', value: nextTransfers });
    }

    return {
      updates,
      value: {
        box: updatedBox,
        summary: computeChargerBoxSummary(updatedBox, nextSerials, mode === 'transfer' ? new Set(serialNos) : undefined),
        transaction,
        createdTransfer,
        updatedLedger,
        boxes: nextBoxes,
        transactions: nextTx,
        transfers: nextTransfers,
        ledgers: nextLedgers,
        serialsMap: nextSerials,
        removedFromActive: mode === 'dispatch',
      },
    };
  }, {
    includeBranchTransfers: true,
    afterWrites: async (val) => {
      if (val.removedFromActive) {
        try {
          await recordSyncTombstone('charger_box', val.box.id, sourceBranchId, 'charger');
        } catch (err: any) {
          if (isStrictRemoteRequired()) {
            throw new Error(err?.message || 'Tombstone persistence failed');
          }
        }
      }
    },
  });

  if (!isStrictRemoteRequired() || out.persistedToRemote) {
    mirrorToLocalFile((local) => {
      local.chargerBoxes = out.value.boxes;
      local.chargerBoxTransactions = out.value.transactions;
      local.chargerSerials = out.value.serialsMap;
      local.chargerLedgers = out.value.ledgers;
      if (out.value.createdTransfer) local.branchTransfers = out.value.transfers;
    });
    await logAudit(mode === 'transfer' ? 'CHARGER_BOX_TRANSFER_OUT' : 'CHARGER_BOX_OUTWARD', {
      boxCode: out.value.box.boxCode,
      sourceBranchId,
      destinationBranchId: destinationBranchId || undefined,
      quantity: CHARGER_BOX_CAPACITY,
      transferId: out.value.createdTransfer?.id,
      performedBy: cleanActor,
    });
  }

  return {
    ...out.value,
    persistedToRemote: out.persistedToRemote,
    remoteError: out.remoteError,
  };
}

// Non-production test adapter hook (strictly blocked when NODE_ENV === 'production')
export function __setDbAdaptersForTesting(opts: {
  pgPool?: any | null;
  isPostgresConnected?: boolean;
  supabaseClient?: any | null;
  isSupabaseReady?: boolean;
  tombstonesTableAvailable?: boolean | null;
  resetTombstoneCache?: boolean;
  resetRpcWarning?: boolean;
}): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Test DB adapters are disabled in production.');
  }
  if ('pgPool' in opts) pgPool = opts.pgPool;
  if ('isPostgresConnected' in opts) isPostgresConnected = Boolean(opts.isPostgresConnected);
  if ('supabaseClient' in opts) supabaseClient = opts.supabaseClient;
  if ('isSupabaseReady' in opts) isSupabaseReady = Boolean(opts.isSupabaseReady);
  if ('tombstonesTableAvailable' in opts) tombstonesTableAvailable = opts.tombstonesTableAvailable ?? null;
  if (opts.resetTombstoneCache) {
    memoryTombstones = [];
    hasLoadedTombstonesFromDb = false;
    nextLocalTombstoneId = 1;
  }
  if (opts.resetRpcWarning) {
    hasWarnedMissingKeysetRpc = false;
  }
}

export async function __runWithDbKeyLockForTesting<T>(
  lockKey: string,
  fn: () => Promise<T>,
  options?: { throwOnAbort?: boolean }
): Promise<T> {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Test lock helper is disabled in production.');
  }
  return withDbKeyLock(lockKey, fn, options);
}

export function __getMemoryTombstonesForTesting(): SyncTombstoneEntry[] {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Test tombstone helper is disabled in production.');
  }
  return deepCloneJson(memoryTombstones);
}

export async function __pgQueryForTesting<R extends pg.QueryResultRow = any>(
  text: string,
  params?: any[]
): Promise<pg.QueryResult<R>> {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Test query helper is disabled in production.');
  }
  return pgQueryWithRetry<R>(text, params);
}

export async function __withPgSavepointForTesting<T>(fn: () => Promise<T>): Promise<T> {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Test savepoint helper is disabled in production.');
  }
  return withPgSavepoint(fn);
}

export function __setRestoreAdaptersForTesting(adapters: RestoreTestAdapters): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Test restore adapters are disabled in production.');
  }
  restoreTestAdapters = { ...adapters };
}

export function __setLocalDataFileForTesting(
  filePath: string | null,
  legacyFilePath?: string | null
): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Test local data file override is disabled in production.');
  }
  dataFileOverride = filePath ? path.resolve(filePath) : null;
  legacyDataFileOverride =
    legacyFilePath === undefined
      ? null
      : legacyFilePath
      ? path.resolve(legacyFilePath)
      : null;
}

export function __setReconciliationAdaptersForTesting(
  adapters: ReconciliationTestAdapters,
  options?: { clearReportCache?: boolean }
): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Test reconciliation adapters are disabled in production.');
  }
  reconciliationTestAdapters = { ...adapters };
  if (options?.clearReportCache) {
    recentReconciliationReports.clear();
  }
}

export function __getCachedReconciliationReportForTesting(reportId: string): {
  reportId: string;
  snapshotVersion: string;
} | null {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Test reconciliation helper is disabled in production.');
  }
  const found = getCachedReconciliationReport(reportId);
  return found ? { reportId: found.reportId, snapshotVersion: found.snapshotVersion } : null;
}





