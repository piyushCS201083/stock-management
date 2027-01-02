import {
  BatteryColumn,
  BatterySerialItem,
  BranchAuthSession,
  BranchCredentialSummary,
  BranchTransfer,
  BranchTransferItem,
  BranchTransferSerialDetail,
  ChargerBox,
  ChargerBoxSummary,
  ChargerBoxTransaction,
  DayRecord,
  DEFAULT_BRANCH_ID,
  FACTORY_BRANCH_ID,
  FactoryResetPreviewCounts,
  ManufacturingRecord,
  ReconciliationCorrectionAction,
  ReconciliationCorrectionAuditRecord,
  ReconciliationReport,
  ReconciliationReportFilter,
  ReconciliationSourceError,
  ResolveAllDiscrepanciesSummary,
  StockCategoryId,
  TeamMember,
  getBatteryRecordKey,
} from '../types/stock';
import {
  loadRecords as loadLocalRecords,
  saveRecords as saveLocalRecords,
  loadColumns as loadLocalColumns,
  saveColumns as saveLocalColumns,
  loadChargerRecords as loadLocalChargerLedgers,
  saveChargerRecords as saveLocalChargerLedgers,
  loadChargerColumns as loadLocalChargerColumns,
  saveChargerColumns as saveLocalChargerColumns,
  loadVehicleRecords as loadLocalVehicleLedgers,
  saveVehicleRecords as saveLocalVehicleLedgers,
  loadVehicleColumns as loadLocalVehicleColumns,
  saveVehicleColumns as saveLocalVehicleColumns,
  loadChassisRecords as loadLocalChassisLedgers,
  saveChassisRecords as saveLocalChassisLedgers,
  loadChassisColumns as loadLocalChassisColumns,
  saveChassisColumns as saveLocalChassisColumns,
  loadMotorRecords as loadLocalMotorLedgers,
  saveMotorRecords as saveLocalMotorLedgers,
  loadMotorColumns as loadLocalMotorColumns,
  saveMotorColumns as saveLocalMotorColumns,
  loadControllerRecords as loadLocalControllerLedgers,
  saveControllerRecords as saveLocalControllerLedgers,
  loadControllerColumns as loadLocalControllerColumns,
  saveControllerColumns as saveLocalControllerColumns,
  loadTeamMembers as loadLocalTeamMembers,
  saveTeamMembers as saveLocalTeamMembers,
  mergeRecordsByTimestamp,
  mergeSerialsByHistory,
  getSerialLatestTimestampMs,
  getLocalResetEpoch,
  getLocalResetDateIST,
  setLocalResetEpoch,
  setLocalResetDateIST,
  clearAllLocalStockStorage,
  prunePreResetRecords,
  prunePreResetSerials,
} from '../utils/storage';

export const DEFAULT_RENDER_BACKEND_URL = 'https://stock-management-hbuv.onrender.com';

// Get base URL from environment or custom runtime override (e.g. from user settings)
export function getApiBaseUrl(): string {
  if (typeof window !== 'undefined') {
    const host = window.location.hostname;
    const isFullStackHost =
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host.endsWith('.run.app') ||
      host.endsWith('.onrender.com');

    const custom = localStorage.getItem('battery_custom_backend_url');
    if (custom && custom.trim()) {
      const cleaned = custom.trim().replace(/\/+$/, '');
      const isBrokenTarget =
        cleaned.includes('supabase.co') ||
        (window.location.protocol === 'https:' && cleaned.startsWith('http://localhost')) ||
        (isFullStackHost && cleaned === DEFAULT_RENDER_BACKEND_URL && !host.endsWith('.onrender.com'));
      if (isBrokenTarget) {
        localStorage.removeItem('battery_custom_backend_url');
      } else if (!isFullStackHost) {
        return cleaned;
      } else {
        // On full-stack hosts, only use custom URL if explicitly different and valid; otherwise prefer built-in
        localStorage.removeItem('battery_custom_backend_url');
      }
    }

    // Full-stack hosts (AI Studio Dev/Shared URL, localhost, Render) already serve /api/* on the same origin
    if (isFullStackHost) {
      return '';
    }
  }

  const envUrl = import.meta.env.VITE_API_BASE_URL;
  if (envUrl && typeof envUrl === 'string' && envUrl.trim()) {
    return envUrl.trim().replace(/\/+$/, '');
  }
  // When running on Vercel (or any production host where frontend is separated from backend)
  if (typeof window !== 'undefined' && window.location.hostname.includes('vercel.app')) {
    return DEFAULT_RENDER_BACKEND_URL;
  }
  // Default to relative /api when hosted together or in local dev proxy
  return '';
}

export function setCustomBackendUrl(url: string) {
  if (typeof window !== 'undefined') {
    if (url && url.trim()) {
      localStorage.setItem('battery_custom_backend_url', url.trim());
    } else {
      localStorage.removeItem('battery_custom_backend_url');
    }
  }
}

// Strictly in-memory session token for Branch / Master access (never written to localStorage)
let activeBranchToken: string | null = null;
let onBranchUnauthorizedCallback: (() => void) | null = null;

export function setApiBranchToken(token: string | null) {
  activeBranchToken = token && token.trim() ? token.trim() : null;
}

export function getApiBranchToken(): string | null {
  return activeBranchToken;
}

export function setOnBranchUnauthorized(cb: (() => void) | null) {
  onBranchUnauthorizedCallback = cb;
}

export function buildBranchHeaders(includeJson = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (includeJson) {
    headers['Content-Type'] = 'application/json';
  }
  if (activeBranchToken) {
    headers['Authorization'] = `Bearer ${activeBranchToken}`;
  }
  return headers;
}

let unauthorizedVerificationPromise: Promise<void> | null = null;

function handleMaybeUnauthorized(res: Response) {
  if (res.status !== 401 || !activeBranchToken) return;
  const tokenAt401 = activeBranchToken;
  if (unauthorizedVerificationPromise) return;
  unauthorizedVerificationPromise = (async () => {
    try {
      const check = await apiGetBranchSession(tokenAt401);
      if (activeBranchToken === tokenAt401 && check.success && !check.authenticated) {
        onBranchUnauthorizedCallback?.();
      }
    } finally {
      unauthorizedVerificationPromise = null;
    }
  })();
}

export interface CloudinaryStatusInfo {
  configured: boolean;
  cloudName?: string;
  folder?: string;
  lastBackupAt?: string;
  lastBackupUrl?: string;
  lastExcelUrl?: string;
  lastSerialExcelUrl?: string;
  lastBackupSource?: 'cloudinary' | 'local_disk';
  lastError?: string;
}

export interface BackendStatus {
  online: boolean;
  engine: string;
  url: string;
  connectionState?: 'supabase_connected' | 'disconnected' | 'local_mode';
  status?: 'connected' | 'disconnected' | 'local_mode';
  storage?: 'postgresql' | 'supabase' | 'local_file';
  storageLocation?: string;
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
  resetEpoch?: string;
  resetDateIST?: string;
  cloudinary?: CloudinaryStatusInfo;
  error?: string;
}

function deriveConnectionState(db: any): 'supabase_connected' | 'disconnected' | 'local_mode' {
  if (
    db?.connectionState === 'supabase_connected' ||
    db?.connectionState === 'disconnected' ||
    db?.connectionState === 'local_mode'
  ) {
    return db.connectionState;
  }
  const remoteConnected = Boolean(
    db?.remoteConnected || db?.supabaseReady || db?.postgresConnected
  );
  if (remoteConnected) return 'supabase_connected';
  if (db?.remoteRequired) return 'disconnected';
  return 'local_mode';
}

function mapHealthResponse(data: any, resolvedUrl: string): BackendStatus {
  const db = data?.db || data || {};
  const hasExplicitDbState = Boolean(
    db?.connectionState === 'supabase_connected' ||
      db?.connectionState === 'disconnected' ||
      db?.connectionState === 'local_mode' ||
      typeof db?.remoteConnected === 'boolean' ||
      typeof db?.postgresConnected === 'boolean' ||
      typeof db?.supabaseReady === 'boolean' ||
      typeof db?.remoteRequired === 'boolean'
  );
  const connectionState = hasExplicitDbState
    ? deriveConnectionState(db)
    : data?.healthy === false || data?.status === 'unavailable' || data?.status === 'degraded'
    ? 'disconnected'
    : 'supabase_connected';
  return {
    online: data?.healthy !== false,
    engine:
      db.engine ||
      (!hasExplicitDbState
        ? data?.healthy === false
          ? 'Unavailable'
          : 'API Online'
        : connectionState === 'disconnected'
        ? 'Disconnected'
        : 'Cloud DBMS'),
    url: resolvedUrl,
    connectionState: hasExplicitDbState ? connectionState : undefined,
    status:
      db.status === 'ok'
        ? 'connected'
        : db.status === 'unavailable'
        ? 'disconnected'
        : db.status || (connectionState === 'supabase_connected' ? 'connected' : connectionState),
    storage: db.storage,
    storageLocation: db.storageLocation,
    postgresConnected: db.postgresConnected,
    remoteConfigured: db.remoteConfigured,
    remoteRequired: db.remoteRequired,
    remoteConnected: db.remoteConnected,
    ephemeralStorageWarning: db.ephemeralStorageWarning,
    hasPostgresUrl: db.hasPostgresUrl,
    supabaseConfigured: db.supabaseConfigured,
    supabaseReady: db.supabaseReady,
    supabaseNeedsSchema: db.supabaseNeedsSchema,
    supabaseNeedsServiceKey: db.supabaseNeedsServiceKey,
    supabaseUsingSecretKey: db.supabaseUsingSecretKey,
    supabaseJwksConfigured: db.supabaseJwksConfigured,
    supabaseLastError: db.supabaseLastError,
    remoteError: db.remoteError || db.supabaseLastError || data?.error,
    lastVerifiedAt: db.lastVerifiedAt || data?.timestamp,
    supabaseProjectRef: db.supabaseProjectRef,
    resetEpoch: db.resetEpoch,
    resetDateIST: db.resetDateIST,
    cloudinary: db.cloudinary,
    error: data?.error || db.remoteError || db.supabaseLastError,
  };
}

let inFlightHealthCheckPromise: Promise<BackendStatus> | null = null;
let lastHealthCache: { value: BackendStatus; at: number } | null = null;

export async function checkBackendHealth(options?: { bypassCache?: boolean }): Promise<BackendStatus> {
  if (!options?.bypassCache && lastHealthCache && Date.now() - lastHealthCache.at < 10000) {
    return lastHealthCache.value;
  }
  if (inFlightHealthCheckPromise) {
    return inFlightHealthCheckPromise;
  }

  const promise: Promise<BackendStatus> = (async (): Promise<BackendStatus> => {
    const base = getApiBaseUrl();
    const candidates = base ? [base, ''] : [''];
    let lastError = 'Cannot reach backend';
    let lastStatus: number | null = null;

    for (const candidateBase of candidates) {
      try {
        const res = await fetch(`${candidateBase}/api/health`, {
          method: 'GET',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
        });

        const data = await safeParseJsonResponse(res);
        if (data && (res.ok || data.db || typeof data.healthy === 'boolean')) {
          if (base && candidateBase === '' && typeof window !== 'undefined') {
            localStorage.removeItem('battery_custom_backend_url');
          }
          let mergedPayload = data;
          // Public /api/health returns only generic availability; fetch minimal DB state
          // from the authenticated endpoint when a branch/master session is active.
          if (activeBranchToken && res.ok) {
            try {
              const syncRes = await fetch(`${candidateBase}/api/sync/status`, {
                method: 'GET',
                cache: 'no-store',
                headers: buildBranchHeaders(false),
              });
              const syncData = await safeParseJsonResponse(syncRes);
              if (syncData && (syncRes.ok || syncData.connectionState)) {
                mergedPayload = { ...data, ...syncData };
              }
            } catch {
              // Keep minimal /api/health availability result if sync status is unreachable
            }
          }
          const mapped = mapHealthResponse(
            mergedPayload,
            candidateBase || (typeof window !== 'undefined' ? window.location.origin : '')
          );
          lastHealthCache = { value: mapped, at: Date.now() };
          return mapped;
        }
        lastStatus = res.status;
        lastError = data?.error || `Server status: ${res.status}`;
      } catch (err: any) {
        lastError = err?.message || 'Cannot reach backend';
      }
    }

    return {
      online: false,
      connectionState: 'disconnected',
      status: 'disconnected',
      engine: lastStatus ? 'Disconnected' : 'Backend Unreachable',
      url: base || (typeof window !== 'undefined' ? window.location.origin : ''),
      error: lastError,
      remoteError: lastError,
    };
  })().finally(() => {
    inFlightHealthCheckPromise = null;
  });

  inFlightHealthCheckPromise = promise;
  return promise;
}

export async function retestBackendConnection(): Promise<BackendStatus> {
  const base = getApiBaseUrl();
  const candidates = base ? [base, ''] : [''];

  for (const candidateBase of candidates) {
    try {
      const res = await fetch(`${candidateBase}/api/db/test`, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
      });
      const data = await safeParseJsonResponse(res);
      if (data && (res.ok || data.db)) {
        if (base && candidateBase === '' && typeof window !== 'undefined') {
          localStorage.removeItem('battery_custom_backend_url');
        }
        return mapHealthResponse(
          data,
          candidateBase || (typeof window !== 'undefined' ? window.location.origin : '')
        );
      }
    } catch {
      // try next candidate or health fallback
    }
  }
  return checkBackendHealth();
}

function evaluateServerPersistence(resOk: boolean, json: any): {
  persistedToServer: boolean;
  persistedToRemote: boolean;
  isLocalMode: boolean;
  canClearPending: boolean;
  connectionState: 'supabase_connected' | 'disconnected' | 'local_mode';
} {
  const success = Boolean(resOk && json?.success);
  const storage = json?.storage;
  const isLocalMode = Boolean(
    success &&
      (storage === 'local_file' || json?.connectionState === 'local_mode') &&
      json?.remoteRequired !== true
  );
  const persistedToRemote = Boolean(
    success && json?.persistedToRemote === true && storage !== 'local_file'
  );
  const connectionState: 'supabase_connected' | 'disconnected' | 'local_mode' = persistedToRemote
    ? 'supabase_connected'
    : isLocalMode
    ? 'local_mode'
    : 'disconnected';
  return {
    persistedToServer: success,
    persistedToRemote,
    isLocalMode,
    // Direct-to-Supabase mode: never leave transactions stuck in a client pending queue
    canClearPending: true,
    connectionState,
  };
}

export type PendingMetadataKey =
  | 'battery_columns'
  | 'charger_columns'
  | 'vehicle_columns'
  | 'chassis_columns'
  | 'motor_columns'
  | 'controller_columns'
  | 'team';

const STORAGE_KEY_PENDING_META = 'battery_pending_meta_sync_v1';
const STORAGE_KEY_PENDING_SYNC = 'battery_pending_sync_keys_v1';

const ALL_LEGACY_PENDING_QUEUE_KEYS = [
  'battery_pending_meta_sync_v1',
  'battery_pending_sync_keys_v1',
  'battery_pending_serial_sync_keys_v1',
  'charger_pending_sync_keys_v1',
  'charger_pending_serial_sync_keys_v1',
  'vehicle_ledger_pending_sync_keys_v1',
  'vehicle_pending_serial_sync_keys_v1',
  'vehicle_pending_sync_keys_v1',
  'chassis_pending_sync_keys_v1',
  'chassis_pending_serial_sync_keys_v1',
  'motor_pending_sync_keys_v1',
  'motor_pending_serial_sync_keys_v1',
  'controller_pending_sync_keys_v1',
  'controller_pending_serial_sync_keys_v1',
];

export function clearAllPendingSyncQueues() {
  try {
    ALL_LEGACY_PENDING_QUEUE_KEYS.forEach((k) => localStorage.removeItem(k));
  } catch {}
}

// Immediately purge any stale pending queues from earlier sessions
clearAllPendingSyncQueues();

export function getPendingMetadataSyncKeys(): PendingMetadataKey[] {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_META);
  } catch {}
  return [];
}

function setPendingMetadataSyncKeys(_keys: PendingMetadataKey[]) {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_META);
  } catch {}
}

export function addPendingMetadataSyncKey(_key: PendingMetadataKey) {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_META);
  } catch {}
}

export function removePendingMetadataSyncKey(_key: PendingMetadataKey) {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_META);
  } catch {}
}

export function getPendingSyncKeys(): string[] {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_SYNC);
  } catch {}
  return [];
}

function setPendingSyncKeys(_keys: string[]) {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_SYNC);
  } catch {}
}

export function addPendingSyncKey(_key: string) {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_SYNC);
  } catch {}
}

export function removePendingSyncKey(_key: string) {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_SYNC);
  } catch {}
}

export interface FetchRecordsWithMetaResult {
  records: Record<string, DayRecord>;
  resetEpoch?: string;
  resetDateIST?: string;
  epochResetTriggered: boolean;
  fromRemote: boolean;
  storage?: string;
  connectionState?: 'supabase_connected' | 'disconnected' | 'local_mode';
  error?: string;
}

export async function apiFetchRecordsWithMeta(
  protectedKeys?: Set<string>,
  options?: { authoritativeServer?: boolean }
): Promise<FetchRecordsWithMetaResult> {
  const base = getApiBaseUrl();
  const localEpoch = getLocalResetEpoch();
  const localResetDate = getLocalResetDateIST();
  const local = prunePreResetRecords(loadLocalRecords(), localEpoch, localResetDate);

  try {
    const res = await fetch(`${base}/api/records`, {
      cache: 'no-store',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    if (res.status === 403) {
      return {
        records: {},
        resetEpoch: localEpoch || undefined,
        resetDateIST: localResetDate || undefined,
        epochResetTriggered: false,
        fromRemote: true,
      };
    }
    const json = await safeParseJsonResponse(res);
    if (res.ok && json?.success && json?.data) {
      const isRemoteStorage = Boolean(
        json.storage !== 'local_file' &&
          json.connectionState !== 'local_mode' &&
          (json.remoteConnected ?? true)
      );
      const remoteEpoch: string | undefined = json.resetEpoch;
      const remoteResetDate: string | undefined = json.resetDateIST;

      if (localEpoch && remoteEpoch && localEpoch !== remoteEpoch) {
        clearAllLocalStockStorage(remoteEpoch, remoteResetDate);
        saveLocalRecords(json.data);
        return {
          records: json.data,
          resetEpoch: remoteEpoch,
          resetDateIST: remoteResetDate,
          epochResetTriggered: true,
          fromRemote: isRemoteStorage,
          storage: json.storage,
          connectionState: json.connectionState,
        };
      }
      if (!localEpoch && remoteEpoch) {
        setLocalResetEpoch(remoteEpoch);
        if (remoteResetDate) setLocalResetDateIST(remoteResetDate);
      }

      const effectiveEpoch = remoteEpoch || localEpoch;
      const effectiveDateIST = remoteResetDate || localResetDate;
      const prunedLocal = prunePreResetRecords(local, effectiveEpoch, effectiveDateIST);
      const combinedProtected = new Set([
        ...getPendingSyncKeys(),
        ...(protectedKeys ? Array.from(protectedKeys) : []),
      ]);
      const { merged } = mergeRecordsByTimestamp(prunedLocal, json.data, combinedProtected, {
        authoritativeRemote: Boolean(options?.authoritativeServer || isRemoteStorage),
      });
      saveLocalRecords(merged);
      return {
        records: merged,
        resetEpoch: remoteEpoch,
        resetDateIST: remoteResetDate,
        epochResetTriggered: false,
        fromRemote: isRemoteStorage,
        storage: json.storage,
        connectionState: json.connectionState,
      };
    }
    return {
      records: local,
      resetEpoch: localEpoch || undefined,
      resetDateIST: localResetDate || undefined,
      epochResetTriggered: false,
      fromRemote: false,
      error: json?.error || `Database unavailable (HTTP ${res.status})`,
    };
  } catch (err: any) {
    console.warn('[API] Could not fetch remote records, using local cache:', err);
    return {
      records: local,
      resetEpoch: localEpoch || undefined,
      resetDateIST: localResetDate || undefined,
      epochResetTriggered: false,
      fromRemote: false,
      error: err?.message || 'Network unavailable',
    };
  }
}

// Fetch all records and merge safely with local cache by lastModified timestamp
export async function apiFetchRecords(protectedKeys?: Set<string>): Promise<Record<string, DayRecord>> {
  const res = await apiFetchRecordsWithMeta(protectedKeys);
  return res.records;
}

export interface SaveRecordWriteOptions {
  clientRequestId?: string;
  expectedLastModified?: string;
}

export interface SaveRecordResponse {
  record: DayRecord;
  persistedToServer: boolean;
  persistedToRemote: boolean;
  isLocalMode?: boolean;
  rejected4xx?: boolean;
  statusCode?: number;
  code?: string;
  details?: Record<string, unknown>;
  updatedRecords?: DayRecord[];
  storage?: string;
  connectionState?: 'supabase_connected' | 'disconnected' | 'local_mode';
  reconciledDeletedSerials?: string[];
  error?: string;
}

export interface SaveSerialResult {
  item: BatterySerialItem;
  persistedToServer: boolean;
  persistedToRemote: boolean;
  isLocalMode?: boolean;
  rejected4xx?: boolean;
  storage?: string;
  connectionState?: 'supabase_connected' | 'disconnected' | 'local_mode';
  error?: string;
}

export interface BulkSaveSerialsResult {
  items: BatterySerialItem[];
  persistedToServer: boolean;
  persistedToRemote: boolean;
  isLocalMode?: boolean;
  rejected4xx?: boolean;
  storage?: string;
  connectionState?: 'supabase_connected' | 'disconnected' | 'local_mode';
  error?: string;
}

export interface SaveMetadataResult<T> {
  data: T;
  persistedToServer: boolean;
  persistedToRemote: boolean;
  isLocalMode?: boolean;
  storage?: string;
  connectionState?: 'supabase_connected' | 'disconnected' | 'local_mode';
  error?: string;
}

// Save single day record to cloud database with explicit persistence metadata & retry queue
export async function apiSaveRecordWithMeta(
  record: DayRecord,
  writeOptions?: SaveRecordWriteOptions
): Promise<SaveRecordResponse> {
  const key = getBatteryRecordKey(record.branchId, record.date);
  const rawRec = record as DayRecord & {
    clientRequestId?: string;
    expectedLastModified?: string;
  };
  const clientRequestId = (writeOptions?.clientRequestId || rawRec.clientRequestId || '').trim();
  const expectedLastModified = (
    writeOptions?.expectedLastModified ||
    rawRec.expectedLastModified ||
    ''
  ).trim();
  const { clientRequestId: _omitReqId, expectedLastModified: _omitExpLm, ...cleanInput } = rawRec;
  const recordWithBranch: DayRecord = {
    ...cleanInput,
    branchId: cleanInput.branchId || DEFAULT_BRANCH_ID,
    lastModified: cleanInput.lastModified || new Date().toISOString(),
  };

  // Direct-to-Supabase save: do NOT write unconfirmed data to localStorage or form a pending queue
  const local = loadLocalRecords();
  const prevEntry = local[key];

  const base = getApiBaseUrl();
  try {
    const headers = buildBranchHeaders(true);
    if (clientRequestId) headers['x-idempotency-key'] = clientRequestId;
    if (expectedLastModified) headers['x-expected-last-modified'] = expectedLastModified;

    const res = await fetch(`${base}/api/records`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        ...recordWithBranch,
        ...(clientRequestId ? { clientRequestId } : {}),
        ...(expectedLastModified ? { expectedLastModified } : {}),
      }),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const {
      persistedToServer,
      persistedToRemote,
      isLocalMode,
      canClearPending,
      connectionState,
    } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer && json?.data) {
      if (canClearPending) {
        removePendingSyncKey(key);
      }
      if (persistedToRemote) {
        const refreshedLocal = loadLocalRecords();
        const updatedRecords: DayRecord[] = Array.isArray(json.updatedRecords)
          ? json.updatedRecords
          : [];
        updatedRecords.forEach((uRec) => {
          if (!uRec?.date) return;
          const uKey = getBatteryRecordKey(uRec.branchId || recordWithBranch.branchId, uRec.date);
          refreshedLocal[uKey] = uRec;
        });
        refreshedLocal[key] = json.data;
        saveLocalRecords(refreshedLocal);
      }
      const updatedRecords: DayRecord[] = Array.isArray(json.updatedRecords)
        ? json.updatedRecords
        : [];
      return {
        record: json.data,
        persistedToServer: true,
        persistedToRemote,
        isLocalMode,
        updatedRecords: updatedRecords.length > 0 ? updatedRecords : undefined,
        storage: json.storage,
        connectionState,
        reconciledDeletedSerials: Array.isArray(json.reconciledDeletedSerials)
          ? json.reconciledDeletedSerials
          : undefined,
        error: json.remoteError,
      };
    }
    const isRejected4xx = !res.ok && res.status >= 400 && res.status < 500;
    if (isRejected4xx) {
      const rolledBack = loadLocalRecords();
      if (prevEntry) {
        rolledBack[key] = prevEntry;
      } else {
        delete rolledBack[key];
      }
      saveLocalRecords(rolledBack);
      removePendingSyncKey(key);
    }
    return {
      record: isRejected4xx && prevEntry ? prevEntry : json?.data || recordWithBranch,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      rejected4xx: isRejected4xx,
      statusCode: res.status,
      code: json?.code,
      details: json?.details,
      storage: json?.storage,
      connectionState: 'disconnected',
      error: json?.error || json?.remoteError || `Database rejected save (HTTP ${res.status})`,
    };
  } catch (err: any) {
    console.warn('[API] Direct Supabase save failed (not queued):', err);
    return {
      record: recordWithBranch,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      connectionState: 'disconnected',
      error: err?.message || 'Network unavailable',
    };
  }
}

// Save single day record to cloud database
export async function apiSaveRecord(record: DayRecord): Promise<DayRecord> {
  const res = await apiSaveRecordWithMeta(record);
  return res.record;
}

// Flush any locally queued/newer records back up to the server & Supabase
export async function flushPendingRecordsToServer(
  recordsSource?: Record<string, DayRecord>,
  extraKeysToPush?: string[]
): Promise<{ flushed: number; remaining: number }> {
  const local = recordsSource || loadLocalRecords();
  const keysToPush = Array.from(new Set([...getPendingSyncKeys(), ...(extraKeysToPush || [])]));
  if (keysToPush.length === 0) {
    return { flushed: 0, remaining: 0 };
  }

  let flushed = 0;
  for (const key of keysToPush) {
    const rec = local[key];
    if (!rec) {
      removePendingSyncKey(key);
      continue;
    }
    const res = await apiSaveRecordWithMeta(rec);
    if (res.persistedToRemote || !getPendingSyncKeys().includes(key)) {
      flushed++;
    }
  }

  return {
    flushed,
    remaining: getPendingSyncKeys().length,
  };
}

// Delete day record (only remove from local cache after server/DB confirms deletion)
export async function apiDeleteRecord(recordKey: string): Promise<boolean> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/records/${encodeURIComponent(recordKey)}`, {
      method: 'DELETE',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const deleteOk = Boolean(
      res.ok && json?.success && (!json?.remoteRequired || json?.persistedToRemote)
    );
    if (deleteOk) {
      const local = loadLocalRecords();
      delete local[recordKey];
      saveLocalRecords(local);
      removePendingSyncKey(recordKey);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

// Fetch Columns
export async function apiFetchColumns(): Promise<BatteryColumn[]> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/columns`, {
      cache: 'no-store',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    if (res.ok) {
      const json = await res.json();
      if (json.success && json.data) {
        if (!getPendingMetadataSyncKeys().includes('battery_columns')) {
          saveLocalColumns(json.data);
          return json.data;
        }
      }
    }
  } catch (err) {
    console.warn('[API] Columns fetch failed, using local fallback:', err);
  }
  return loadLocalColumns();
}

export async function apiSaveColumnsWithMeta(
  columns: BatteryColumn[]
): Promise<SaveMetadataResult<BatteryColumn[]>> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/columns`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(columns),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const {
      persistedToServer,
      persistedToRemote,
      isLocalMode,
      canClearPending,
      connectionState,
    } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer) {
      if (canClearPending) {
        removePendingMetadataSyncKey('battery_columns');
      }
      const saved = json?.data || columns;
      if (persistedToRemote) {
        saveLocalColumns(saved);
      }
      return {
        data: saved,
        persistedToServer: true,
        persistedToRemote,
        isLocalMode,
        storage: json?.storage,
        connectionState,
        error: json?.remoteError,
      };
    }
    return {
      data: columns,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      storage: json?.storage,
      connectionState: 'disconnected',
      error: json?.error || `Database rejected save (HTTP ${res.status})`,
    };
  } catch (err: any) {
    console.warn('[API] Cloud columns save deferred:', err);
    return {
      data: columns,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      connectionState: 'disconnected',
      error: err?.message || 'Network unavailable',
    };
  }
}

// Save Columns
export async function apiSaveColumns(columns: BatteryColumn[]): Promise<BatteryColumn[]> {
  const res = await apiSaveColumnsWithMeta(columns);
  return res.data;
}

// Fetch Team Members
export async function apiFetchTeam(): Promise<TeamMember[]> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/team`, {
      cache: 'no-store',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    if (res.ok) {
      const json = await res.json();
      if (json.success && json.data) {
        if (!getPendingMetadataSyncKeys().includes('team')) {
          saveLocalTeamMembers(json.data);
          return json.data;
        }
      }
    }
  } catch (err) {
    console.warn('[API] Team fetch failed, using local fallback:', err);
  }
  return loadLocalTeamMembers();
}

export async function apiSaveTeamWithMeta(
  team: TeamMember[]
): Promise<SaveMetadataResult<TeamMember[]>> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/team`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(team),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const {
      persistedToServer,
      persistedToRemote,
      isLocalMode,
      canClearPending,
      connectionState,
    } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer) {
      if (canClearPending) {
        removePendingMetadataSyncKey('team');
      }
      const saved = json?.data || team;
      if (persistedToRemote) {
        saveLocalTeamMembers(saved);
      }
      return {
        data: saved,
        persistedToServer: true,
        persistedToRemote,
        isLocalMode,
        storage: json?.storage,
        connectionState,
        error: json?.remoteError,
      };
    }
    return {
      data: team,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      storage: json?.storage,
      connectionState: 'disconnected',
      error: json?.error || `Database rejected save (HTTP ${res.status})`,
    };
  } catch (err: any) {
    console.warn('[API] Cloud team save deferred:', err);
    return {
      data: team,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      connectionState: 'disconnected',
      error: err?.message || 'Network unavailable',
    };
  }
}

// Save Team Members
export async function apiSaveTeam(team: TeamMember[]): Promise<TeamMember[]> {
  const res = await apiSaveTeamWithMeta(team);
  return res.data;
}

// Log WhatsApp Dispatch to Cloud Audit Log
export async function apiLogWhatsAppDispatch(payload: {
  date: string;
  recipients: string[];
  message: string;
  imageDataUrl?: string;
  category?: StockCategoryId;
}) {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/whatsapp/dispatch`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(payload),
    });
    handleMaybeUnauthorized(res);
  } catch (err) {
    console.warn('[API] WhatsApp log deferred:', err);
  }
}

// Local storage & pending-sync helpers for Serials
const STORAGE_KEY_SERIALS = 'battery_stock_serials_v3';
const STORAGE_KEY_PENDING_SERIAL_SYNC = 'battery_pending_serial_sync_keys_v1';
const STORAGE_KEY_SERIAL_TOMBSTONES = 'stock_serial_tombstones_v1';
const MAX_LOCAL_SERIAL_TOMBSTONES = 5000;

function readAllLocalSerialTombstones(): Record<string, number> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_SERIAL_TOMBSTONES);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {}
  return {};
}

function writeAllLocalSerialTombstones(map: Record<string, number>) {
  try {
    const entries = Object.entries(map);
    if (entries.length > MAX_LOCAL_SERIAL_TOMBSTONES) {
      entries.sort((a, b) => (b[1] || 0) - (a[1] || 0));
      const trimmed: Record<string, number> = {};
      entries.slice(0, MAX_LOCAL_SERIAL_TOMBSTONES).forEach(([k, v]) => {
        trimmed[k] = v;
      });
      localStorage.setItem(STORAGE_KEY_SERIAL_TOMBSTONES, JSON.stringify(trimmed));
      return;
    }
    localStorage.setItem(STORAGE_KEY_SERIAL_TOMBSTONES, JSON.stringify(map));
  } catch {}
}

export function recordLocalSerialTombstone(
  category: StockCategoryId,
  serialNo: string,
  deletedAtIsoOrMs?: string | number
): number {
  const clean = String(serialNo || '').trim().toUpperCase();
  if (!clean) return 0;
  const ms =
    typeof deletedAtIsoOrMs === 'number' && Number.isFinite(deletedAtIsoOrMs)
      ? deletedAtIsoOrMs
      : typeof deletedAtIsoOrMs === 'string' && Number.isFinite(Date.parse(deletedAtIsoOrMs))
      ? Date.parse(deletedAtIsoOrMs)
      : Date.now();
  const map = readAllLocalSerialTombstones();
  const key = `${category}::${clean}`;
  map[key] = Math.max(map[key] || 0, ms);
  writeAllLocalSerialTombstones(map);
  return map[key];
}

export function clearLocalSerialTombstone(
  category: StockCategoryId,
  serialNo: string
): void {
  const clean = String(serialNo || '').trim().toUpperCase();
  if (!clean) return;
  const map = readAllLocalSerialTombstones();
  const key = `${category}::${clean}`;
  if (key in map) {
    delete map[key];
    writeAllLocalSerialTombstones(map);
  }
}

export function getLocalSerialTombstones(category: StockCategoryId): Record<string, number> {
  const prefix = `${category}::`;
  const all = readAllLocalSerialTombstones();
  const scoped: Record<string, number> = {};
  Object.entries(all).forEach(([k, v]) => {
    if (k.startsWith(prefix) && typeof v === 'number' && v > 0) {
      scoped[k.slice(prefix.length)] = v;
    }
  });
  return scoped;
}

export function isSerialSuppressedByTombstone(
  category: StockCategoryId,
  item: BatterySerialItem | undefined | null
): boolean {
  if (!item?.serialNo) return false;
  const tombs = getLocalSerialTombstones(category);
  const clean = item.serialNo.trim().toUpperCase();
  const tombMs = tombs[clean];
  if (!tombMs) return false;
  return getSerialLatestTimestampMs(item) <= tombMs;
}

export function getPendingSerialSyncKeys(): string[] {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_SERIAL_SYNC);
  } catch {}
  return [];
}

function setPendingSerialSyncKeys(_keys: string[]) {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_SERIAL_SYNC);
  } catch {}
}

export function addPendingSerialSyncKey(_serialNo: string) {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_SERIAL_SYNC);
  } catch {}
}

export function removePendingSerialSyncKey(_serialNo: string) {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_SERIAL_SYNC);
  } catch {}
}

export function loadLocalSerials(): Record<string, BatterySerialItem> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_SERIALS);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return parsed;
      }
    }
  } catch (e) {
    console.error('Failed to load local serials', e);
  }
  return {};
}

export function saveLocalSerials(serials: Record<string, BatterySerialItem>) {
  try {
    localStorage.setItem(STORAGE_KEY_SERIALS, JSON.stringify(serials));
  } catch (e) {
    console.error('Failed to save local serials', e);
  }
}

// Fetch all serials safely merged with pending local edits
export async function apiFetchSerials(
  protectedKeys?: Set<string>,
  options?: { authoritativeServer?: boolean }
): Promise<Record<string, BatterySerialItem>> {
  const base = getApiBaseUrl();
  const localEpoch = getLocalResetEpoch();
  const localResetDate = getLocalResetDateIST();
  const local = prunePreResetSerials(loadLocalSerials(), localEpoch, localResetDate);

  try {
    const res = await fetch(`${base}/api/serials`, {
      cache: 'no-store',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    if (res.status === 403) {
      return {};
    }
    if (res.ok) {
      const json = await res.json();
      if (json.success && json.data) {
        const isRemoteStorage = Boolean(
          json.storage !== 'local_file' &&
            json.connectionState !== 'local_mode' &&
            (json.remoteConnected ?? true)
        );
        const remoteEpoch: string | undefined = json.resetEpoch;
        const remoteResetDate: string | undefined = json.resetDateIST;
        if (localEpoch && remoteEpoch && localEpoch !== remoteEpoch) {
          saveLocalSerials(json.data);
          return json.data;
        }
        const prunedLocal = prunePreResetSerials(
          local,
          remoteEpoch || localEpoch,
          remoteResetDate || localResetDate
        );
        const combinedProtected = new Set([
          ...getPendingSerialSyncKeys(),
          ...(protectedKeys ? Array.from(protectedKeys) : []),
        ]);
        const { merged } = mergeSerialsByHistory(prunedLocal, json.data, combinedProtected, {
          authoritativeRemote: Boolean(options?.authoritativeServer || isRemoteStorage),
          deletedTombstones: getLocalSerialTombstones('battery'),
          preferServerOnConflict: Boolean(options?.authoritativeServer),
        });
        saveLocalSerials(merged);
        return merged;
      }
    }
  } catch (err) {
    console.warn('[API] Serials fetch failed, using local cache:', err);
  }
  return local;
}

export async function apiSaveSerialWithMeta(item: BatterySerialItem): Promise<SaveSerialResult> {
  const normalized: BatterySerialItem = {
    ...item,
    serialNo: item.serialNo.trim().toUpperCase(),
  };
  const local = loadLocalSerials();
  const prevEntry = local[normalized.serialNo];

  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/serials`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(normalized),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const {
      persistedToServer,
      persistedToRemote,
      isLocalMode,
      canClearPending,
      connectionState,
    } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer && json?.data) {
      if (canClearPending) {
        removePendingSerialSyncKey(normalized.serialNo);
      }
      clearLocalSerialTombstone('battery', normalized.serialNo);
      if (persistedToRemote) {
        const refreshed = loadLocalSerials();
        refreshed[normalized.serialNo] = json.data;
        saveLocalSerials(refreshed);
      }
      return {
        item: json.data,
        persistedToServer: true,
        persistedToRemote,
        isLocalMode,
        storage: json.storage,
        connectionState,
        error: json.remoteError,
      };
    }
    const isRejected4xx = !res.ok && res.status >= 400 && res.status < 500;
    if (isRejected4xx) {
      const rolledBack = loadLocalSerials();
      if (prevEntry) {
        rolledBack[normalized.serialNo] = prevEntry;
      } else {
        delete rolledBack[normalized.serialNo];
      }
      saveLocalSerials(rolledBack);
      removePendingSerialSyncKey(normalized.serialNo);
    }
    return {
      item: isRejected4xx && prevEntry ? prevEntry : normalized,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      rejected4xx: isRejected4xx,
      storage: json?.storage,
      connectionState: isRejected4xx ? json?.connectionState || 'disconnected' : 'disconnected',
      error: json?.error || json?.remoteError || `Database rejected save (HTTP ${res.status})`,
    };
  } catch (err: any) {
    console.warn('[API] Cloud save serial deferred:', err);
    return {
      item: normalized,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      connectionState: 'disconnected',
      error: err?.message || 'Network unavailable',
    };
  }
}

// Save single serial with pending-sync tracking
export async function apiSaveSerial(item: BatterySerialItem): Promise<BatterySerialItem> {
  const res = await apiSaveSerialWithMeta(item);
  return res.item;
}

export async function apiBulkSaveSerialsWithMeta(
  items: BatterySerialItem[]
): Promise<BulkSaveSerialsResult> {
  const normalizedItems = items.map((item) => ({
    ...item,
    serialNo: item.serialNo.trim().toUpperCase(),
  }));
  const local = loadLocalSerials();
  const prevSnapshot: Record<string, BatterySerialItem | undefined> = {};
  normalizedItems.forEach((item) => {
    prevSnapshot[item.serialNo] = local[item.serialNo];
  });

  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/serials/bulk`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(normalizedItems),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const {
      persistedToServer,
      persistedToRemote,
      isLocalMode,
      canClearPending,
      connectionState,
    } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer && json?.data) {
      if (canClearPending) {
        normalizedItems.forEach((it) => removePendingSerialSyncKey(it.serialNo));
      }
      normalizedItems.forEach((it) => clearLocalSerialTombstone('battery', it.serialNo));
      if (persistedToRemote && Array.isArray(json.data)) {
        const refreshed = loadLocalSerials();
        json.data.forEach((savedItem: BatterySerialItem) => {
          if (savedItem?.serialNo) {
            refreshed[savedItem.serialNo.trim().toUpperCase()] = savedItem;
          }
        });
        saveLocalSerials(refreshed);
      }
      return {
        items: json.data,
        persistedToServer: true,
        persistedToRemote,
        isLocalMode,
        storage: json.storage,
        connectionState,
        error: json.remoteError,
      };
    }
    const isRejected4xx = !res.ok && res.status >= 400 && res.status < 500;
    if (isRejected4xx) {
      const rolledBack = loadLocalSerials();
      normalizedItems.forEach((it) => {
        const prev = prevSnapshot[it.serialNo];
        if (prev) {
          rolledBack[it.serialNo] = prev;
        } else {
          delete rolledBack[it.serialNo];
        }
        removePendingSerialSyncKey(it.serialNo);
      });
      saveLocalSerials(rolledBack);
    }
    return {
      items: normalizedItems,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      rejected4xx: isRejected4xx,
      storage: json?.storage,
      connectionState: isRejected4xx ? json?.connectionState || 'disconnected' : 'disconnected',
      error: json?.error || json?.remoteError || `Database rejected bulk save (HTTP ${res.status})`,
    };
  } catch (err: any) {
    console.warn('[API] Cloud bulk save serials deferred:', err);
    return {
      items: normalizedItems,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      connectionState: 'disconnected',
      error: err?.message || 'Network unavailable',
    };
  }
}

// Bulk save serials with pending-sync tracking
export async function apiBulkSaveSerials(items: BatterySerialItem[]): Promise<BatterySerialItem[]> {
  const res = await apiBulkSaveSerialsWithMeta(items);
  return res.items;
}

export async function flushPendingSerialsToServer(
  serialsMap: Record<string, BatterySerialItem>,
  explicitKeys?: string[]
): Promise<number> {
  const keysToFlush = Array.from(new Set([...(explicitKeys || []), ...getPendingSerialSyncKeys()]));
  const items = keysToFlush
    .map((k) => serialsMap[k])
    .filter((item): item is BatterySerialItem => {
      if (!item || !item.serialNo) return false;
      if (isSerialSuppressedByTombstone('battery', item)) {
        removePendingSerialSyncKey(item.serialNo);
        return false;
      }
      return true;
    });

  if (items.length === 0) return 0;

  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/serials/bulk`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(items),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const { persistedToServer, canClearPending } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer && canClearPending) {
      items.forEach((it) => removePendingSerialSyncKey(it.serialNo));
      return items.length;
    }
    if (!res.ok && res.status >= 400 && res.status < 500) {
      let flushed = 0;
      for (const it of items) {
        const clean = it.serialNo.trim().toUpperCase();
        try {
          const singleRes = await fetch(`${base}/api/serials`, {
            method: 'POST',
            headers: buildBranchHeaders(true),
            body: JSON.stringify({ ...it, serialNo: clean }),
          });
          handleMaybeUnauthorized(singleRes);
          const singleJson = await safeParseJsonResponse(singleRes);
          const singleEval = evaluateServerPersistence(singleRes.ok, singleJson);
          if (singleEval.persistedToServer && singleEval.canClearPending) {
            removePendingSerialSyncKey(clean);
            flushed += 1;
          } else if (!singleRes.ok && singleRes.status >= 400 && singleRes.status < 500) {
            removePendingSerialSyncKey(clean);
            const cur = loadLocalSerials();
            if (cur[clean] || cur[it.serialNo]) {
              delete cur[clean];
              delete cur[it.serialNo];
              saveLocalSerials(cur);
            }
          }
        } catch {}
      }
      return flushed;
    }
  } catch (err) {
    console.warn('[API] Pending serial flush deferred:', err);
  }
  return 0;
}

export async function apiDeleteSerial(serialNo: string): Promise<boolean> {
  const clean = serialNo.trim().toUpperCase();
  if (!clean) return false;

  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/serials/${encodeURIComponent(clean)}`, {
      method: 'DELETE',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const deleteOk = Boolean(
      res.ok && json?.success && (!json?.remoteRequired || json?.persistedToRemote)
    );
    if (deleteOk) {
      recordLocalSerialTombstone('battery', clean);
      const local = loadLocalSerials();
      if (local[clean] || local[serialNo]) {
        delete local[clean];
        delete local[serialNo];
        saveLocalSerials(local);
      }
      removePendingSerialSyncKey(clean);
      broadcastLocalRealtimeEvent('SERIAL_DELETED', { serialNo: clean });
      return true;
    }
  } catch (err) {
    console.warn('[API] Cloud delete serial failed:', err);
  }
  return false;
}

// Backup current state permanently to disk, Supabase, & Cloudinary Cloud Space
export async function apiBackupPermanentCodebase(
  records?: Record<string, DayRecord>,
  serials?: Record<string, BatterySerialItem>
): Promise<{
  success: boolean;
  cloudSpace?: {
    cloudinaryConfigured: boolean;
    uploadedToCloudinary: boolean;
    cloudName?: string;
    secureUrl?: string;
    latestUrl?: string;
    error?: string;
  };
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/backup-permanent`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify({ records, serials }),
    });
    handleMaybeUnauthorized(res);
    if (res.ok) {
      return await res.json();
    }
    return { success: false };
  } catch (err) {
    console.warn('[API] Backup permanent codebase deferred:', err);
    return { success: false };
  }
}

export interface CloudBackupSnapshotMeta {
  id: string;
  publicId: string;
  fileName: string;
  format?: 'json' | 'xlsx';
  source: 'cloudinary' | 'local_disk';
  createdAt: string;
  bytes?: number;
  secureUrl?: string;
}

export async function apiGetCloudinaryStatus(): Promise<CloudinaryStatusInfo | null> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/cloud/cloudinary/status`, { cache: 'no-store' });
    if (res.ok) {
      return await res.json();
    }
  } catch {}
  return null;
}

function buildAdminHeaders(adminToken?: string | null, includeJson = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (includeJson) {
    headers['Content-Type'] = 'application/json';
  }
  if (adminToken) {
    headers['Authorization'] = `Bearer ${adminToken}`;
  }
  return headers;
}

export async function apiTriggerCloudinaryBackup(
  records?: Record<string, DayRecord>,
  serials?: Record<string, BatterySerialItem>,
  reason = 'manual_ui',
  adminToken?: string | null
): Promise<{
  success: boolean;
  cloudinaryConfigured: boolean;
  uploadedToCloudinary: boolean;
  uploadedExcelToCloudinary?: boolean;
  uploadedSerialExcelToCloudinary?: boolean;
  cloudName?: string;
  secureUrl?: string;
  latestUrl?: string;
  latestExcelUrl?: string;
  excelSecureUrl?: string;
  latestSerialExcelUrl?: string;
  serialExcelSecureUrl?: string;
  recordCount?: number;
  serialCount?: number;
  timestamp?: string;
  error?: string;
  unauthorized?: boolean;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/cloud/cloudinary/backup`, {
      method: 'POST',
      headers: buildAdminHeaders(adminToken, true),
      body: JSON.stringify({ records, serials, reason }),
    });
    const json = await res.json();
    if (res.status === 401) {
      return {
        success: false,
        cloudinaryConfigured: false,
        uploadedToCloudinary: false,
        unauthorized: true,
        error: json?.error || 'Admin authentication required',
      };
    }
    return json;
  } catch (err: any) {
    return {
      success: false,
      cloudinaryConfigured: false,
      uploadedToCloudinary: false,
      error: err?.message || 'Backup request failed',
    };
  }
}

export async function apiListCloudinaryBackups(adminToken?: string | null): Promise<{
  cloudinaryConfigured: boolean;
  cloudName?: string;
  backups: CloudBackupSnapshotMeta[];
  error?: string;
  unauthorized?: boolean;
}> {
  const base = getApiBaseUrl();
  if (!adminToken) {
    return {
      cloudinaryConfigured: false,
      backups: [],
      unauthorized: true,
      error: 'Admin login required to view backups',
    };
  }
  try {
    const res = await fetch(`${base}/api/cloud/cloudinary/backups`, {
      cache: 'no-store',
      headers: buildAdminHeaders(adminToken),
    });
    if (res.status === 401) {
      return { cloudinaryConfigured: false, backups: [], unauthorized: true, error: 'Admin authentication required' };
    }
    if (res.ok) {
      return await res.json();
    }
  } catch (err: any) {
    return { cloudinaryConfigured: false, backups: [], error: err?.message };
  }
  return { cloudinaryConfigured: false, backups: [] };
}

export async function apiRestoreCloudinaryBackup(
  payload: {
    source: 'cloudinary' | 'local_disk';
    secureUrl?: string;
    fileName?: string;
  },
  adminToken?: string | null
): Promise<{
  success: boolean;
  restoredRecords?: number;
  restoredSerials?: number;
  error?: string;
  unauthorized?: boolean;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/cloud/cloudinary/restore`, {
      method: 'POST',
      headers: buildAdminHeaders(adminToken, true),
      body: JSON.stringify(payload),
    });
    const json = await res.json();
    if (res.status === 401) {
      return { success: false, unauthorized: true, error: json?.error || 'Admin authentication required' };
    }
    return json;
  } catch (err: any) {
    return { success: false, error: err?.message || 'Restore failed' };
  }
}

export async function apiPreviewFactoryReset(
  scope: 'all' | 'branch' | 'category',
  adminToken?: string | null,
  options?: { branchId?: string; category?: StockCategoryId }
): Promise<{
  success: boolean;
  preview?: FactoryResetPreviewCounts;
  error?: string;
  unauthorized?: boolean;
}> {
  const base = getApiBaseUrl();
  const params = new URLSearchParams({ scope });
  if (scope === 'branch' && options?.branchId) {
    params.set('branchId', options.branchId);
  }
  if (scope === 'category' && options?.category) {
    params.set('category', options.category);
  }
  try {
    const res = await fetch(`${base}/api/system/factory-reset/preview?${params.toString()}`, {
      method: 'GET',
      headers: buildAdminHeaders(adminToken, false),
    });
    const json = await safeParseJsonResponse(res);
    if (res.status === 401) {
      return { success: false, unauthorized: true, error: json?.error || 'Admin authentication required' };
    }
    if (!res.ok || !json?.success) {
      return { success: false, error: json?.error || `HTTP ${res.status}` };
    }
    return { success: true, preview: json.preview };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to load reset preview' };
  }
}

export async function apiFactoryReset(
  adminToken?: string | null,
  confirmation?: { confirmed: boolean; confirmationPhrase: string }
): Promise<{
  success: boolean;
  resetEpoch?: string;
  todayIST?: string;
  branchesInitialized?: number;
  safetyBackupPath?: string | null;
  error?: string;
  unauthorized?: boolean;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/system/factory-reset`, {
      method: 'POST',
      headers: buildAdminHeaders(adminToken, true),
      body: JSON.stringify({
        confirmed: confirmation?.confirmed ?? false,
        confirmationPhrase: confirmation?.confirmationPhrase ?? '',
      }),
    });
    const json = await res.json();
    if (res.status === 401) {
      return { success: false, unauthorized: true, error: json?.error || 'Admin authentication required' };
    }
    if (res.ok && json.success) {
      clearAllLocalStockStorage(json.resetEpoch, json.todayIST);
    }
    return json;
  } catch (err: any) {
    return { success: false, error: err?.message || 'Factory reset failed' };
  }
}

export async function apiFactoryResetBranch(
  branchId: string,
  adminToken?: string | null,
  confirmation?: { confirmed: boolean; confirmationPhrase: string }
): Promise<{
  success: boolean;
  branchId?: string;
  branchName?: string;
  todayIST?: string;
  resetEpoch?: string;
  summary?: string;
  safetyBackupPath?: string | null;
  error?: string;
  unauthorized?: boolean;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/system/factory-reset/branch`, {
      method: 'POST',
      headers: buildAdminHeaders(adminToken, true),
      body: JSON.stringify({
        branchId,
        confirmed: confirmation?.confirmed ?? false,
        confirmationPhrase: confirmation?.confirmationPhrase ?? '',
      }),
    });
    const json = await res.json();
    if (res.status === 401) {
      return { success: false, unauthorized: true, error: json?.error || 'Admin authentication required' };
    }
    if (res.ok && json.success) {
      clearAllLocalStockStorage(json.resetEpoch, json.todayIST);
    }
    return json;
  } catch (err: any) {
    return { success: false, error: err?.message || 'Branch factory reset failed' };
  }
}

export async function apiFactoryResetCategory(
  category: StockCategoryId,
  adminToken?: string | null,
  confirmation?: { confirmed: boolean; confirmationPhrase: string }
): Promise<{
  success: boolean;
  category?: StockCategoryId;
  todayIST?: string;
  resetEpoch?: string;
  summary?: string;
  safetyBackupPath?: string | null;
  error?: string;
  unauthorized?: boolean;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/system/factory-reset/category`, {
      method: 'POST',
      headers: buildAdminHeaders(adminToken, true),
      body: JSON.stringify({
        category,
        confirmed: confirmation?.confirmed ?? false,
        confirmationPhrase: confirmation?.confirmationPhrase ?? '',
      }),
    });
    const json = await res.json();
    if (res.status === 401) {
      return { success: false, unauthorized: true, error: json?.error || 'Admin authentication required' };
    }
    if (res.ok && json.success) {
      clearAllLocalStockStorage(json.resetEpoch, json.todayIST);
    }
    return json;
  } catch (err: any) {
    return { success: false, error: err?.message || 'Item stock factory reset failed' };
  }
}

// =========================================================================
// Admin Authentication, Analytics & Privileged Downloads
// =========================================================================

export interface AdminSessionInfo {
  label: string;
  role: string;
  mode: 'env' | 'claimed';
  expiresAt?: string;
}

export interface AdminStatusResponse {
  success: boolean;
  configuredViaEnv: boolean;
  claimed: boolean;
  authenticated: boolean;
  admin: AdminSessionInfo | null;
  adminLabel: string;
}

export interface AdminAuthResult {
  success: boolean;
  token?: string;
  expiresAt?: string;
  admin?: AdminSessionInfo;
  needsClaim?: boolean;
  error?: string;
}

export interface BackendBranchAnalytic {
  branchId: string;
  branchNumber: number;
  branchName: string;
  shortName: string;
  code: string;
  ledgerDaysCount: number;
  firstDate: string | null;
  latestDate: string | null;
  lastModified: string | null;
  latestOpening: number;
  latestIn: number;
  latestOut: number;
  latestClosing: number;
  latestRepairClosing: number;
  latestServiceClosing: number;
  latestLeadAcidClosing?: number;
  cumulativeIn: number;
  cumulativeOut: number;
  serialsInStock: number;
  serialsDispatched: number;
  serialsInRepair: number;
  serialsServiceStandby: number;
  serialsTotal: number;
  unserializedGap: number;
  incomingPendingTransfers: number;
  incomingPendingUnits: number;
  outgoingTransfersCount: number;
  chargerClosingTotal: number;
  vehicleClosingTotal: number;
}

export interface BackendModelAnalytic {
  modelId: string;
  modelName: string;
  isSpecial: boolean;
  currentClosingQty: number;
  cumulativeInQty: number;
  cumulativeOutQty: number;
  branchStockBreakdown: Record<string, number>;
  inStockSerials: number;
  dispatchedSerials: number;
  inRepairSerials: number;
  serviceStandbySerials: number;
  totalSerials: number;
  unserializedGap: number;
  stockStatus: 'healthy' | 'low' | 'empty';
}

export interface BackendAnalyticsSnapshot {
  generatedAt: string;
  todayIST: string;
  dbStatus: any;
  overview: {
    totalLedgers: number;
    activeBranchesWithData: number;
    totalStandardClosing: number;
    totalRepairClosing: number;
    totalServiceClosing: number;
    totalLeadAcidClosing?: number;
    totalGrandBatteryClosing: number;
    cumulativeInward: number;
    cumulativeOutward: number;
    totalTrackedSerials: number;
    serialStatusCounts: {
      in_stock: number;
      dispatched: number;
      in_repair: number;
      service_standby: number;
    };
    totalUnserializedGap: number;
    totalChargerModelsLatest: number;
    totalVehicleModelsLatest: number;
    transfersSummary: {
      total: number;
      pending: number;
      partial: number;
      received: number;
      pendingUnits: number;
    };
    teamCount: number;
    auditLogCount: number;
  };
  branchAnalytics: BackendBranchAnalytic[];
  modelAnalytics: BackendModelAnalytic[];
  dailyTrend: Array<{
    date: string;
    isoDate: string;
    totalIn: number;
    totalOut: number;
    closingBalance: number;
    activeBranchesCount: number;
  }>;
  topPartners: Array<{
    name: string;
    inCount: number;
    outCount: number;
    totalMovements: number;
  }>;
  recentMovements: Array<{
    eventId?: string;
    category?: StockCategoryId;
    serialNo: string;
    modelId?: string;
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
  }>;
  recentTransactions?: Array<{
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
  }>;
  recentTransfers: BranchTransfer[];
  auditLogs: Array<{
    id?: number | string;
    action: string;
    details?: any;
    timestamp: string;
  }>;
  rawBackendSummary: {
    recordsCount: number;
    serialsCount: number;
    chargersCount: number;
    vehiclesCount: number;
    transfersCount: number;
    columnsCount: number;
    teamMembersCount: number;
    localDbBytes: number;
    cloudinaryBackupsCount: number;
    columns: BatteryColumn[];
    categoryColumns?: Record<StockCategoryId, BatteryColumn[]>;
    teamMembers: TeamMember[];
  };
}

async function safeParseJsonResponse(res: Response): Promise<any | null> {
  try {
    const text = await res.text();
    if (!text) return null;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function apiGetAdminStatus(adminToken?: string | null): Promise<AdminStatusResponse> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/status`, {
      cache: 'no-store',
      headers: buildAdminHeaders(adminToken),
    });
    if (res.ok) {
      const parsed = await safeParseJsonResponse(res);
      if (parsed && typeof parsed === 'object') {
        return parsed;
      }
    }
  } catch {}
  return {
    success: false,
    configuredViaEnv: false,
    claimed: false,
    authenticated: false,
    admin: null,
    adminLabel: 'Owner & Admin',
  };
}

export async function apiClaimAdminPassword(
  password: string,
  adminLabel?: string
): Promise<AdminAuthResult> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password, adminLabel }),
    });
    const parsed = await safeParseJsonResponse(res);
    if (parsed) return parsed;
    return {
      success: false,
      error: `Backend admin service unavailable (HTTP ${res.status}).`,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Admin setup request failed' };
  }
}

export async function apiAdminLogin(
  password: string,
  options?: { silent?: boolean }
): Promise<AdminAuthResult> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password, silent: Boolean(options?.silent) }),
    });
    const parsed = await safeParseJsonResponse(res);
    if (parsed) return parsed;
    return {
      success: false,
      error: `Backend admin service unavailable (HTTP ${res.status}).`,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Admin login request failed' };
  }
}

export async function apiAdminLogout(adminToken: string): Promise<void> {
  const base = getApiBaseUrl();
  try {
    await fetch(`${base}/api/admin/logout`, {
      method: 'POST',
      headers: buildAdminHeaders(adminToken),
    });
  } catch {}
}

export async function apiChangeAdminPassword(
  currentPassword: string,
  newPassword: string,
  adminToken: string
): Promise<{ success: boolean; error?: string }> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/change-password`, {
      method: 'POST',
      headers: buildAdminHeaders(adminToken, true),
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    const parsed = await safeParseJsonResponse(res);
    if (parsed) return parsed;
    return { success: false, error: `Password update failed (HTTP ${res.status})` };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Password update failed' };
  }
}

export async function apiFetchAdminAnalytics(adminToken: string): Promise<{
  success: boolean;
  data?: BackendAnalyticsSnapshot;
  error?: string;
  unauthorized?: boolean;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/analytics`, {
      cache: 'no-store',
      headers: buildAdminHeaders(adminToken),
    });
    const json = await res.json();
    if (res.status === 401) {
      return { success: false, unauthorized: true, error: json?.error || 'Session expired' };
    }
    return json;
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to load backend analytics' };
  }
}

export async function apiAdminUpdateMovement(
  payload: {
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
      type: 'in' | 'out' | 'repair_in' | 'repair_out' | 'service';
      branchId: string;
      partner?: string;
      vehicleOrLocation?: string;
      cause?: string;
      notes?: string;
      performedBy?: string;
    };
  },
  adminToken: string
): Promise<{
  success: boolean;
  data?: BatterySerialItem;
  renamedFromSerialNo?: string;
  reconciledDeletedSerials?: string[];
  updatedRecordsCount?: number;
  transfersUpdated?: boolean;
  error?: string;
  unauthorized?: boolean;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/movements/update`, {
      method: 'POST',
      headers: buildAdminHeaders(adminToken, true),
      body: JSON.stringify(payload),
    });
    const parsed = await safeParseJsonResponse(res);
    if (res.status === 401) {
      return { success: false, unauthorized: true, error: parsed?.error || 'Session expired' };
    }
    if (parsed) return parsed;
    return { success: false, error: `Update movement failed (HTTP ${res.status})` };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Update movement failed' };
  }
}

export async function apiAdminDeleteMovement(
  payload: {
    category?: StockCategoryId;
    serialNo: string;
    eventId?: string;
    originalTimestamp?: string;
    originalType?: string;
    originalDate?: string;
  },
  adminToken: string
): Promise<{
  success: boolean;
  deletedSerial?: boolean;
  reconciledDeletedSerials?: string[];
  data?: BatterySerialItem | null;
  updatedRecordsCount?: number;
  error?: string;
  unauthorized?: boolean;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/movements/delete`, {
      method: 'POST',
      headers: buildAdminHeaders(adminToken, true),
      body: JSON.stringify(payload),
    });
    const parsed = await safeParseJsonResponse(res);
    if (res.status === 401) {
      return { success: false, unauthorized: true, error: parsed?.error || 'Session expired' };
    }
    if (parsed) return parsed;
    return { success: false, error: `Delete movement failed (HTTP ${res.status})` };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Delete movement failed' };
  }
}

export async function apiAdminDeleteTransaction(
  payload: {
    category?: StockCategoryId;
    branchId: string;
    date: string;
    txId: string;
  },
  adminToken: string
): Promise<{
  success: boolean;
  updatedRecordsCount?: number;
  serialsAffected?: number;
  error?: string;
  unauthorized?: boolean;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/transactions/delete`, {
      method: 'POST',
      headers: buildAdminHeaders(adminToken, true),
      body: JSON.stringify(payload),
    });
    const parsed = await safeParseJsonResponse(res);
    if (res.status === 401) {
      return { success: false, unauthorized: true, error: parsed?.error || 'Session expired' };
    }
    if (parsed) return parsed;
    return { success: false, error: `Delete ledger entry failed (HTTP ${res.status})` };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Delete ledger entry failed' };
  }
}

export async function apiAdminUpdateTransfer(
  payload: {
    transferId: string;
    date: string;
    fromBranchId: string;
    toBranchId: string;
    status: 'pending' | 'partial' | 'received';
    category?: StockCategoryId;
    partner?: string;
    notes?: string;
    items?: Array<{ id?: string; modelId: string; modelName: string; quantity: number; received?: boolean }>;
  },
  adminToken: string
): Promise<{ success: boolean; error?: string; unauthorized?: boolean }> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/transfers/update`, {
      method: 'POST',
      headers: buildAdminHeaders(adminToken, true),
      body: JSON.stringify(payload),
    });
    const parsed = await safeParseJsonResponse(res);
    if (res.status === 401) {
      return { success: false, unauthorized: true, error: parsed?.error || 'Session expired' };
    }
    if (parsed) return parsed;
    return { success: false, error: `Update transfer failed (HTTP ${res.status})` };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Update transfer failed' };
  }
}

export async function apiAdminDeleteTransfer(
  transferId: string,
  adminToken: string
): Promise<{
  success: boolean;
  updatedRecordsCount?: number;
  error?: string;
  unauthorized?: boolean;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/transfers/${encodeURIComponent(transferId)}`, {
      method: 'DELETE',
      headers: buildAdminHeaders(adminToken),
    });
    const parsed = await safeParseJsonResponse(res);
    if (res.status === 401) {
      return { success: false, unauthorized: true, error: parsed?.error || 'Session expired' };
    }
    if (parsed) return parsed;
    return { success: false, error: `Delete transfer failed (HTTP ${res.status})` };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Delete transfer failed' };
  }
}

export async function apiDownloadAdminFile(
  kind: 'quantity' | 'serials' | 'snapshot' | 'pdf',
  adminToken: string
): Promise<{ success: boolean; fileName?: string; error?: string; unauthorized?: boolean }> {
  const base = getApiBaseUrl();
  const endpointMap = {
    quantity: '/api/cloud/excel/export',
    serials: '/api/cloud/excel/serials/export',
    snapshot: '/api/cloud/snapshot/export',
    pdf: '/api/cloud/pdf/export',
  };
  const fallbackNameMap = {
    quantity: `Battery_Quantity_Stock_${new Date().toISOString().slice(0, 10)}.xlsx`,
    serials: `Battery_Serials_And_History_${new Date().toISOString().slice(0, 10)}.xlsx`,
    snapshot: `battery-stock-backup-${new Date().toISOString().slice(0, 10)}.json`,
    pdf: `Stock_Inventory_Report_${new Date().toISOString().slice(0, 10)}.pdf`,
  };

  try {
    const res = await fetch(`${base}${endpointMap[kind]}`, {
      method: 'GET',
      headers: buildAdminHeaders(adminToken),
    });
    if (res.status === 401) {
      return { success: false, unauthorized: true, error: 'Admin authentication required' };
    }
    if (!res.ok) {
      return { success: false, error: `Download failed (HTTP ${res.status})` };
    }
    const disposition = res.headers.get('Content-Disposition') || '';
    const match = disposition.match(/filename="?([^";]+)"?/i);
    const fileName = match?.[1] || fallbackNameMap[kind];

    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    return { success: true, fileName };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Download failed' };
  }
}

export async function apiFetchDateReportPdf(params: {
  date: string;
  scope: 'combined' | 'branch';
  branchId?: string;
  categories?: StockCategoryId[];
}): Promise<{ success: boolean; blob?: Blob; fileName?: string; error?: string }> {
  const base = getApiBaseUrl();
  const qs = new URLSearchParams();
  qs.set('date', params.date);
  qs.set('scope', params.scope);
  if (params.scope === 'branch' && params.branchId) {
    qs.set('branchId', params.branchId);
  }
  if (Array.isArray(params.categories) && params.categories.length > 0) {
    qs.set('categories', params.categories.join(','));
  }

  try {
    const res = await fetch(`${base}/api/reports/date-pdf?${qs.toString()}`, {
      method: 'GET',
      cache: 'no-store',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    if (!res.ok) {
      const parsed = await safeParseJsonResponse(res);
      return { success: false, error: parsed?.error || `Failed to generate PDF (HTTP ${res.status})` };
    }
    const disposition = res.headers.get('Content-Disposition') || '';
    const match = disposition.match(/filename="?([^";]+)"?/i);
    const fileName =
      match?.[1] ||
      `${params.scope === 'branch' ? params.branchId || 'Branch' : 'Combined'}_Stock_Report_${params.date}.pdf`;
    const blob = await res.blob();
    return { success: true, blob, fileName };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to generate date PDF report' };
  }
}

// =========================================================================
// Branch / Master Access Login & Real-Time Admin Password Manager APIs
// =========================================================================

export interface BranchLoginResult {
  success: boolean;
  token?: string;
  session?: BranchAuthSession;
  error?: string;
}

export interface GitHubSyncStatusInfo {
  configured: boolean;
  repo: string | null;
  branch: string;
}

export interface GitHubCommitOutcome {
  configured: boolean;
  synced: boolean;
  repo?: string;
  branch?: string;
  commitSha?: string;
  commitUrl?: string;
  message: string;
}

export interface BranchCredentialsListResponse {
  success: boolean;
  credentials?: BranchCredentialSummary[];
  githubStatus?: GitHubSyncStatusInfo;
  unauthorized?: boolean;
  error?: string;
}

export async function apiBranchLogin(loginId: string, password: string): Promise<BranchLoginResult> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/auth/branch-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginId, password }),
    });
    const parsed = await safeParseJsonResponse(res);
    if (parsed) return parsed;
    return {
      success: false,
      error: `Authentication service unavailable (HTTP ${res.status})`,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Login request failed' };
  }
}

export async function apiGetBranchSession(token: string): Promise<{
  success: boolean;
  authenticated: boolean;
  session: BranchAuthSession | null;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/auth/branch-session`, {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}` },
    });
    const parsed = await safeParseJsonResponse(res);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {}
  return { success: false, authenticated: false, session: null };
}

export async function apiBranchLogout(token: string | null): Promise<void> {
  if (!token) return;
  const base = getApiBaseUrl();
  try {
    await fetch(`${base}/api/auth/branch-logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch {}
}

export async function apiFetchBranchCredentials(
  adminToken: string
): Promise<BranchCredentialsListResponse> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/branch-credentials`, {
      cache: 'no-store',
      headers: buildAdminHeaders(adminToken),
    });
    const parsed = await safeParseJsonResponse(res);
    if (res.status === 401) {
      return { success: false, unauthorized: true, error: parsed?.error || 'Session expired' };
    }
    if (parsed) return parsed;
    return { success: false, error: `Failed to fetch credentials (HTTP ${res.status})` };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to fetch credentials' };
  }
}

export async function apiUpdateBranchPassword(
  loginId: string,
  newPassword: string,
  adminToken: string
): Promise<{
  success: boolean;
  credential?: BranchCredentialSummary;
  githubSync?: GitHubCommitOutcome;
  unauthorized?: boolean;
  error?: string;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/branch-credentials/update`, {
      method: 'POST',
      headers: buildAdminHeaders(adminToken, true),
      body: JSON.stringify({ loginId, newPassword }),
    });
    const parsed = await safeParseJsonResponse(res);
    if (res.status === 401) {
      return { success: false, unauthorized: true, error: parsed?.error || 'Session expired' };
    }
    if (parsed) return parsed;
    return { success: false, error: `Password update failed (HTTP ${res.status})` };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Password update failed' };
  }
}

export async function apiBulkUpdateBranchPasswords(
  updates: Array<{ loginId: string; newPassword: string }>,
  adminToken: string
): Promise<{
  success: boolean;
  updatedIds?: string[];
  credentials?: BranchCredentialSummary[];
  githubSync?: GitHubCommitOutcome;
  unauthorized?: boolean;
  error?: string;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/branch-credentials/bulk-update`, {
      method: 'POST',
      headers: buildAdminHeaders(adminToken, true),
      body: JSON.stringify({ updates }),
    });
    const parsed = await safeParseJsonResponse(res);
    if (res.status === 401) {
      return { success: false, unauthorized: true, error: parsed?.error || 'Session expired' };
    }
    if (parsed) return parsed;
    return { success: false, error: `Bulk password update failed (HTTP ${res.status})` };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Bulk password update failed' };
  }
}

export async function apiCreateBranchUser(
  payload: {
    loginId: string;
    branchId?: string;
    allowedBranchIds?: string[];
    label?: string;
    password: string;
    allowedCategories: StockCategoryId[];
  },
  adminToken: string
): Promise<{
  success: boolean;
  credential?: BranchCredentialSummary;
  githubSync?: GitHubCommitOutcome;
  unauthorized?: boolean;
  error?: string;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/branch-credentials/create`, {
      method: 'POST',
      headers: buildAdminHeaders(adminToken, true),
      body: JSON.stringify(payload),
    });
    const parsed = await safeParseJsonResponse(res);
    if (res.status === 401) {
      return { success: false, unauthorized: true, error: parsed?.error || 'Session expired' };
    }
    if (parsed) return parsed;
    return { success: false, error: `Create user failed (HTTP ${res.status})` };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Create user failed' };
  }
}

export async function apiUpdateBranchUserPermissions(
  payload: {
    loginId: string;
    allowedBranchIds?: string[];
    allowedCategories: StockCategoryId[];
    label?: string;
  },
  adminToken: string
): Promise<{
  success: boolean;
  credential?: BranchCredentialSummary;
  githubSync?: GitHubCommitOutcome;
  unauthorized?: boolean;
  error?: string;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/branch-credentials/permissions`, {
      method: 'POST',
      headers: buildAdminHeaders(adminToken, true),
      body: JSON.stringify(payload),
    });
    const parsed = await safeParseJsonResponse(res);
    if (res.status === 401) {
      return { success: false, unauthorized: true, error: parsed?.error || 'Session expired' };
    }
    if (parsed) return parsed;
    return { success: false, error: `Permission update failed (HTTP ${res.status})` };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Permission update failed' };
  }
}

export async function apiDeleteBranchUser(
  loginId: string,
  adminToken: string
): Promise<{
  success: boolean;
  deletedLoginId?: string;
  githubSync?: GitHubCommitOutcome;
  unauthorized?: boolean;
  error?: string;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(
      `${base}/api/admin/branch-credentials/${encodeURIComponent(loginId)}`,
      {
        method: 'DELETE',
        headers: buildAdminHeaders(adminToken),
      }
    );
    const parsed = await safeParseJsonResponse(res);
    if (res.status === 401) {
      return { success: false, unauthorized: true, error: parsed?.error || 'Session expired' };
    }
    if (parsed) return parsed;
    return { success: false, error: `Delete user failed (HTTP ${res.status})` };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Delete user failed' };
  }
}

const STORAGE_KEY_CHARGERS = 'charger_stock_records_v1';

export function loadLocalChargers(): Record<string, any> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_CHARGERS);
    if (raw) return JSON.parse(raw);
  } catch {}
  return {};
}

export function saveLocalChargers(data: Record<string, any>) {
  try {
    localStorage.setItem(STORAGE_KEY_CHARGERS, JSON.stringify(data));
  } catch {}
}

export async function apiFetchChargers(): Promise<Record<string, any>> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/chargers`, {
      cache: 'no-store',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    if (res.status === 403) {
      return {};
    }
    if (res.ok) {
      const json = await res.json();
      if (json.success && json.data) {
        saveLocalChargers(json.data);
        return json.data;
      }
    }
  } catch (err) {
    console.warn('[API] Chargers fetch failed, using local cache:', err);
  }
  return loadLocalChargers();
}

export async function apiSaveChargerRecord(
  branchId: string,
  date: string,
  record: Record<string, any>
): Promise<any> {
  const compositeKey = `${branchId}::${date}`;
  const local = loadLocalChargers();
  const payload = {
    branchId,
    date,
    items: record,
    updatedAt: new Date().toISOString(),
  };
  local[compositeKey] = payload;
  saveLocalChargers(local);

  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/chargers`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify({ branchId, date, record }),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const { persistedToServer, persistedToRemote } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer && json?.data) {
      return {
        ...json.data,
        persistedToServer: true,
        persistedToRemote,
        storage: json.storage,
        error: json.remoteError,
      };
    }
    return {
      key: compositeKey,
      ...payload,
      persistedToServer: false,
      persistedToRemote: false,
      storage: json?.storage,
      error: json?.error || `Database rejected save (HTTP ${res.status})`,
    };
  } catch (err: any) {
    console.warn('[API] Cloud charger save deferred:', err);
    return {
      key: compositeKey,
      ...payload,
      persistedToServer: false,
      persistedToRemote: false,
      error: err?.message || 'Network unavailable',
    };
  }
}

// =========================================================================
// Full Charger Stock Ledger, Columns & Serials APIs (Parity with Battery Stock)
// =========================================================================

const STORAGE_KEY_PENDING_CHARGER_SYNC = 'charger_pending_sync_keys_v1';

export function getPendingChargerSyncKeys(): string[] {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_CHARGER_SYNC);
  } catch {}
  return [];
}

function setPendingChargerSyncKeys(_keys: string[]) {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_CHARGER_SYNC);
  } catch {}
}

export function addPendingChargerSyncKey(_key: string) {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_CHARGER_SYNC);
  } catch {}
}

export function removePendingChargerSyncKey(_key: string) {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_CHARGER_SYNC);
  } catch {}
}

export async function apiFetchChargerLedgersWithMeta(
  protectedKeys?: Set<string>,
  options?: { authoritativeServer?: boolean }
): Promise<FetchRecordsWithMetaResult> {
  const base = getApiBaseUrl();
  const localEpoch = getLocalResetEpoch();
  const localResetDate = getLocalResetDateIST();
  const local = prunePreResetRecords(loadLocalChargerLedgers(), localEpoch, localResetDate);

  try {
    const res = await fetch(`${base}/api/charger-records`, {
      cache: 'no-store',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    if (res.status === 403) {
      return {
        records: {},
        resetEpoch: localEpoch || undefined,
        resetDateIST: localResetDate || undefined,
        epochResetTriggered: false,
        fromRemote: true,
      };
    }
    const json = await safeParseJsonResponse(res);
    if (res.ok && json?.success && json?.data) {
      const isRemoteStorage = Boolean(
        json.storage !== 'local_file' &&
          json.connectionState !== 'local_mode' &&
          (json.remoteConnected ?? true)
      );
      const remoteEpoch: string | undefined = json.resetEpoch;
      const remoteResetDate: string | undefined = json.resetDateIST;

      if (localEpoch && remoteEpoch && localEpoch !== remoteEpoch) {
        clearAllLocalStockStorage(remoteEpoch, remoteResetDate);
        saveLocalChargerLedgers(json.data);
        return {
          records: json.data,
          resetEpoch: remoteEpoch,
          resetDateIST: remoteResetDate,
          epochResetTriggered: true,
          fromRemote: isRemoteStorage,
          storage: json.storage,
          connectionState: json.connectionState,
        };
      }
      if (!localEpoch && remoteEpoch) {
        setLocalResetEpoch(remoteEpoch);
        if (remoteResetDate) setLocalResetDateIST(remoteResetDate);
      }

      const effectiveEpoch = remoteEpoch || localEpoch;
      const effectiveDateIST = remoteResetDate || localResetDate;
      const prunedLocal = prunePreResetRecords(local, effectiveEpoch, effectiveDateIST);
      const combinedProtected = new Set([
        ...getPendingChargerSyncKeys(),
        ...(protectedKeys ? Array.from(protectedKeys) : []),
      ]);
      const { merged } = mergeRecordsByTimestamp(prunedLocal, json.data, combinedProtected, {
        authoritativeRemote: Boolean(options?.authoritativeServer || isRemoteStorage),
      });
      saveLocalChargerLedgers(merged);
      return {
        records: merged,
        resetEpoch: remoteEpoch,
        resetDateIST: remoteResetDate,
        epochResetTriggered: false,
        fromRemote: isRemoteStorage,
        storage: json.storage,
        connectionState: json.connectionState,
      };
    }
    return {
      records: local,
      resetEpoch: localEpoch || undefined,
      resetDateIST: localResetDate || undefined,
      epochResetTriggered: false,
      fromRemote: false,
      error: json?.error || `Database unavailable (HTTP ${res.status})`,
    };
  } catch (err: any) {
    console.warn('[API] Could not fetch remote charger ledgers, using local cache:', err);
    return {
      records: local,
      resetEpoch: localEpoch || undefined,
      resetDateIST: localResetDate || undefined,
      epochResetTriggered: false,
      fromRemote: false,
      error: err?.message || 'Network unavailable',
    };
  }
}

export async function apiSaveChargerLedgerWithMeta(
  record: DayRecord,
  writeOptions?: SaveRecordWriteOptions
): Promise<SaveRecordResponse> {
  const key = getBatteryRecordKey(record.branchId, record.date);
  const rawRec = record as DayRecord & {
    clientRequestId?: string;
    expectedLastModified?: string;
  };
  const clientRequestId = (writeOptions?.clientRequestId || rawRec.clientRequestId || '').trim();
  const expectedLastModified = (
    writeOptions?.expectedLastModified ||
    rawRec.expectedLastModified ||
    ''
  ).trim();
  const { clientRequestId: _omitReqId, expectedLastModified: _omitExpLm, ...cleanInput } = rawRec;
  const recordWithBranch: DayRecord = {
    ...cleanInput,
    branchId: cleanInput.branchId || DEFAULT_BRANCH_ID,
    lastModified: cleanInput.lastModified || new Date().toISOString(),
  };

  const local = loadLocalChargerLedgers();
  const prevEntry = local[key];

  const base = getApiBaseUrl();
  try {
    const headers = buildBranchHeaders(true);
    if (clientRequestId) headers['x-idempotency-key'] = clientRequestId;
    if (expectedLastModified) headers['x-expected-last-modified'] = expectedLastModified;

    const res = await fetch(`${base}/api/charger-records`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        ...recordWithBranch,
        ...(clientRequestId ? { clientRequestId } : {}),
        ...(expectedLastModified ? { expectedLastModified } : {}),
      }),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const {
      persistedToServer,
      persistedToRemote,
      isLocalMode,
      canClearPending,
      connectionState,
    } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer && json?.data) {
      if (canClearPending) {
        removePendingChargerSyncKey(key);
      }
      const updatedRecords: DayRecord[] = Array.isArray(json.updatedRecords)
        ? json.updatedRecords
        : [];
      if (persistedToRemote) {
        const refreshedLocal = loadLocalChargerLedgers();
        updatedRecords.forEach((uRec) => {
          if (!uRec?.date) return;
          const uKey = getBatteryRecordKey(uRec.branchId || recordWithBranch.branchId, uRec.date);
          refreshedLocal[uKey] = uRec;
        });
        refreshedLocal[key] = json.data;
        saveLocalChargerLedgers(refreshedLocal);
      }
      return {
        record: json.data,
        persistedToServer: true,
        persistedToRemote,
        isLocalMode,
        updatedRecords: updatedRecords.length > 0 ? updatedRecords : undefined,
        storage: json.storage,
        connectionState,
        reconciledDeletedSerials: Array.isArray(json.reconciledDeletedSerials)
          ? json.reconciledDeletedSerials
          : undefined,
        error: json.remoteError,
      };
    }
    const isRejected4xx = !res.ok && res.status >= 400 && res.status < 500;
    if (isRejected4xx) {
      const rolledBack = loadLocalChargerLedgers();
      if (prevEntry) {
        rolledBack[key] = prevEntry;
      } else {
        delete rolledBack[key];
      }
      saveLocalChargerLedgers(rolledBack);
      removePendingChargerSyncKey(key);
    }
    return {
      record: isRejected4xx && prevEntry ? prevEntry : json?.data || recordWithBranch,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      rejected4xx: isRejected4xx,
      statusCode: res.status,
      code: json?.code,
      details: json?.details,
      storage: json?.storage,
      connectionState: 'disconnected',
      error: json?.error || json?.remoteError || `Database rejected save (HTTP ${res.status})`,
    };
  } catch (err: any) {
    console.warn('[API] Direct Supabase charger save failed (not queued):', err);
    return {
      record: recordWithBranch,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      connectionState: 'disconnected',
      error: err?.message || 'Network unavailable',
    };
  }
}

export async function flushPendingChargerLedgersToServer(
  recordsSource?: Record<string, DayRecord>,
  extraKeysToPush?: string[]
): Promise<{ flushed: number; remaining: number }> {
  const local = recordsSource || loadLocalChargerLedgers();
  const keysToPush = Array.from(new Set([...getPendingChargerSyncKeys(), ...(extraKeysToPush || [])]));
  if (keysToPush.length === 0) {
    return { flushed: 0, remaining: 0 };
  }

  let flushed = 0;
  for (const key of keysToPush) {
    const rec = local[key];
    if (!rec) {
      removePendingChargerSyncKey(key);
      continue;
    }
    const res = await apiSaveChargerLedgerWithMeta(rec);
    if (res.persistedToRemote || !getPendingChargerSyncKeys().includes(key)) {
      flushed++;
    }
  }

  return {
    flushed,
    remaining: getPendingChargerSyncKeys().length,
  };
}

export async function apiDeleteChargerLedger(recordKey: string): Promise<boolean> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/charger-records/${encodeURIComponent(recordKey)}`, {
      method: 'DELETE',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const deleteOk = Boolean(
      res.ok && json?.success && (!json?.remoteRequired || json?.persistedToRemote)
    );
    if (deleteOk) {
      const local = loadLocalChargerLedgers();
      delete local[recordKey];
      saveLocalChargerLedgers(local);
      removePendingChargerSyncKey(recordKey);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function apiFetchChargerColumns(): Promise<BatteryColumn[]> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/charger-columns`, {
      cache: 'no-store',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    if (res.ok) {
      const json = await res.json();
      if (json.success && json.data) {
        if (!getPendingMetadataSyncKeys().includes('charger_columns')) {
          saveLocalChargerColumns(json.data);
          return json.data;
        }
      }
    }
  } catch (err) {
    console.warn('[API] Charger columns fetch failed, using local fallback:', err);
  }
  return loadLocalChargerColumns();
}

export async function apiSaveChargerColumnsWithMeta(
  columns: BatteryColumn[]
): Promise<SaveMetadataResult<BatteryColumn[]>> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/charger-columns`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(columns),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const {
      persistedToServer,
      persistedToRemote,
      isLocalMode,
      canClearPending,
      connectionState,
    } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer) {
      if (canClearPending) {
        removePendingMetadataSyncKey('charger_columns');
      }
      const saved = json?.data || columns;
      if (persistedToRemote) {
        saveLocalChargerColumns(saved);
      }
      return {
        data: saved,
        persistedToServer: true,
        persistedToRemote,
        isLocalMode,
        storage: json?.storage,
        connectionState,
        error: json?.remoteError,
      };
    }
    return {
      data: columns,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      storage: json?.storage,
      connectionState: 'disconnected',
      error: json?.error || `Database rejected save (HTTP ${res.status})`,
    };
  } catch (err: any) {
    console.warn('[API] Cloud charger columns save deferred:', err);
    return {
      data: columns,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      connectionState: 'disconnected',
      error: err?.message || 'Network unavailable',
    };
  }
}

export async function apiSaveChargerColumns(columns: BatteryColumn[]): Promise<BatteryColumn[]> {
  const res = await apiSaveChargerColumnsWithMeta(columns);
  return res.data;
}

const STORAGE_KEY_CHARGER_SERIALS = 'charger_serials_v1';
const STORAGE_KEY_PENDING_CHARGER_SERIAL_SYNC = 'charger_pending_serial_sync_keys_v1';

export function getPendingChargerSerialSyncKeys(): string[] {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_CHARGER_SERIAL_SYNC);
  } catch {}
  return [];
}

function setPendingChargerSerialSyncKeys(_keys: string[]) {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_CHARGER_SERIAL_SYNC);
  } catch {}
}

export function addPendingChargerSerialSyncKey(_serialNo: string) {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_CHARGER_SERIAL_SYNC);
  } catch {}
}

export function removePendingChargerSerialSyncKey(_serialNo: string) {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_CHARGER_SERIAL_SYNC);
  } catch {}
}

export function loadLocalChargerSerials(): Record<string, BatterySerialItem> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_CHARGER_SERIALS);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return parsed;
      }
    }
  } catch (e) {
    console.error('Failed to load local charger serials', e);
  }
  return {};
}

export function saveLocalChargerSerials(serials: Record<string, BatterySerialItem>) {
  try {
    localStorage.setItem(STORAGE_KEY_CHARGER_SERIALS, JSON.stringify(serials));
  } catch (e) {
    console.error('Failed to save local charger serials', e);
  }
}

export async function apiFetchChargerSerials(
  protectedKeys?: Set<string>,
  options?: { authoritativeServer?: boolean }
): Promise<Record<string, BatterySerialItem>> {
  const base = getApiBaseUrl();
  const localEpoch = getLocalResetEpoch();
  const localResetDate = getLocalResetDateIST();
  const local = prunePreResetSerials(loadLocalChargerSerials(), localEpoch, localResetDate);

  try {
    const res = await fetch(`${base}/api/charger-serials`, {
      cache: 'no-store',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    if (res.status === 403) {
      return {};
    }
    if (res.ok) {
      const json = await res.json();
      if (json.success && json.data) {
        const isRemoteStorage = Boolean(
          json.storage !== 'local_file' &&
            json.connectionState !== 'local_mode' &&
            (json.remoteConnected ?? true)
        );
        const remoteEpoch: string | undefined = json.resetEpoch;
        const remoteResetDate: string | undefined = json.resetDateIST;
        if (localEpoch && remoteEpoch && localEpoch !== remoteEpoch) {
          saveLocalChargerSerials(json.data);
          return json.data;
        }
        const prunedLocal = prunePreResetSerials(
          local,
          remoteEpoch || localEpoch,
          remoteResetDate || localResetDate
        );
        const combinedProtected = new Set([
          ...getPendingChargerSerialSyncKeys(),
          ...(protectedKeys ? Array.from(protectedKeys) : []),
        ]);
        const { merged } = mergeSerialsByHistory(prunedLocal, json.data, combinedProtected, {
          authoritativeRemote: Boolean(options?.authoritativeServer || isRemoteStorage),
          deletedTombstones: getLocalSerialTombstones('charger'),
          preferServerOnConflict: Boolean(options?.authoritativeServer),
        });
        saveLocalChargerSerials(merged);
        return merged;
      }
    }
  } catch (err) {
    console.warn('[API] Charger serials fetch failed, using local cache:', err);
  }
  return local;
}

export async function apiSaveChargerSerialWithMeta(
  item: BatterySerialItem
): Promise<SaveSerialResult> {
  const normalized: BatterySerialItem = {
    ...item,
    serialNo: item.serialNo.trim().toUpperCase(),
  };
  const local = loadLocalChargerSerials();
  const prevEntry = local[normalized.serialNo];

  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/charger-serials`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(normalized),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const {
      persistedToServer,
      persistedToRemote,
      isLocalMode,
      canClearPending,
      connectionState,
    } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer && json?.data) {
      if (canClearPending) {
        removePendingChargerSerialSyncKey(normalized.serialNo);
      }
      clearLocalSerialTombstone('charger', normalized.serialNo);
      if (persistedToRemote) {
        const refreshed = loadLocalChargerSerials();
        refreshed[normalized.serialNo] = json.data;
        saveLocalChargerSerials(refreshed);
      }
      return {
        item: json.data,
        persistedToServer: true,
        persistedToRemote,
        isLocalMode,
        storage: json.storage,
        connectionState,
        error: json.remoteError,
      };
    }
    const isRejected4xx = !res.ok && res.status >= 400 && res.status < 500;
    if (isRejected4xx) {
      const rolledBack = loadLocalChargerSerials();
      if (prevEntry) {
        rolledBack[normalized.serialNo] = prevEntry;
      } else {
        delete rolledBack[normalized.serialNo];
      }
      saveLocalChargerSerials(rolledBack);
      removePendingChargerSerialSyncKey(normalized.serialNo);
    }
    return {
      item: isRejected4xx && prevEntry ? prevEntry : normalized,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      rejected4xx: isRejected4xx,
      storage: json?.storage,
      connectionState: isRejected4xx ? json?.connectionState || 'disconnected' : 'disconnected',
      error: json?.error || json?.remoteError || `Database rejected save (HTTP ${res.status})`,
    };
  } catch (err: any) {
    console.warn('[API] Cloud save charger serial deferred:', err);
    return {
      item: normalized,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      connectionState: 'disconnected',
      error: err?.message || 'Network unavailable',
    };
  }
}

export async function apiSaveChargerSerial(item: BatterySerialItem): Promise<BatterySerialItem> {
  const res = await apiSaveChargerSerialWithMeta(item);
  return res.item;
}

export async function apiBulkSaveChargerSerialsWithMeta(
  items: BatterySerialItem[]
): Promise<BulkSaveSerialsResult> {
  const normalizedItems = items.map((item) => ({
    ...item,
    serialNo: item.serialNo.trim().toUpperCase(),
  }));
  const local = loadLocalChargerSerials();
  const prevSnapshot: Record<string, BatterySerialItem | undefined> = {};
  normalizedItems.forEach((item) => {
    prevSnapshot[item.serialNo] = local[item.serialNo];
  });

  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/charger-serials/bulk`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(normalizedItems),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const {
      persistedToServer,
      persistedToRemote,
      isLocalMode,
      canClearPending,
      connectionState,
    } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer && json?.data) {
      if (canClearPending) {
        normalizedItems.forEach((it) => removePendingChargerSerialSyncKey(it.serialNo));
      }
      normalizedItems.forEach((it) => clearLocalSerialTombstone('charger', it.serialNo));
      if (persistedToRemote && Array.isArray(json.data)) {
        const refreshed = loadLocalChargerSerials();
        json.data.forEach((savedItem: BatterySerialItem) => {
          if (savedItem?.serialNo) {
            refreshed[savedItem.serialNo.trim().toUpperCase()] = savedItem;
          }
        });
        saveLocalChargerSerials(refreshed);
      }
      return {
        items: json.data,
        persistedToServer: true,
        persistedToRemote,
        isLocalMode,
        storage: json.storage,
        connectionState,
        error: json.remoteError,
      };
    }
    const isRejected4xx = !res.ok && res.status >= 400 && res.status < 500;
    if (isRejected4xx) {
      const rolledBack = loadLocalChargerSerials();
      normalizedItems.forEach((it) => {
        const prev = prevSnapshot[it.serialNo];
        if (prev) {
          rolledBack[it.serialNo] = prev;
        } else {
          delete rolledBack[it.serialNo];
        }
        removePendingChargerSerialSyncKey(it.serialNo);
      });
      saveLocalChargerSerials(rolledBack);
    }
    return {
      items: normalizedItems,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      rejected4xx: isRejected4xx,
      storage: json?.storage,
      connectionState: isRejected4xx ? json?.connectionState || 'disconnected' : 'disconnected',
      error: json?.error || json?.remoteError || `Database rejected bulk save (HTTP ${res.status})`,
    };
  } catch (err: any) {
    console.warn('[API] Cloud bulk save charger serials deferred:', err);
    return {
      items: normalizedItems,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      connectionState: 'disconnected',
      error: err?.message || 'Network unavailable',
    };
  }
}

export async function apiBulkSaveChargerSerials(
  items: BatterySerialItem[]
): Promise<BatterySerialItem[]> {
  const res = await apiBulkSaveChargerSerialsWithMeta(items);
  return res.items;
}

export async function flushPendingChargerSerialsToServer(
  serialsMap: Record<string, BatterySerialItem>,
  explicitKeys?: string[]
): Promise<number> {
  const keysToFlush = Array.from(
    new Set([...(explicitKeys || []), ...getPendingChargerSerialSyncKeys()])
  );
  const items = keysToFlush
    .map((k) => serialsMap[k])
    .filter((item): item is BatterySerialItem => {
      if (!item || !item.serialNo) return false;
      if (isSerialSuppressedByTombstone('charger', item)) {
        removePendingChargerSerialSyncKey(item.serialNo);
        return false;
      }
      return true;
    });

  if (items.length === 0) return 0;

  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/charger-serials/bulk`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(items),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const { persistedToServer, canClearPending } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer && canClearPending) {
      items.forEach((it) => removePendingChargerSerialSyncKey(it.serialNo));
      return items.length;
    }
    if (!res.ok && res.status >= 400 && res.status < 500) {
      let flushed = 0;
      for (const it of items) {
        const clean = it.serialNo.trim().toUpperCase();
        try {
          const singleRes = await fetch(`${base}/api/charger-serials`, {
            method: 'POST',
            headers: buildBranchHeaders(true),
            body: JSON.stringify({ ...it, serialNo: clean }),
          });
          handleMaybeUnauthorized(singleRes);
          const singleJson = await safeParseJsonResponse(singleRes);
          const singleEval = evaluateServerPersistence(singleRes.ok, singleJson);
          if (singleEval.persistedToServer && singleEval.canClearPending) {
            removePendingChargerSerialSyncKey(clean);
            flushed += 1;
          } else if (!singleRes.ok && singleRes.status >= 400 && singleRes.status < 500) {
            removePendingChargerSerialSyncKey(clean);
            const cur = loadLocalChargerSerials();
            if (cur[clean] || cur[it.serialNo]) {
              delete cur[clean];
              delete cur[it.serialNo];
              saveLocalChargerSerials(cur);
            }
          }
        } catch {}
      }
      return flushed;
    }
  } catch (err) {
    console.warn('[API] Pending charger serial flush deferred:', err);
  }
  return 0;
}

export async function apiDeleteChargerSerial(serialNo: string): Promise<boolean> {
  const clean = serialNo.trim().toUpperCase();
  if (!clean) return false;

  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/charger-serials/${encodeURIComponent(clean)}`, {
      method: 'DELETE',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const deleteOk = Boolean(
      res.ok && json?.success && (!json?.remoteRequired || json?.persistedToRemote)
    );
    if (deleteOk) {
      recordLocalSerialTombstone('charger', clean);
      const local = loadLocalChargerSerials();
      if (local[clean] || local[serialNo]) {
        delete local[clean];
        delete local[serialNo];
        saveLocalChargerSerials(local);
      }
      removePendingChargerSerialSyncKey(clean);
      broadcastLocalRealtimeEvent('CHARGER_SERIAL_DELETED', { serialNo: clean });
      broadcastLocalRealtimeEvent('CHARGER_BOXES_UPDATED', { reason: 'charger_serial_deleted', serialNo: clean });
      return true;
    }
  } catch (err) {
    console.warn('[API] Cloud delete charger serial failed:', err);
  }
  return false;
}

// =========================================================================
// Full Vehicle Stock Ledger, Columns & Serials APIs (Parity with Battery Stock)
// =========================================================================

const STORAGE_KEY_PENDING_VEHICLE_LEDGER_SYNC = 'vehicle_ledger_pending_sync_keys_v1';

export function getPendingVehicleLedgerSyncKeys(): string[] {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_VEHICLE_LEDGER_SYNC);
  } catch {}
  return [];
}

function setPendingVehicleLedgerSyncKeys(_keys: string[]) {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_VEHICLE_LEDGER_SYNC);
  } catch {}
}

export function addPendingVehicleLedgerSyncKey(_key: string) {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_VEHICLE_LEDGER_SYNC);
  } catch {}
}

export function removePendingVehicleLedgerSyncKey(_key: string) {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_VEHICLE_LEDGER_SYNC);
  } catch {}
}

export async function apiFetchVehicleLedgersWithMeta(
  protectedKeys?: Set<string>,
  options?: { authoritativeServer?: boolean }
): Promise<FetchRecordsWithMetaResult> {
  const base = getApiBaseUrl();
  const localEpoch = getLocalResetEpoch();
  const localResetDate = getLocalResetDateIST();
  const local = prunePreResetRecords(loadLocalVehicleLedgers(), localEpoch, localResetDate);

  try {
    const res = await fetch(`${base}/api/vehicle-records`, {
      cache: 'no-store',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    if (res.status === 403) {
      return {
        records: {},
        resetEpoch: localEpoch || undefined,
        resetDateIST: localResetDate || undefined,
        epochResetTriggered: false,
        fromRemote: true,
      };
    }
    if (res.ok) {
      const json = await res.json();
      if (json.success && json.data) {
        const isRemoteStorage = Boolean(
          json.storage !== 'local_file' &&
            json.connectionState !== 'local_mode' &&
            (json.remoteConnected ?? true)
        );
        const remoteEpoch: string | undefined = json.resetEpoch;
        const remoteResetDate: string | undefined = json.resetDateIST;

        if (localEpoch && remoteEpoch && localEpoch !== remoteEpoch) {
          clearAllLocalStockStorage(remoteEpoch, remoteResetDate);
          saveLocalVehicleLedgers(json.data);
          return {
            records: json.data,
            resetEpoch: remoteEpoch,
            resetDateIST: remoteResetDate,
            epochResetTriggered: true,
            fromRemote: isRemoteStorage,
            storage: json.storage,
            connectionState: json.connectionState,
          };
        }
        if (!localEpoch && remoteEpoch) {
          setLocalResetEpoch(remoteEpoch);
          if (remoteResetDate) setLocalResetDateIST(remoteResetDate);
        }

        const effectiveEpoch = remoteEpoch || localEpoch;
        const effectiveDateIST = remoteResetDate || localResetDate;
        const prunedLocal = prunePreResetRecords(local, effectiveEpoch, effectiveDateIST);
        const combinedProtected = new Set([
          ...getPendingVehicleLedgerSyncKeys(),
          ...(protectedKeys ? Array.from(protectedKeys) : []),
        ]);
        const { merged } = mergeRecordsByTimestamp(prunedLocal, json.data, combinedProtected, {
          authoritativeRemote: Boolean(options?.authoritativeServer || isRemoteStorage),
        });
        saveLocalVehicleLedgers(merged);
        return {
          records: merged,
          resetEpoch: remoteEpoch,
          resetDateIST: remoteResetDate,
          epochResetTriggered: false,
          fromRemote: isRemoteStorage,
          storage: json.storage,
          connectionState: json.connectionState,
        };
      }
      return {
        records: local,
        resetEpoch: localEpoch || undefined,
        resetDateIST: localResetDate || undefined,
        epochResetTriggered: false,
        fromRemote: false,
        error: `Database unavailable (HTTP ${res.status})`,
      };
    }
  } catch (err: any) {
    console.warn('[API] Could not fetch remote vehicle ledgers, using local cache:', err);
    return {
      records: local,
      resetEpoch: localEpoch || undefined,
      resetDateIST: localResetDate || undefined,
      epochResetTriggered: false,
      fromRemote: false,
      error: err?.message || 'Network unavailable',
    };
  }
  return {
    records: local,
    resetEpoch: localEpoch || undefined,
    resetDateIST: localResetDate || undefined,
    epochResetTriggered: false,
    fromRemote: false,
    error: 'Database unavailable',
  };
}

export async function apiSaveVehicleLedgerWithMeta(
  record: DayRecord,
  writeOptions?: SaveRecordWriteOptions
): Promise<SaveRecordResponse> {
  const key = getBatteryRecordKey(record.branchId, record.date);
  const rawRec = record as DayRecord & {
    clientRequestId?: string;
    expectedLastModified?: string;
  };
  const clientRequestId = (writeOptions?.clientRequestId || rawRec.clientRequestId || '').trim();
  const expectedLastModified = (
    writeOptions?.expectedLastModified ||
    rawRec.expectedLastModified ||
    ''
  ).trim();
  const { clientRequestId: _omitReqId, expectedLastModified: _omitExpLm, ...cleanInput } = rawRec;
  const recordWithBranch: DayRecord = {
    ...cleanInput,
    branchId: cleanInput.branchId || DEFAULT_BRANCH_ID,
    lastModified: cleanInput.lastModified || new Date().toISOString(),
  };

  const local = loadLocalVehicleLedgers();
  const prevEntry = local[key];

  const base = getApiBaseUrl();
  try {
    const headers = buildBranchHeaders(true);
    if (clientRequestId) headers['x-idempotency-key'] = clientRequestId;
    if (expectedLastModified) headers['x-expected-last-modified'] = expectedLastModified;

    const res = await fetch(`${base}/api/vehicle-records`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        ...recordWithBranch,
        ...(clientRequestId ? { clientRequestId } : {}),
        ...(expectedLastModified ? { expectedLastModified } : {}),
      }),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const {
      persistedToServer,
      persistedToRemote,
      isLocalMode,
      canClearPending,
      connectionState,
    } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer && json?.data) {
      if (canClearPending) {
        removePendingVehicleLedgerSyncKey(key);
      }
      const updatedRecords: DayRecord[] = Array.isArray(json.updatedRecords)
        ? json.updatedRecords
        : [];
      if (persistedToRemote) {
        const refreshedLocal = loadLocalVehicleLedgers();
        updatedRecords.forEach((uRec) => {
          if (!uRec?.date) return;
          const uKey = getBatteryRecordKey(uRec.branchId || recordWithBranch.branchId, uRec.date);
          refreshedLocal[uKey] = uRec;
        });
        refreshedLocal[key] = json.data;
        saveLocalVehicleLedgers(refreshedLocal);
      }
      return {
        record: json.data,
        persistedToServer: true,
        persistedToRemote,
        isLocalMode,
        updatedRecords: updatedRecords.length > 0 ? updatedRecords : undefined,
        storage: json.storage,
        connectionState,
        reconciledDeletedSerials: Array.isArray(json.reconciledDeletedSerials)
          ? json.reconciledDeletedSerials
          : undefined,
        error: json.remoteError,
      };
    }
    const isRejected4xx = !res.ok && res.status >= 400 && res.status < 500;
    if (isRejected4xx) {
      const rolledBack = loadLocalVehicleLedgers();
      if (prevEntry) {
        rolledBack[key] = prevEntry;
      } else {
        delete rolledBack[key];
      }
      saveLocalVehicleLedgers(rolledBack);
      removePendingVehicleLedgerSyncKey(key);
    }
    return {
      record: isRejected4xx && prevEntry ? prevEntry : json?.data || recordWithBranch,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      rejected4xx: isRejected4xx,
      statusCode: res.status,
      code: json?.code,
      details: json?.details,
      storage: json?.storage,
      connectionState: 'disconnected',
      error: json?.error || json?.remoteError || `Database rejected save (HTTP ${res.status})`,
    };
  } catch (err: any) {
    console.warn('[API] Direct Supabase vehicle save failed (not queued):', err);
    return {
      record: recordWithBranch,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      connectionState: 'disconnected',
      error: err?.message || 'Network unavailable',
    };
  }
}

export async function flushPendingVehicleLedgersToServer(
  recordsSource?: Record<string, DayRecord>,
  extraKeysToPush?: string[]
): Promise<{ flushed: number; remaining: number }> {
  const local = recordsSource || loadLocalVehicleLedgers();
  const keysToPush = Array.from(
    new Set([...getPendingVehicleLedgerSyncKeys(), ...(extraKeysToPush || [])])
  );
  if (keysToPush.length === 0) {
    return { flushed: 0, remaining: 0 };
  }

  let flushed = 0;
  for (const key of keysToPush) {
    const rec = local[key];
    if (!rec) {
      removePendingVehicleLedgerSyncKey(key);
      continue;
    }
    const res = await apiSaveVehicleLedgerWithMeta(rec);
    if (res.persistedToRemote || !getPendingVehicleLedgerSyncKeys().includes(key)) {
      flushed++;
    }
  }

  return {
    flushed,
    remaining: getPendingVehicleLedgerSyncKeys().length,
  };
}

export async function apiDeleteVehicleLedger(recordKey: string): Promise<boolean> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/vehicle-records/${encodeURIComponent(recordKey)}`, {
      method: 'DELETE',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const deleteOk = Boolean(
      res.ok && json?.success && (!json?.remoteRequired || json?.persistedToRemote)
    );
    if (deleteOk) {
      const local = loadLocalVehicleLedgers();
      delete local[recordKey];
      saveLocalVehicleLedgers(local);
      removePendingVehicleLedgerSyncKey(recordKey);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function apiFetchVehicleColumns(): Promise<BatteryColumn[]> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/vehicle-columns`, {
      cache: 'no-store',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    if (res.ok) {
      const json = await res.json();
      if (json.success && json.data) {
        if (!getPendingMetadataSyncKeys().includes('vehicle_columns')) {
          saveLocalVehicleColumns(json.data);
          return json.data;
        }
      }
    }
  } catch (err) {
    console.warn('[API] Vehicle columns fetch failed, using local fallback:', err);
  }
  return loadLocalVehicleColumns();
}

export async function apiSaveVehicleColumnsWithMeta(
  columns: BatteryColumn[]
): Promise<SaveMetadataResult<BatteryColumn[]>> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/vehicle-columns`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(columns),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const {
      persistedToServer,
      persistedToRemote,
      isLocalMode,
      canClearPending,
      connectionState,
    } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer) {
      if (canClearPending) {
        removePendingMetadataSyncKey('vehicle_columns');
      }
      const saved = json?.data || columns;
      if (persistedToRemote) {
        saveLocalVehicleColumns(saved);
      }
      return {
        data: saved,
        persistedToServer: true,
        persistedToRemote,
        isLocalMode,
        storage: json?.storage,
        connectionState,
        error: json?.remoteError,
      };
    }
    return {
      data: columns,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      storage: json?.storage,
      connectionState: 'disconnected',
      error: json?.error || `Database rejected save (HTTP ${res.status})`,
    };
  } catch (err: any) {
    console.warn('[API] Cloud vehicle columns save deferred:', err);
    return {
      data: columns,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      connectionState: 'disconnected',
      error: err?.message || 'Network unavailable',
    };
  }
}

export async function apiSaveVehicleColumns(columns: BatteryColumn[]): Promise<BatteryColumn[]> {
  const res = await apiSaveVehicleColumnsWithMeta(columns);
  return res.data;
}

const STORAGE_KEY_VEHICLE_SERIALS = 'vehicle_serials_v1';
const STORAGE_KEY_PENDING_VEHICLE_SERIAL_SYNC = 'vehicle_pending_serial_sync_keys_v1';

export function getPendingVehicleSerialSyncKeys(): string[] {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_VEHICLE_SERIAL_SYNC);
  } catch {}
  return [];
}

function setPendingVehicleSerialSyncKeys(_keys: string[]) {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_VEHICLE_SERIAL_SYNC);
  } catch {}
}

export function addPendingVehicleSerialSyncKey(_serialNo: string) {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_VEHICLE_SERIAL_SYNC);
  } catch {}
}

export function removePendingVehicleSerialSyncKey(_serialNo: string) {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_VEHICLE_SERIAL_SYNC);
  } catch {}
}

export function loadLocalVehicleSerials(): Record<string, BatterySerialItem> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_VEHICLE_SERIALS);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return parsed;
      }
    }
  } catch (e) {
    console.error('Failed to load local vehicle serials', e);
  }
  return {};
}

export function saveLocalVehicleSerials(serials: Record<string, BatterySerialItem>) {
  try {
    localStorage.setItem(STORAGE_KEY_VEHICLE_SERIALS, JSON.stringify(serials));
  } catch (e) {
    console.error('Failed to save local vehicle serials', e);
  }
}

export async function apiFetchVehicleSerials(
  protectedKeys?: Set<string>,
  options?: { authoritativeServer?: boolean }
): Promise<Record<string, BatterySerialItem>> {
  const base = getApiBaseUrl();
  const localEpoch = getLocalResetEpoch();
  const localResetDate = getLocalResetDateIST();
  const local = prunePreResetSerials(loadLocalVehicleSerials(), localEpoch, localResetDate);

  try {
    const res = await fetch(`${base}/api/vehicle-serials`, {
      cache: 'no-store',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    if (res.status === 403) {
      return {};
    }
    if (res.ok) {
      const json = await res.json();
      if (json.success && json.data) {
        const isRemoteStorage = Boolean(
          json.storage !== 'local_file' &&
            json.connectionState !== 'local_mode' &&
            (json.remoteConnected ?? true)
        );
        const remoteEpoch: string | undefined = json.resetEpoch;
        const remoteResetDate: string | undefined = json.resetDateIST;
        if (localEpoch && remoteEpoch && localEpoch !== remoteEpoch) {
          saveLocalVehicleSerials(json.data);
          return json.data;
        }
        const prunedLocal = prunePreResetSerials(
          local,
          remoteEpoch || localEpoch,
          remoteResetDate || localResetDate
        );
        const combinedProtected = new Set([
          ...getPendingVehicleSerialSyncKeys(),
          ...(protectedKeys ? Array.from(protectedKeys) : []),
        ]);
        const { merged } = mergeSerialsByHistory(prunedLocal, json.data, combinedProtected, {
          authoritativeRemote: Boolean(options?.authoritativeServer || isRemoteStorage),
          deletedTombstones: getLocalSerialTombstones('vehicle'),
          preferServerOnConflict: Boolean(options?.authoritativeServer),
        });
        saveLocalVehicleSerials(merged);
        return merged;
      }
    }
  } catch (err) {
    console.warn('[API] Vehicle serials fetch failed, using local cache:', err);
  }
  return local;
}

export async function apiSaveVehicleSerialWithMeta(
  item: BatterySerialItem
): Promise<SaveSerialResult> {
  const normalized: BatterySerialItem = {
    ...item,
    serialNo: item.serialNo.trim().toUpperCase(),
  };
  const local = loadLocalVehicleSerials();
  const prevEntry = local[normalized.serialNo];

  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/vehicle-serials`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(normalized),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const {
      persistedToServer,
      persistedToRemote,
      isLocalMode,
      canClearPending,
      connectionState,
    } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer && json?.data) {
      if (canClearPending) {
        removePendingVehicleSerialSyncKey(normalized.serialNo);
      }
      clearLocalSerialTombstone('vehicle', normalized.serialNo);
      if (persistedToRemote) {
        const refreshed = loadLocalVehicleSerials();
        refreshed[normalized.serialNo] = json.data;
        saveLocalVehicleSerials(refreshed);
      }
      return {
        item: json.data,
        persistedToServer: true,
        persistedToRemote,
        isLocalMode,
        storage: json.storage,
        connectionState,
        error: json.remoteError,
      };
    }
    const isRejected4xx = !res.ok && res.status >= 400 && res.status < 500;
    if (isRejected4xx) {
      const rolledBack = loadLocalVehicleSerials();
      if (prevEntry) {
        rolledBack[normalized.serialNo] = prevEntry;
      } else {
        delete rolledBack[normalized.serialNo];
      }
      saveLocalVehicleSerials(rolledBack);
      removePendingVehicleSerialSyncKey(normalized.serialNo);
    }
    return {
      item: isRejected4xx && prevEntry ? prevEntry : normalized,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      rejected4xx: isRejected4xx,
      storage: json?.storage,
      connectionState: isRejected4xx ? json?.connectionState || 'disconnected' : 'disconnected',
      error: json?.error || json?.remoteError || `Database rejected save (HTTP ${res.status})`,
    };
  } catch (err: any) {
    console.warn('[API] Cloud save vehicle serial deferred:', err);
    return {
      item: normalized,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      connectionState: 'disconnected',
      error: err?.message || 'Network unavailable',
    };
  }
}

export async function apiSaveVehicleSerial(item: BatterySerialItem): Promise<BatterySerialItem> {
  const res = await apiSaveVehicleSerialWithMeta(item);
  return res.item;
}

export async function apiBulkSaveVehicleSerialsWithMeta(
  items: BatterySerialItem[]
): Promise<BulkSaveSerialsResult> {
  const normalizedItems = items.map((item) => ({
    ...item,
    serialNo: item.serialNo.trim().toUpperCase(),
  }));
  const local = loadLocalVehicleSerials();
  const prevSnapshot: Record<string, BatterySerialItem | undefined> = {};
  normalizedItems.forEach((item) => {
    prevSnapshot[item.serialNo] = local[item.serialNo];
  });

  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/vehicle-serials/bulk`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(normalizedItems),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const {
      persistedToServer,
      persistedToRemote,
      isLocalMode,
      canClearPending,
      connectionState,
    } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer && json?.data) {
      if (canClearPending) {
        normalizedItems.forEach((it) => removePendingVehicleSerialSyncKey(it.serialNo));
      }
      normalizedItems.forEach((it) => clearLocalSerialTombstone('vehicle', it.serialNo));
      if (persistedToRemote && Array.isArray(json.data)) {
        const refreshed = loadLocalVehicleSerials();
        json.data.forEach((savedItem: BatterySerialItem) => {
          if (savedItem?.serialNo) {
            refreshed[savedItem.serialNo.trim().toUpperCase()] = savedItem;
          }
        });
        saveLocalVehicleSerials(refreshed);
      }
      return {
        items: json.data,
        persistedToServer: true,
        persistedToRemote,
        isLocalMode,
        storage: json.storage,
        connectionState,
        error: json.remoteError,
      };
    }
    const isRejected4xx = !res.ok && res.status >= 400 && res.status < 500;
    if (isRejected4xx) {
      const rolledBack = loadLocalVehicleSerials();
      normalizedItems.forEach((it) => {
        const prev = prevSnapshot[it.serialNo];
        if (prev) {
          rolledBack[it.serialNo] = prev;
        } else {
          delete rolledBack[it.serialNo];
        }
        removePendingVehicleSerialSyncKey(it.serialNo);
      });
      saveLocalVehicleSerials(rolledBack);
    }
    return {
      items: normalizedItems,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      rejected4xx: isRejected4xx,
      storage: json?.storage,
      connectionState: isRejected4xx ? json?.connectionState || 'disconnected' : 'disconnected',
      error: json?.error || json?.remoteError || `Database rejected bulk save (HTTP ${res.status})`,
    };
  } catch (err: any) {
    console.warn('[API] Cloud bulk save vehicle serials deferred:', err);
    return {
      items: normalizedItems,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      connectionState: 'disconnected',
      error: err?.message || 'Network unavailable',
    };
  }
}

export async function apiBulkSaveVehicleSerials(
  items: BatterySerialItem[]
): Promise<BatterySerialItem[]> {
  const res = await apiBulkSaveVehicleSerialsWithMeta(items);
  return res.items;
}

export async function flushPendingVehicleSerialsToServer(
  serialsMap: Record<string, BatterySerialItem>,
  explicitKeys?: string[]
): Promise<number> {
  const keysToFlush = Array.from(
    new Set([...(explicitKeys || []), ...getPendingVehicleSerialSyncKeys()])
  );
  const items = keysToFlush
    .map((k) => serialsMap[k])
    .filter((item): item is BatterySerialItem => {
      if (!item || !item.serialNo) return false;
      if (isSerialSuppressedByTombstone('vehicle', item)) {
        removePendingVehicleSerialSyncKey(item.serialNo);
        return false;
      }
      return true;
    });

  if (items.length === 0) return 0;

  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/vehicle-serials/bulk`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(items),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const { persistedToServer, canClearPending } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer && canClearPending) {
      items.forEach((it) => removePendingVehicleSerialSyncKey(it.serialNo));
      return items.length;
    }
    if (!res.ok && res.status >= 400 && res.status < 500) {
      let flushed = 0;
      for (const it of items) {
        const clean = it.serialNo.trim().toUpperCase();
        try {
          const singleRes = await fetch(`${base}/api/vehicle-serials`, {
            method: 'POST',
            headers: buildBranchHeaders(true),
            body: JSON.stringify({ ...it, serialNo: clean }),
          });
          handleMaybeUnauthorized(singleRes);
          const singleJson = await safeParseJsonResponse(singleRes);
          const singleEval = evaluateServerPersistence(singleRes.ok, singleJson);
          if (singleEval.persistedToServer && singleEval.canClearPending) {
            removePendingVehicleSerialSyncKey(clean);
            flushed += 1;
          } else if (!singleRes.ok && singleRes.status >= 400 && singleRes.status < 500) {
            removePendingVehicleSerialSyncKey(clean);
            const cur = loadLocalVehicleSerials();
            if (cur[clean] || cur[it.serialNo]) {
              delete cur[clean];
              delete cur[it.serialNo];
              saveLocalVehicleSerials(cur);
            }
          }
        } catch {}
      }
      return flushed;
    }
  } catch (err) {
    console.warn('[API] Pending vehicle serial flush deferred:', err);
  }
  return 0;
}

export async function apiDeleteVehicleSerial(serialNo: string): Promise<boolean> {
  const clean = serialNo.trim().toUpperCase();
  if (!clean) return false;

  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/vehicle-serials/${encodeURIComponent(clean)}`, {
      method: 'DELETE',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const deleteOk = Boolean(
      res.ok && json?.success && (!json?.remoteRequired || json?.persistedToRemote)
    );
    if (deleteOk) {
      recordLocalSerialTombstone('vehicle', clean);
      const local = loadLocalVehicleSerials();
      if (local[clean] || local[serialNo]) {
        delete local[clean];
        delete local[serialNo];
        saveLocalVehicleSerials(local);
      }
      removePendingVehicleSerialSyncKey(clean);
      broadcastLocalRealtimeEvent('VEHICLE_SERIAL_DELETED', { serialNo: clean });
      return true;
    }
  } catch (err) {
    console.warn('[API] Cloud delete vehicle serial failed:', err);
  }
  return false;
}

const STORAGE_KEY_VEHICLES = 'vehicle_stock_records_v1';
const STORAGE_KEY_PENDING_VEHICLE_SYNC = 'vehicle_pending_sync_keys_v1';

export function getPendingVehicleSyncKeys(): string[] {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_VEHICLE_SYNC);
  } catch {}
  return [];
}

function setPendingVehicleSyncKeys(_keys: string[]) {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_VEHICLE_SYNC);
  } catch {}
}

export function addPendingVehicleSyncKey(_key: string) {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_VEHICLE_SYNC);
  } catch {}
}

export function removePendingVehicleSyncKey(_key: string) {
  try {
    localStorage.removeItem(STORAGE_KEY_PENDING_VEHICLE_SYNC);
  } catch {}
}

export function loadLocalVehicles(): Record<string, any> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_VEHICLES);
    if (raw) return JSON.parse(raw);
  } catch {}
  return {};
}

export function saveLocalVehicles(data: Record<string, any>) {
  try {
    localStorage.setItem(STORAGE_KEY_VEHICLES, JSON.stringify(data));
  } catch {}
}

export async function apiFetchVehicles(): Promise<Record<string, any>> {
  const base = getApiBaseUrl();
  const local = loadLocalVehicles();
  const pendingSet = new Set(getPendingVehicleSyncKeys());
  try {
    const res = await fetch(`${base}/api/vehicles`, {
      cache: 'no-store',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    if (res.status === 403) {
      return {};
    }
    if (res.ok) {
      const json = await res.json();
      if (json.success && json.data) {
        const merged = { ...json.data };
        pendingSet.forEach((key) => {
          if (local[key]) {
            merged[key] = local[key];
          }
        });
        saveLocalVehicles(merged);
        return merged;
      }
    }
  } catch (err) {
    console.warn('[API] Vehicles fetch failed, using local cache:', err);
  }
  return local;
}

export async function apiSaveVehicleRecord(
  branchId: string,
  date: string,
  record: Record<string, any>
): Promise<any> {
  const compositeKey = `${branchId}::${date}`;
  const local = loadLocalVehicles();
  const payload = {
    branchId,
    date,
    items: record,
    updatedAt: new Date().toISOString(),
  };

  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/vehicles`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify({ branchId, date, record }),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const {
      persistedToServer,
      persistedToRemote,
      isLocalMode,
      canClearPending,
      connectionState,
    } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer && json?.data) {
      if (canClearPending) {
        removePendingVehicleSyncKey(compositeKey);
      }
      if (persistedToRemote) {
        const refreshed = loadLocalVehicles();
        refreshed[json.data.key || compositeKey] = {
          branchId: json.data.branchId || branchId,
          date: json.data.date || date,
          items: json.data.record || record,
          updatedBy: json.data.updatedBy,
          transactions: json.data.transactions,
          updatedAt: json.data.updatedAt || new Date().toISOString(),
        };
        saveLocalVehicles(refreshed);
      }
      return {
        ...json.data,
        persistedToServer: true,
        persistedToRemote,
        isLocalMode,
        storage: json.storage,
        connectionState,
        error: json.remoteError,
      };
    }
    return {
      key: compositeKey,
      ...payload,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      storage: json?.storage,
      connectionState: 'disconnected',
      error: json?.error || json?.remoteError || `Database rejected save (HTTP ${res.status})`,
    };
  } catch (err: any) {
    console.warn('[API] Cloud vehicle save deferred:', err);
    return {
      key: compositeKey,
      ...payload,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      connectionState: 'disconnected',
      error: err?.message || 'Network unavailable',
    };
  }
}

export async function flushPendingVehiclesToServer(
  vehiclesSource?: Record<string, any>,
  extraKeysToPush?: string[]
): Promise<{ flushed: number; remaining: number }> {
  const local = vehiclesSource || loadLocalVehicles();
  const keysToPush = Array.from(
    new Set([...getPendingVehicleSyncKeys(), ...(extraKeysToPush || [])])
  );
  if (keysToPush.length === 0) {
    return { flushed: 0, remaining: 0 };
  }

  let flushed = 0;
  for (const key of keysToPush) {
    const entry = local[key];
    if (!entry || !entry.branchId || !entry.date || !entry.items) {
      removePendingVehicleSyncKey(key);
      continue;
    }
    const res = await apiSaveVehicleRecord(entry.branchId, entry.date, entry.items);
    if (res.persistedToRemote || !getPendingVehicleSyncKeys().includes(key)) {
      flushed++;
    }
  }

  return {
    flushed,
    remaining: getPendingVehicleSyncKeys().length,
  };
}

// Inter-Branch Transfers API & Local Fallback
const STORAGE_KEY_TRANSFERS = 'battery_branch_transfers_v1';

export function loadLocalTransfers(): BranchTransfer[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_TRANSFERS);
    if (raw) {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    }
  } catch {}
  return [];
}

export function saveLocalTransfers(transfers: BranchTransfer[]) {
  try {
    localStorage.setItem(STORAGE_KEY_TRANSFERS, JSON.stringify(transfers));
  } catch {}
}

export async function apiFetchTransfers(): Promise<BranchTransfer[]> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/transfers`, {
      cache: 'no-store',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    if (res.status === 403) {
      return [];
    }
    if (res.ok) {
      const json = await res.json();
      if (json.success && Array.isArray(json.data)) {
        saveLocalTransfers(json.data);
        return json.data;
      }
    }
  } catch (err) {
    console.warn('[API] Transfers fetch failed, using local cache:', err);
  }
  return loadLocalTransfers();
}

export async function apiCreateTransfer(payload: {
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
}): Promise<{
  created: BranchTransfer | null;
  transfers: BranchTransfer[];
  persistedToServer: boolean;
  persistedToRemote: boolean;
  isLocalMode?: boolean;
  storage?: string;
  connectionState?: 'supabase_connected' | 'disconnected' | 'local_mode';
  error?: string;
}> {
  const base = getApiBaseUrl();
  const clientTransferId =
    payload.clientTransferId ||
    `xfr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    const res = await fetch(`${base}/api/transfers`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify({ ...payload, clientTransferId }),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const {
      persistedToServer,
      persistedToRemote,
      isLocalMode,
      connectionState,
    } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer && Array.isArray(json?.transfers)) {
      saveLocalTransfers(json.transfers);
      return {
        created: json.data || null,
        transfers: json.transfers,
        persistedToServer: true,
        persistedToRemote,
        isLocalMode,
        storage: json.storage,
        connectionState,
        error: json.remoteError,
      };
    }
    return {
      created: null,
      transfers: loadLocalTransfers(),
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      storage: json?.storage,
      connectionState: 'disconnected',
      error: json?.error || json?.remoteError || `Database rejected transfer (HTTP ${res.status})`,
    };
  } catch (err: any) {
    console.warn('[API] Create branch transfer failed:', err);
    return {
      created: null,
      transfers: loadLocalTransfers(),
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      connectionState: 'disconnected',
      error: err?.message || 'Network unavailable',
    };
  }
}

export interface ReceiveTransfersResult {
  transfers: BranchTransfer[];
  newlyReceived?: Array<{ transfer: BranchTransfer; items: BranchTransferItem[] }>;
  alreadyReceived?: boolean;
  boxTransferHandledServerSide?: boolean;
  updatedChargerBoxes?: Record<string, ChargerBox>;
  updatedChargerLedgers?: Record<string, DayRecord>;
  updatedChargerSerials?: Record<string, BatterySerialItem>;
  atomicResult?: {
    record?: DayRecord;
    updatedRecords?: DayRecord[];
    savedSerials?: BatterySerialItem[];
  };
  persistedToServer: boolean;
  persistedToRemote: boolean;
  isLocalMode?: boolean;
  storage?: string;
  connectionState?: 'supabase_connected' | 'disconnected' | 'local_mode';
  error?: string;
}

export async function apiReceiveTransfersWithMeta(
  selections: Array<{ transferId: string; itemIds?: string[] }>,
  receivedBy?: string,
  receivedItemsMeta?: Array<{
    transferId: string;
    itemId: string;
    quantity?: number;
    serialNos?: string[];
    serialDetails?: BranchTransferSerialDetail[];
  }>,
  receivingDate?: string,
  atomicCommit?: {
    category: StockCategoryId;
    record: DayRecord;
    dispatchedSerials?: BatterySerialItem[];
    activeSerials?: BatterySerialItem[];
    expectedLastModified?: string;
    expectedCascadedLastModified?: Record<string, string>;
    clientRequestId?: string;
    requireSerialsForMovement?: boolean;
  }
): Promise<ReceiveTransfersResult> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/transfers/receive`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify({
        selections,
        receivedBy,
        receivedItemsMeta,
        receivingDate,
        ...(atomicCommit ? { atomicCommit } : {}),
      }),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const {
      persistedToServer,
      persistedToRemote,
      isLocalMode,
      connectionState,
    } = evaluateServerPersistence(res.ok, json);
    if (Array.isArray(json?.data)) {
      saveLocalTransfers(json.data);
    }
    if (persistedToServer && Array.isArray(json?.data)) {
      return {
        transfers: json.data,
        newlyReceived: Array.isArray(json.newlyReceived) ? json.newlyReceived : undefined,
        alreadyReceived: Boolean(json.alreadyReceived),
        boxTransferHandledServerSide: Boolean(json.boxTransferHandledServerSide),
        updatedChargerBoxes: json.updatedChargerBoxes,
        updatedChargerLedgers: json.updatedChargerLedgers,
        updatedChargerSerials: json.updatedChargerSerials,
        atomicResult: json.atomicResult && typeof json.atomicResult === 'object' ? json.atomicResult : undefined,
        persistedToServer: true,
        persistedToRemote,
        isLocalMode,
        storage: json.storage,
        connectionState,
        error: json.remoteError,
      };
    }
    return {
      transfers: Array.isArray(json?.data) ? json.data : loadLocalTransfers(),
      newlyReceived: Array.isArray(json?.newlyReceived) ? json.newlyReceived : [],
      alreadyReceived: Boolean(json?.alreadyReceived || res.status === 409),
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      storage: json?.storage,
      connectionState: 'disconnected',
      error: json?.error || json?.remoteError || `Database rejected transfer receipt (HTTP ${res.status})`,
    };
  } catch (err: any) {
    console.warn('[API] Receive transfers failed:', err);
    return {
      transfers: loadLocalTransfers(),
      newlyReceived: [],
      alreadyReceived: false,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      connectionState: 'disconnected',
      error: err?.message || 'Network unavailable',
    };
  }
}

export async function apiReceiveTransfers(
  selections: Array<{ transferId: string; itemIds?: string[] }>,
  receivedBy?: string,
  receivedItemsMeta?: Array<{
    transferId: string;
    itemId: string;
    quantity?: number;
    serialNos?: string[];
    serialDetails?: BranchTransferSerialDetail[];
  }>
): Promise<BranchTransfer[]> {
  const res = await apiReceiveTransfersWithMeta(selections, receivedBy, receivedItemsMeta);
  return res.transfers;
}

export interface DiscardTransfersResult extends ReceiveTransfersResult {
  createdReturns?: BranchTransfer[];
  boxTransferRejectedServerSide?: boolean;
}

export async function apiDiscardTransfersWithMeta(
  selections: Array<{ transferId: string; itemIds?: string[] }>,
  discardedBy?: string,
  reason?: string
): Promise<DiscardTransfersResult> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/transfers/discard`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify({ selections, discardedBy, reason }),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const {
      persistedToServer,
      persistedToRemote,
      isLocalMode,
      connectionState,
    } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer && Array.isArray(json?.data)) {
      saveLocalTransfers(json.data);
      return {
        transfers: json.data,
        createdReturns: Array.isArray(json.createdReturns) ? json.createdReturns : [],
        boxTransferRejectedServerSide: Boolean(json.boxTransferRejectedServerSide),
        updatedChargerBoxes: json.updatedChargerBoxes,
        updatedChargerLedgers: json.updatedChargerLedgers,
        updatedChargerSerials: json.updatedChargerSerials,
        persistedToServer: true,
        persistedToRemote,
        isLocalMode,
        storage: json.storage,
        connectionState,
        error: json.remoteError,
      };
    }
    return {
      transfers: loadLocalTransfers(),
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      storage: json?.storage,
      connectionState: 'disconnected',
      error: json?.error || json?.remoteError || `Database rejected discard return (HTTP ${res.status})`,
    };
  } catch (err: any) {
    console.warn('[API] Discard transfers failed:', err);
    return {
      transfers: loadLocalTransfers(),
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      connectionState: 'disconnected',
      error: err?.message || 'Network unavailable',
    };
  }
}

// =========================================================================
// Vehicle Manufacturing Factory APIs (Chassis, Motor, Controller & Assembly)
// =========================================================================

export type FactoryComponentCategory = 'chassis' | 'motor' | 'controller';

const COMPONENT_API_CFG: Record<
  FactoryComponentCategory,
  {
    pendingLedgerKey: string;
    serialsKey: string;
    pendingSerialKey: string;
    loadLedgers: () => Record<string, DayRecord>;
    saveLedgers: (r: Record<string, DayRecord>) => void;
    loadColumns: () => BatteryColumn[];
    saveColumns: (c: BatteryColumn[]) => void;
  }
> = {
  chassis: {
    pendingLedgerKey: 'chassis_pending_sync_keys_v1',
    serialsKey: 'chassis_serials_v1',
    pendingSerialKey: 'chassis_pending_serial_sync_keys_v1',
    loadLedgers: loadLocalChassisLedgers,
    saveLedgers: saveLocalChassisLedgers,
    loadColumns: loadLocalChassisColumns,
    saveColumns: saveLocalChassisColumns,
  },
  motor: {
    pendingLedgerKey: 'motor_pending_sync_keys_v1',
    serialsKey: 'motor_serials_v1',
    pendingSerialKey: 'motor_pending_serial_sync_keys_v1',
    loadLedgers: loadLocalMotorLedgers,
    saveLedgers: saveLocalMotorLedgers,
    loadColumns: loadLocalMotorColumns,
    saveColumns: saveLocalMotorColumns,
  },
  controller: {
    pendingLedgerKey: 'controller_pending_sync_keys_v1',
    serialsKey: 'controller_serials_v1',
    pendingSerialKey: 'controller_pending_serial_sync_keys_v1',
    loadLedgers: loadLocalControllerLedgers,
    saveLedgers: saveLocalControllerLedgers,
    loadColumns: loadLocalControllerColumns,
    saveColumns: saveLocalControllerColumns,
  },
};

export function getPendingComponentLedgerSyncKeys(category: FactoryComponentCategory): string[] {
  try {
    localStorage.removeItem(COMPONENT_API_CFG[category].pendingLedgerKey);
  } catch {}
  return [];
}

function setPendingComponentLedgerSyncKeys(category: FactoryComponentCategory, _keys: string[]) {
  try {
    localStorage.removeItem(COMPONENT_API_CFG[category].pendingLedgerKey);
  } catch {}
}

function addPendingComponentLedgerSyncKey(category: FactoryComponentCategory, _key: string) {
  try {
    localStorage.removeItem(COMPONENT_API_CFG[category].pendingLedgerKey);
  } catch {}
}

function removePendingComponentLedgerSyncKey(category: FactoryComponentCategory, _key: string) {
  try {
    localStorage.removeItem(COMPONENT_API_CFG[category].pendingLedgerKey);
  } catch {}
}

export async function apiFetchComponentLedgersWithMeta(
  category: FactoryComponentCategory,
  protectedKeys?: Set<string>,
  options?: { authoritativeServer?: boolean }
): Promise<FetchRecordsWithMetaResult> {
  const cfg = COMPONENT_API_CFG[category];
  const base = getApiBaseUrl();
  const localEpoch = getLocalResetEpoch();
  const localResetDate = getLocalResetDateIST();
  const local = prunePreResetRecords(cfg.loadLedgers(), localEpoch, localResetDate);

  try {
    const res = await fetch(`${base}/api/${category}-records`, {
      cache: 'no-store',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    if (res.status === 403) {
      return {
        records: {},
        resetEpoch: localEpoch || undefined,
        resetDateIST: localResetDate || undefined,
        epochResetTriggered: false,
        fromRemote: true,
      };
    }
    if (res.ok) {
      const json = await res.json();
      if (json.success && json.data) {
        const isRemoteStorage = Boolean(
          json.storage !== 'local_file' &&
            json.connectionState !== 'local_mode' &&
            (json.remoteConnected ?? true)
        );
        const remoteEpoch: string | undefined = json.resetEpoch;
        const remoteResetDate: string | undefined = json.resetDateIST;

        if (localEpoch && remoteEpoch && localEpoch !== remoteEpoch) {
          clearAllLocalStockStorage(remoteEpoch, remoteResetDate);
          cfg.saveLedgers(json.data);
          return {
            records: json.data,
            resetEpoch: remoteEpoch,
            resetDateIST: remoteResetDate,
            epochResetTriggered: true,
            fromRemote: isRemoteStorage,
            storage: json.storage,
            connectionState: json.connectionState,
          };
        }
        if (!localEpoch && remoteEpoch) {
          setLocalResetEpoch(remoteEpoch);
          if (remoteResetDate) setLocalResetDateIST(remoteResetDate);
        }

        const effectiveEpoch = remoteEpoch || localEpoch;
        const effectiveDateIST = remoteResetDate || localResetDate;
        const prunedLocal = prunePreResetRecords(local, effectiveEpoch, effectiveDateIST);
        const combinedProtected = new Set([
          ...getPendingComponentLedgerSyncKeys(category),
          ...(protectedKeys ? Array.from(protectedKeys) : []),
        ]);
        const { merged } = mergeRecordsByTimestamp(prunedLocal, json.data, combinedProtected, {
          authoritativeRemote: Boolean(options?.authoritativeServer || isRemoteStorage),
        });
        cfg.saveLedgers(merged);
        return {
          records: merged,
          resetEpoch: remoteEpoch,
          resetDateIST: remoteResetDate,
          epochResetTriggered: false,
          fromRemote: isRemoteStorage,
          storage: json.storage,
          connectionState: json.connectionState,
        };
      }
      return {
        records: local,
        resetEpoch: localEpoch || undefined,
        resetDateIST: localResetDate || undefined,
        epochResetTriggered: false,
        fromRemote: false,
        error: `Database unavailable (HTTP ${res.status})`,
      };
    }
  } catch (err: any) {
    console.warn(`[API] Could not fetch remote ${category} ledgers, using local cache:`, err);
    return {
      records: local,
      resetEpoch: localEpoch || undefined,
      resetDateIST: localResetDate || undefined,
      epochResetTriggered: false,
      fromRemote: false,
      error: err?.message || 'Network unavailable',
    };
  }
  return {
    records: local,
    resetEpoch: localEpoch || undefined,
    resetDateIST: localResetDate || undefined,
    epochResetTriggered: false,
    fromRemote: false,
    error: 'Database unavailable',
  };
}

export async function apiSaveComponentLedgerWithMeta(
  category: FactoryComponentCategory,
  record: DayRecord,
  writeOptions?: SaveRecordWriteOptions
): Promise<SaveRecordResponse> {
  const cfg = COMPONENT_API_CFG[category];
  const key = getBatteryRecordKey(FACTORY_BRANCH_ID, record.date);
  const rawRec = record as DayRecord & {
    clientRequestId?: string;
    expectedLastModified?: string;
  };
  const clientRequestId = (writeOptions?.clientRequestId || rawRec.clientRequestId || '').trim();
  const expectedLastModified = (
    writeOptions?.expectedLastModified ||
    rawRec.expectedLastModified ||
    ''
  ).trim();
  const { clientRequestId: _omitReqId, expectedLastModified: _omitExpLm, ...cleanInput } = rawRec;
  const recordWithBranch: DayRecord = {
    ...cleanInput,
    branchId: FACTORY_BRANCH_ID,
    lastModified: cleanInput.lastModified || new Date().toISOString(),
  };

  const local = cfg.loadLedgers();
  const prevEntry = local[key];

  const base = getApiBaseUrl();
  try {
    const headers = buildBranchHeaders(true);
    if (clientRequestId) headers['x-idempotency-key'] = clientRequestId;
    if (expectedLastModified) headers['x-expected-last-modified'] = expectedLastModified;

    const res = await fetch(`${base}/api/${category}-records`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        ...recordWithBranch,
        ...(clientRequestId ? { clientRequestId } : {}),
        ...(expectedLastModified ? { expectedLastModified } : {}),
      }),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const {
      persistedToServer,
      persistedToRemote,
      isLocalMode,
      canClearPending,
      connectionState,
    } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer && json?.data) {
      if (canClearPending) {
        removePendingComponentLedgerSyncKey(category, key);
      }
      const updatedRecords: DayRecord[] = Array.isArray(json.updatedRecords)
        ? json.updatedRecords
        : [];
      if (persistedToRemote) {
        const refreshedLocal = cfg.loadLedgers();
        updatedRecords.forEach((uRec) => {
          if (!uRec?.date) return;
          const uKey = getBatteryRecordKey(FACTORY_BRANCH_ID, uRec.date);
          refreshedLocal[uKey] = uRec;
        });
        refreshedLocal[key] = json.data;
        cfg.saveLedgers(refreshedLocal);
      }
      return {
        record: json.data,
        persistedToServer: true,
        persistedToRemote,
        isLocalMode,
        updatedRecords: updatedRecords.length > 0 ? updatedRecords : undefined,
        storage: json.storage,
        connectionState,
        reconciledDeletedSerials: Array.isArray(json.reconciledDeletedSerials)
          ? json.reconciledDeletedSerials
          : undefined,
        error: json.remoteError,
      };
    }
    const isRejected4xx = !res.ok && res.status >= 400 && res.status < 500;
    if (isRejected4xx) {
      const rolledBack = cfg.loadLedgers();
      if (prevEntry) {
        rolledBack[key] = prevEntry;
      } else {
        delete rolledBack[key];
      }
      cfg.saveLedgers(rolledBack);
      removePendingComponentLedgerSyncKey(category, key);
    }
    return {
      record: isRejected4xx && prevEntry ? prevEntry : json?.data || recordWithBranch,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      rejected4xx: isRejected4xx,
      statusCode: res.status,
      code: json?.code,
      details: json?.details,
      storage: json?.storage,
      connectionState: 'disconnected',
      error: json?.error || json?.remoteError || `Database rejected save (HTTP ${res.status})`,
    };
  } catch (err: any) {
    console.warn(`[API] Direct Supabase ${category} save failed (not queued):`, err);
    return {
      record: recordWithBranch,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      connectionState: 'disconnected',
      error: err?.message || 'Network unavailable',
    };
  }
}

export async function flushPendingComponentLedgersToServer(
  category: FactoryComponentCategory,
  recordsSource?: Record<string, DayRecord>,
  extraKeysToPush?: string[]
): Promise<{ flushed: number; remaining: number }> {
  const cfg = COMPONENT_API_CFG[category];
  const local = recordsSource || cfg.loadLedgers();
  const keysToPush = Array.from(
    new Set([...getPendingComponentLedgerSyncKeys(category), ...(extraKeysToPush || [])])
  );
  if (keysToPush.length === 0) {
    return { flushed: 0, remaining: 0 };
  }
  let flushed = 0;
  for (const key of keysToPush) {
    const rec = local[key];
    if (!rec) {
      removePendingComponentLedgerSyncKey(category, key);
      continue;
    }
    const res = await apiSaveComponentLedgerWithMeta(category, rec);
    if (res.persistedToRemote || !getPendingComponentLedgerSyncKeys(category).includes(key)) {
      flushed++;
    }
  }
  return {
    flushed,
    remaining: getPendingComponentLedgerSyncKeys(category).length,
  };
}

export async function apiFetchComponentColumns(
  category: FactoryComponentCategory
): Promise<BatteryColumn[]> {
  const cfg = COMPONENT_API_CFG[category];
  const base = getApiBaseUrl();
  const metaKey = `${category}_columns` as PendingMetadataKey;
  try {
    const res = await fetch(`${base}/api/${category}-columns`, {
      cache: 'no-store',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    if (res.ok) {
      const json = await res.json();
      if (json.success && json.data) {
        if (!getPendingMetadataSyncKeys().includes(metaKey)) {
          cfg.saveColumns(json.data);
          return json.data;
        }
      }
    }
  } catch (err) {
    console.warn(`[API] ${category} columns fetch failed, using local fallback:`, err);
  }
  return cfg.loadColumns();
}

export async function apiSaveComponentColumnsWithMeta(
  category: FactoryComponentCategory,
  columns: BatteryColumn[]
): Promise<SaveMetadataResult<BatteryColumn[]>> {
  const cfg = COMPONENT_API_CFG[category];
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/${category}-columns`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(columns),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const {
      persistedToServer,
      persistedToRemote,
      isLocalMode,
      canClearPending,
      connectionState,
    } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer) {
      const saved = json?.data || columns;
      if (persistedToRemote) {
        cfg.saveColumns(saved);
      }
      return {
        data: saved,
        persistedToServer: true,
        persistedToRemote,
        isLocalMode,
        storage: json?.storage,
        connectionState,
        error: json?.remoteError,
      };
    }
    return {
      data: columns,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      storage: json?.storage,
      connectionState: 'disconnected',
      error: json?.error || `Database rejected save (HTTP ${res.status})`,
    };
  } catch (err: any) {
    console.warn(`[API] Cloud ${category} columns save deferred:`, err);
    return {
      data: columns,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      connectionState: 'disconnected',
      error: err?.message || 'Network unavailable',
    };
  }
}

export async function apiSaveComponentColumns(
  category: FactoryComponentCategory,
  columns: BatteryColumn[]
): Promise<BatteryColumn[]> {
  const res = await apiSaveComponentColumnsWithMeta(category, columns);
  return res.data;
}

export function getPendingComponentSerialSyncKeys(category: FactoryComponentCategory): string[] {
  try {
    localStorage.removeItem(COMPONENT_API_CFG[category].pendingSerialKey);
  } catch {}
  return [];
}

function setPendingComponentSerialSyncKeys(category: FactoryComponentCategory, _keys: string[]) {
  try {
    localStorage.removeItem(COMPONENT_API_CFG[category].pendingSerialKey);
  } catch {}
}

function addPendingComponentSerialSyncKey(category: FactoryComponentCategory, _serialNo: string) {
  try {
    localStorage.removeItem(COMPONENT_API_CFG[category].pendingSerialKey);
  } catch {}
}

export function removePendingComponentSerialSyncKey(category: FactoryComponentCategory, _serialNo: string) {
  try {
    localStorage.removeItem(COMPONENT_API_CFG[category].pendingSerialKey);
  } catch {}
}

export function loadLocalComponentSerials(
  category: FactoryComponentCategory
): Record<string, BatterySerialItem> {
  try {
    const raw = localStorage.getItem(COMPONENT_API_CFG[category].serialsKey);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {}
  return {};
}

export function saveLocalComponentSerials(
  category: FactoryComponentCategory,
  serials: Record<string, BatterySerialItem>
) {
  try {
    localStorage.setItem(COMPONENT_API_CFG[category].serialsKey, JSON.stringify(serials));
  } catch {}
}

export async function apiFetchComponentSerials(
  category: FactoryComponentCategory,
  protectedKeys?: Set<string>,
  options?: { authoritativeServer?: boolean }
): Promise<Record<string, BatterySerialItem>> {
  const base = getApiBaseUrl();
  const localEpoch = getLocalResetEpoch();
  const localResetDate = getLocalResetDateIST();
  const local = prunePreResetSerials(
    loadLocalComponentSerials(category),
    localEpoch,
    localResetDate
  );

  try {
    const res = await fetch(`${base}/api/${category}-serials`, {
      cache: 'no-store',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    if (res.status === 403) {
      return {};
    }
    if (res.ok) {
      const json = await res.json();
      if (json.success && json.data) {
        const isRemoteStorage = Boolean(
          json.storage !== 'local_file' &&
            json.connectionState !== 'local_mode' &&
            (json.remoteConnected ?? true)
        );
        const remoteEpoch: string | undefined = json.resetEpoch;
        const remoteResetDate: string | undefined = json.resetDateIST;
        if (localEpoch && remoteEpoch && localEpoch !== remoteEpoch) {
          saveLocalComponentSerials(category, json.data);
          return json.data;
        }
        const prunedLocal = prunePreResetSerials(
          local,
          remoteEpoch || localEpoch,
          remoteResetDate || localResetDate
        );
        const combinedProtected = new Set([
          ...getPendingComponentSerialSyncKeys(category),
          ...(protectedKeys ? Array.from(protectedKeys) : []),
        ]);
        const { merged } = mergeSerialsByHistory(prunedLocal, json.data, combinedProtected, {
          authoritativeRemote: Boolean(options?.authoritativeServer || isRemoteStorage),
          deletedTombstones: getLocalSerialTombstones(category),
          preferServerOnConflict: Boolean(options?.authoritativeServer),
        });
        saveLocalComponentSerials(category, merged);
        return merged;
      }
    }
  } catch (err) {
    console.warn(`[API] ${category} serials fetch failed, using local cache:`, err);
  }
  return local;
}

export async function apiSaveComponentSerialWithMeta(
  category: FactoryComponentCategory,
  item: BatterySerialItem
): Promise<SaveSerialResult> {
  const normalized: BatterySerialItem = {
    ...item,
    branchId: FACTORY_BRANCH_ID,
    serialNo: item.serialNo.trim().toUpperCase(),
  };
  const local = loadLocalComponentSerials(category);
  const prevEntry = local[normalized.serialNo];

  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/${category}-serials`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(normalized),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const {
      persistedToServer,
      persistedToRemote,
      isLocalMode,
      canClearPending,
      connectionState,
    } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer && json?.data) {
      if (canClearPending) {
        removePendingComponentSerialSyncKey(category, normalized.serialNo);
      }
      clearLocalSerialTombstone(category, normalized.serialNo);
      if (persistedToRemote) {
        const refreshed = loadLocalComponentSerials(category);
        refreshed[normalized.serialNo] = json.data;
        saveLocalComponentSerials(category, refreshed);
      }
      return {
        item: json.data,
        persistedToServer: true,
        persistedToRemote,
        isLocalMode,
        storage: json.storage,
        connectionState,
        error: json.remoteError,
      };
    }
    const isRejected4xx = !res.ok && res.status >= 400 && res.status < 500;
    if (isRejected4xx) {
      const rolledBack = loadLocalComponentSerials(category);
      if (prevEntry) {
        rolledBack[normalized.serialNo] = prevEntry;
      } else {
        delete rolledBack[normalized.serialNo];
      }
      saveLocalComponentSerials(category, rolledBack);
      removePendingComponentSerialSyncKey(category, normalized.serialNo);
    }
    return {
      item: isRejected4xx && prevEntry ? prevEntry : normalized,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      rejected4xx: isRejected4xx,
      storage: json?.storage,
      connectionState: isRejected4xx ? json?.connectionState || 'disconnected' : 'disconnected',
      error: json?.error || json?.remoteError || `Database rejected save (HTTP ${res.status})`,
    };
  } catch (err: any) {
    console.warn(`[API] Cloud save ${category} serial deferred:`, err);
    return {
      item: normalized,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      connectionState: 'disconnected',
      error: err?.message || 'Network unavailable',
    };
  }
}

export async function apiSaveComponentSerial(
  category: FactoryComponentCategory,
  item: BatterySerialItem
): Promise<BatterySerialItem> {
  const res = await apiSaveComponentSerialWithMeta(category, item);
  return res.item;
}

export async function apiBulkSaveComponentSerialsWithMeta(
  category: FactoryComponentCategory,
  items: BatterySerialItem[]
): Promise<BulkSaveSerialsResult> {
  const normalizedItems = items.map((item) => ({
    ...item,
    branchId: FACTORY_BRANCH_ID,
    serialNo: item.serialNo.trim().toUpperCase(),
  }));
  const local = loadLocalComponentSerials(category);
  const prevSnapshot: Record<string, BatterySerialItem | undefined> = {};
  normalizedItems.forEach((item) => {
    prevSnapshot[item.serialNo] = local[item.serialNo];
  });

  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/${category}-serials/bulk`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(normalizedItems),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const {
      persistedToServer,
      persistedToRemote,
      isLocalMode,
      canClearPending,
      connectionState,
    } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer && json?.data) {
      if (canClearPending) {
        normalizedItems.forEach((it) => removePendingComponentSerialSyncKey(category, it.serialNo));
      }
      normalizedItems.forEach((it) => clearLocalSerialTombstone(category, it.serialNo));
      if (persistedToRemote && Array.isArray(json.data)) {
        const refreshed = loadLocalComponentSerials(category);
        json.data.forEach((savedItem: BatterySerialItem) => {
          if (savedItem?.serialNo) {
            refreshed[savedItem.serialNo.trim().toUpperCase()] = savedItem;
          }
        });
        saveLocalComponentSerials(category, refreshed);
      }
      return {
        items: json.data,
        persistedToServer: true,
        persistedToRemote,
        isLocalMode,
        storage: json.storage,
        connectionState,
        error: json.remoteError,
      };
    }
    const isRejected4xx = !res.ok && res.status >= 400 && res.status < 500;
    if (isRejected4xx) {
      const rolledBack = loadLocalComponentSerials(category);
      normalizedItems.forEach((it) => {
        const prev = prevSnapshot[it.serialNo];
        if (prev) {
          rolledBack[it.serialNo] = prev;
        } else {
          delete rolledBack[it.serialNo];
        }
        removePendingComponentSerialSyncKey(category, it.serialNo);
      });
      saveLocalComponentSerials(category, rolledBack);
    }
    return {
      items: normalizedItems,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      rejected4xx: isRejected4xx,
      storage: json?.storage,
      connectionState: isRejected4xx ? json?.connectionState || 'disconnected' : 'disconnected',
      error: json?.error || json?.remoteError || `Database rejected bulk save (HTTP ${res.status})`,
    };
  } catch (err: any) {
    console.warn(`[API] Cloud bulk save ${category} serials deferred:`, err);
    return {
      items: normalizedItems,
      persistedToServer: false,
      persistedToRemote: false,
      isLocalMode: false,
      connectionState: 'disconnected',
      error: err?.message || 'Network unavailable',
    };
  }
}

export async function apiBulkSaveComponentSerials(
  category: FactoryComponentCategory,
  items: BatterySerialItem[]
): Promise<BatterySerialItem[]> {
  const res = await apiBulkSaveComponentSerialsWithMeta(category, items);
  return res.items;
}

export async function flushPendingComponentSerialsToServer(
  category: FactoryComponentCategory,
  serialsMap: Record<string, BatterySerialItem>,
  explicitKeys?: string[]
): Promise<number> {
  const keysToFlush = Array.from(
    new Set([...(explicitKeys || []), ...getPendingComponentSerialSyncKeys(category)])
  );
  const items = keysToFlush
    .map((k) => serialsMap[k])
    .filter((item): item is BatterySerialItem => {
      if (!item || !item.serialNo) return false;
      if (isSerialSuppressedByTombstone(category, item)) {
        removePendingComponentSerialSyncKey(category, item.serialNo);
        return false;
      }
      return true;
    });
  if (items.length === 0) return 0;

  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/${category}-serials/bulk`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(items),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const { persistedToServer, canClearPending } = evaluateServerPersistence(res.ok, json);
    if (persistedToServer && canClearPending) {
      items.forEach((it) => removePendingComponentSerialSyncKey(category, it.serialNo));
      return items.length;
    }
    if (!res.ok && res.status >= 400 && res.status < 500) {
      let flushed = 0;
      for (const it of items) {
        const clean = it.serialNo.trim().toUpperCase();
        try {
          const singleRes = await fetch(`${base}/api/${category}-serials`, {
            method: 'POST',
            headers: buildBranchHeaders(true),
            body: JSON.stringify({ ...it, serialNo: clean }),
          });
          handleMaybeUnauthorized(singleRes);
          const singleJson = await safeParseJsonResponse(singleRes);
          const singleEval = evaluateServerPersistence(singleRes.ok, singleJson);
          if (singleEval.persistedToServer && singleEval.canClearPending) {
            removePendingComponentSerialSyncKey(category, clean);
            flushed += 1;
          } else if (!singleRes.ok && singleRes.status >= 400 && singleRes.status < 500) {
            removePendingComponentSerialSyncKey(category, clean);
            const cur = loadLocalComponentSerials(category);
            if (cur[clean] || cur[it.serialNo]) {
              delete cur[clean];
              delete cur[it.serialNo];
              saveLocalComponentSerials(category, cur);
            }
          }
        } catch {}
      }
      return flushed;
    }
  } catch (err) {
    console.warn(`[API] Pending ${category} serial flush deferred:`, err);
  }
  return 0;
}

export async function apiDeleteComponentSerial(
  category: FactoryComponentCategory,
  serialNo: string
): Promise<boolean> {
  const clean = serialNo.trim().toUpperCase();
  if (!clean) return false;

  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/${category}-serials/${encodeURIComponent(clean)}`, {
      method: 'DELETE',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    const deleteOk = Boolean(
      res.ok && json?.success && (!json?.remoteRequired || json?.persistedToRemote)
    );
    if (deleteOk) {
      recordLocalSerialTombstone(category, clean);
      const local = loadLocalComponentSerials(category);
      if (local[clean] || local[serialNo]) {
        delete local[clean];
        delete local[serialNo];
        saveLocalComponentSerials(category, local);
      }
      removePendingComponentSerialSyncKey(category, clean);
      broadcastLocalRealtimeEvent(`${category.toUpperCase()}_SERIAL_DELETED`, { serialNo: clean });
      return true;
    }
  } catch (err) {
    console.warn(`[API] Cloud delete ${category} serial failed:`, err);
  }
  return false;
}

export async function flushPendingMetadataToServer(sources?: {
  columns?: BatteryColumn[];
  chargerColumns?: BatteryColumn[];
  vehicleColumns?: BatteryColumn[];
  chassisColumns?: BatteryColumn[];
  motorColumns?: BatteryColumn[];
  controllerColumns?: BatteryColumn[];
  team?: TeamMember[];
}): Promise<{ flushed: number; remaining: number }> {
  const pending = getPendingMetadataSyncKeys();
  if (pending.length === 0) return { flushed: 0, remaining: 0 };

  let flushed = 0;
  for (const key of pending) {
    if (key === 'battery_columns') {
      const cols = sources?.columns || loadLocalColumns();
      const res = await apiSaveColumnsWithMeta(cols);
      if (res.persistedToRemote) flushed++;
    } else if (key === 'charger_columns') {
      const cols = sources?.chargerColumns || loadLocalChargerColumns();
      const res = await apiSaveChargerColumnsWithMeta(cols);
      if (res.persistedToRemote) flushed++;
    } else if (key === 'vehicle_columns') {
      const cols = sources?.vehicleColumns || loadLocalVehicleColumns();
      const res = await apiSaveVehicleColumnsWithMeta(cols);
      if (res.persistedToRemote) flushed++;
    } else if (key === 'chassis_columns') {
      const cols = sources?.chassisColumns || loadLocalChassisColumns();
      const res = await apiSaveComponentColumnsWithMeta('chassis', cols);
      if (res.persistedToRemote) flushed++;
    } else if (key === 'motor_columns') {
      const cols = sources?.motorColumns || loadLocalMotorColumns();
      const res = await apiSaveComponentColumnsWithMeta('motor', cols);
      if (res.persistedToRemote) flushed++;
    } else if (key === 'controller_columns') {
      const cols = sources?.controllerColumns || loadLocalControllerColumns();
      const res = await apiSaveComponentColumnsWithMeta('controller', cols);
      if (res.persistedToRemote) flushed++;
    } else if (key === 'team') {
      const team = sources?.team || loadLocalTeamMembers();
      const res = await apiSaveTeamWithMeta(team);
      if (res.persistedToRemote) flushed++;
    }
  }

  return {
    flushed,
    remaining: getPendingMetadataSyncKeys().length,
  };
}

const STORAGE_KEY_MANUFACTURING_LOGS = 'factory_manufacturing_logs_v1';

export function loadLocalManufacturingLogs(): Record<string, ManufacturingRecord> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_MANUFACTURING_LOGS);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {}
  return {};
}

export function saveLocalManufacturingLogs(logs: Record<string, ManufacturingRecord>) {
  try {
    localStorage.setItem(STORAGE_KEY_MANUFACTURING_LOGS, JSON.stringify(logs));
  } catch {}
}

export async function apiFetchManufacturingLogs(): Promise<Record<string, ManufacturingRecord>> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/factory/manufacturing`, {
      cache: 'no-store',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    if (res.status === 403) return {};
    if (res.ok) {
      const json = await res.json();
      if (json.success && json.data) {
        saveLocalManufacturingLogs(json.data);
        return json.data;
      }
    }
  } catch (err) {
    console.warn('[API] Manufacturing logs fetch failed, using local cache:', err);
  }
  return loadLocalManufacturingLogs();
}

export interface ManufacturingUnitPayload {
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

export interface ExecuteManufacturingPayload {
  date?: string;
  modelId?: string;
  modelName?: string;
  colour?: string;
  chassisNo?: string;
  motorNo?: string;
  controllerNo?: string;
  notes?: string;
  items?: ManufacturingUnitPayload[];
}

export interface ExecuteManufacturingResult {
  manufacturingRecord: ManufacturingRecord;
  manufacturingRecords?: ManufacturingRecord[];
  vehicleRecord: DayRecord;
  vehicleCascadedRecords: DayRecord[];
  vehicleSerial: BatterySerialItem;
  vehicleSerials?: BatterySerialItem[];
  chassisRecord: DayRecord;
  chassisCascadedRecords: DayRecord[];
  chassisSerial: BatterySerialItem;
  chassisSerials?: BatterySerialItem[];
  motorRecord: DayRecord;
  motorCascadedRecords: DayRecord[];
  motorSerial: BatterySerialItem;
  motorSerials?: BatterySerialItem[];
  controllerRecord: DayRecord;
  controllerCascadedRecords: DayRecord[];
  controllerSerial: BatterySerialItem;
  controllerSerials?: BatterySerialItem[];
  reconciledDeletedSerialsByCategory?: Partial<Record<StockCategoryId, string[]>>;
  persistedToRemote: boolean;
  remoteError?: string;
}

export async function apiExecuteVehicleManufacturing(
  payload: ExecuteManufacturingPayload
): Promise<{
  success: boolean;
  data?: ExecuteManufacturingResult;
  isLocalMode?: boolean;
  storage?: string;
  connectionState?: 'supabase_connected' | 'disconnected' | 'local_mode';
  error?: string;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/factory/manufacture`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(payload),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    if (!res.ok || !json?.success || !json?.data) {
      return {
        success: false,
        storage: json?.storage,
        connectionState: 'disconnected',
        error: json?.error || `Manufacturing failed (HTTP ${res.status})`,
      };
    }

    const result = json.data as ExecuteManufacturingResult;
    const isLocalMode = Boolean(
      (json?.storage === 'local_file' || json?.connectionState === 'local_mode') &&
        json?.remoteRequired !== true
    );

    // Mirror updated ledgers, serials & logs locally immediately
    const localVehLedgers = loadLocalVehicleLedgers();
    localVehLedgers[getBatteryRecordKey(FACTORY_BRANCH_ID, result.vehicleRecord.date)] = result.vehicleRecord;
    result.vehicleCascadedRecords.forEach((r) => {
      localVehLedgers[getBatteryRecordKey(FACTORY_BRANCH_ID, r.date)] = r;
    });
    saveLocalVehicleLedgers(localVehLedgers);

    const localVehSerials = loadLocalVehicleSerials();
    (result.vehicleSerials && result.vehicleSerials.length > 0
      ? result.vehicleSerials
      : [result.vehicleSerial]
    ).forEach((vs) => {
      localVehSerials[vs.serialNo] = vs;
    });
    saveLocalVehicleSerials(localVehSerials);

    const mirrorComp = (
      cat: FactoryComponentCategory,
      rec: DayRecord,
      cascaded: DayRecord[],
      serList: BatterySerialItem[]
    ) => {
      const cfg = COMPONENT_API_CFG[cat];
      const map = cfg.loadLedgers();
      map[getBatteryRecordKey(FACTORY_BRANCH_ID, rec.date)] = rec;
      cascaded.forEach((r) => {
        map[getBatteryRecordKey(FACTORY_BRANCH_ID, r.date)] = r;
      });
      cfg.saveLedgers(map);
      const serMap = loadLocalComponentSerials(cat);
      serList.forEach((ser) => {
        serMap[ser.serialNo] = ser;
      });
      saveLocalComponentSerials(cat, serMap);
    };

    mirrorComp(
      'chassis',
      result.chassisRecord,
      result.chassisCascadedRecords,
      result.chassisSerials && result.chassisSerials.length > 0
        ? result.chassisSerials
        : [result.chassisSerial]
    );
    mirrorComp(
      'motor',
      result.motorRecord,
      result.motorCascadedRecords,
      result.motorSerials && result.motorSerials.length > 0
        ? result.motorSerials
        : [result.motorSerial]
    );
    mirrorComp(
      'controller',
      result.controllerRecord,
      result.controllerCascadedRecords,
      result.controllerSerials && result.controllerSerials.length > 0
        ? result.controllerSerials
        : [result.controllerSerial]
    );

    const logs = loadLocalManufacturingLogs();
    (result.manufacturingRecords && result.manufacturingRecords.length > 0
      ? result.manufacturingRecords
      : [result.manufacturingRecord]
    ).forEach((mfg) => {
      logs[mfg.id] = mfg;
    });
    saveLocalManufacturingLogs(logs);

    if (result.reconciledDeletedSerialsByCategory) {
      const delVeh = result.reconciledDeletedSerialsByCategory.vehicle;
      if (Array.isArray(delVeh) && delVeh.length > 0) {
        const curVeh = loadLocalVehicleSerials();
        delVeh.forEach((sn) => {
          delete curVeh[sn];
          delete curVeh[sn.trim().toUpperCase()];
        });
        saveLocalVehicleSerials(curVeh);
      }
      (['chassis', 'motor', 'controller'] as FactoryComponentCategory[]).forEach((compCat) => {
        const delComp = result.reconciledDeletedSerialsByCategory?.[compCat];
        if (Array.isArray(delComp) && delComp.length > 0) {
          const curComp = loadLocalComponentSerials(compCat);
          delComp.forEach((sn) => {
            delete curComp[sn];
            delete curComp[sn.trim().toUpperCase()];
          });
          saveLocalComponentSerials(compCat, curComp);
        }
      });
    }

    return {
      success: true,
      data: result,
      isLocalMode,
      storage: json.storage,
      connectionState: json.connectionState,
    };
  } catch (err: any) {
    return {
      success: false,
      connectionState: 'disconnected',
      error: err?.message || 'Network error while recording manufactured vehicle',
    };
  }
}

export interface SyncManufacturedFactoryStockResult {
  transferredCount: number;
  totalManufacturedUnique: number;
  inFactoryCountAfter: number;
  factoryClosingTotal: number;
  transferredSerials: string[];
  updatedVehicleRecords: DayRecord[];
  updatedVehicleSerials: BatterySerialItem[];
  persistedToRemote: boolean;
  remoteError?: string;
}

export async function apiSyncManufacturedVehiclesToFactoryStock(payload?: {
  includeDispatched?: boolean;
  date?: string;
}): Promise<{
  success: boolean;
  data?: SyncManufacturedFactoryStockResult;
  isLocalMode?: boolean;
  storage?: string;
  connectionState?: 'supabase_connected' | 'disconnected' | 'local_mode';
  error?: string;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/factory/manufacture/sync-stock`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(payload || { includeDispatched: true }),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    if (!res.ok || !json?.success || !json?.data) {
      return {
        success: false,
        storage: json?.storage,
        connectionState: 'disconnected',
        error: json?.error || `Factory stock sync failed (HTTP ${res.status})`,
      };
    }

    const result = json.data as SyncManufacturedFactoryStockResult;
    const isLocalMode = Boolean(
      (json?.storage === 'local_file' || json?.connectionState === 'local_mode') &&
        json?.remoteRequired !== true
    );

    if (result.updatedVehicleRecords.length > 0) {
      const localVehLedgers = loadLocalVehicleLedgers();
      result.updatedVehicleRecords.forEach((r) => {
        localVehLedgers[getBatteryRecordKey(r.branchId || FACTORY_BRANCH_ID, r.date)] = r;
      });
      saveLocalVehicleLedgers(localVehLedgers);
    }

    if (result.updatedVehicleSerials.length > 0) {
      const localVehSerials = loadLocalVehicleSerials();
      result.updatedVehicleSerials.forEach((vs) => {
        localVehSerials[vs.serialNo] = vs;
      });
      saveLocalVehicleSerials(localVehSerials);
    }

    return {
      success: true,
      data: result,
      isLocalMode,
      storage: json.storage,
      connectionState: json.connectionState,
    };
  } catch (err: any) {
    return {
      success: false,
      connectionState: 'disconnected',
      error: err?.message || 'Network error while syncing manufactured vehicles into factory stock',
    };
  }
}

// Real-Time Cloud Synchronization Callback Interface
export interface RealtimeSyncCallbacks {
  branchToken?: string | null;
  onRecordUpdated?: (record: DayRecord) => void;
  onRecordDeleted?: (date: string) => void;
  onSerialUpdated?: (serial: BatterySerialItem) => void;
  onSerialsBulkUpdated?: (serials: BatterySerialItem[]) => void;
  onSerialDeleted?: (serialNo: string) => void;
  onColumnsUpdated?: (columns: BatteryColumn[]) => void;
  onChargerLedgerUpdated?: (record: DayRecord) => void;
  onChargerLedgerDeleted?: (key: string) => void;
  onChargerColumnsUpdated?: (columns: BatteryColumn[]) => void;
  onChargerSerialUpdated?: (serial: BatterySerialItem) => void;
  onChargerSerialsBulkUpdated?: (serials: BatterySerialItem[]) => void;
  onChargerSerialDeleted?: (serialNo: string) => void;
  onChargerBoxesUpdated?: (payload: any) => void;
  onVehicleLedgerUpdated?: (record: DayRecord) => void;
  onVehicleLedgerDeleted?: (key: string) => void;
  onVehicleColumnsUpdated?: (columns: BatteryColumn[]) => void;
  onVehicleSerialUpdated?: (serial: BatterySerialItem) => void;
  onVehicleSerialsBulkUpdated?: (serials: BatterySerialItem[]) => void;
  onVehicleSerialDeleted?: (serialNo: string) => void;
  onComponentLedgerUpdated?: (category: FactoryComponentCategory, record: DayRecord) => void;
  onComponentLedgerDeleted?: (category: FactoryComponentCategory, key: string) => void;
  onComponentColumnsUpdated?: (category: FactoryComponentCategory, columns: BatteryColumn[]) => void;
  onComponentSerialUpdated?: (category: FactoryComponentCategory, serial: BatterySerialItem) => void;
  onComponentSerialsBulkUpdated?: (category: FactoryComponentCategory, serials: BatterySerialItem[]) => void;
  onComponentSerialDeleted?: (category: FactoryComponentCategory, serialNo: string) => void;
  onVehicleManufactured?: (record: ManufacturingRecord) => void;
  onTeamUpdated?: (team: TeamMember[]) => void;
  onChargerUpdated?: (payload: { key: string; branchId: string; date: string; record: Record<string, any>; updatedBy?: string; transactions?: any[]; updatedAt: string }) => void;
  onVehicleUpdated?: (payload: { key: string; branchId: string; date: string; record: Record<string, any>; updatedBy?: string; transactions?: any[]; updatedAt: string }) => void;
  onTransfersUpdated?: (transfers: BranchTransfer[]) => void;
  onBranchCredentialsUpdated?: (payload: { loginId: string; version: number }) => void;
  onFactoryReset?: (payload: {
    resetEpoch?: string;
    todayIST?: string;
    scope?: 'branch' | 'category';
    branchId?: string;
    category?: StockCategoryId;
    summary?: string;
  }) => void;
  onConnectionChange?: (connected: boolean) => void;
  onReconnected?: () => void;
  onPermanentSyncComplete?: () => void;
  onSiblingTabSynced?: (serverTime: string) => void;
}

// Notify sibling browser tabs that a fresh sync completed so they skip redundant fallback polls
export function broadcastSyncCompleted(serverTime: string) {
  if (typeof window === 'undefined' || !('BroadcastChannel' in window)) return;
  try {
    const ch = new BroadcastChannel('stock_realtime_hub');
    ch.postMessage({ event: 'SYNC_COMPLETED', payload: { serverTime }, timestamp: serverTime });
    ch.close();
  } catch {
    // ignore if BroadcastChannel unavailable
  }
}

// Broadcast an authoritative mutation event immediately to sibling browser tabs
export function broadcastLocalRealtimeEvent(event: string, payload: any, timestamp?: string) {
  if (typeof window === 'undefined' || !('BroadcastChannel' in window)) return;
  try {
    const ch = new BroadcastChannel('stock_realtime_hub');
    ch.postMessage({
      event,
      payload,
      timestamp: timestamp || new Date().toISOString(),
    });
    ch.close();
  } catch {
    // ignore if BroadcastChannel unavailable
  }
}

export function buildEventDedupSignature(
  event: string,
  timestamp?: string,
  payload?: any
): string | null {
  if (!timestamp) return null;
  let identity = '';
  if (payload && typeof payload === 'object') {
    if (Array.isArray(payload)) {
      const first = payload[0];
      const last = payload[payload.length - 1];
      const fId = first?.serialNo || first?.id || first?.date || '';
      const lId = last?.serialNo || last?.id || last?.date || '';
      identity = `arr:${payload.length}:${fId}:${lId}`;
    } else {
      const sn = payload.serialNo ? String(payload.serialNo).trim().toUpperCase() : '';
      const date = payload.date ? String(payload.date) : '';
      const branchId = payload.branchId ? String(payload.branchId) : '';
      const id = payload.id ? String(payload.id) : '';
      const key = payload.key ? String(payload.key) : '';
      const status = payload.status ? String(payload.status) : '';
      const lastMod = payload.lastModified || payload.updatedAt || '';
      identity = [sn, branchId, date, id, key, status, lastMod].filter(Boolean).join('#');
    }
  }
  return `${event}|${timestamp}|${identity}`;
}

export function createRealtimeEventDeduplicator(maxSize = 240) {
  const seen = new Set<string>();
  return function shouldProcess(event: string, timestamp?: string, payload?: any): boolean {
    const sig = buildEventDedupSignature(event, timestamp, payload);
    if (!sig) return true;
    if (seen.has(sig)) return false;
    seen.add(sig);
    if (seen.size > maxSize) {
      const oldest = seen.values().next().value;
      if (oldest) seen.delete(oldest);
    }
    return true;
  };
}

// Subscribe to Real-Time Cloud Synchronization (SSE + BroadcastChannel with exponential backoff & payload-aware dedup)
export function subscribeRealtimeSync(callbacks: RealtimeSyncCallbacks): () => void {
  const base = getApiBaseUrl();
  let eventSource: EventSource | null = null;
  let isClosed = false;
  let reconnectTimeout: any = null;
  let reconnectAttempt = 0;
  let hasOpenedOnce = false;
  const shouldProcessEvent = createRealtimeEventDeduplicator(240);

  // 1. Instant local cross-tab BroadcastChannel
  let channel: BroadcastChannel | null = null;
  if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
    try {
      channel = new BroadcastChannel('stock_realtime_hub');
      channel.onmessage = (evt) => {
        const { event, payload, timestamp } = evt.data || {};
        if (event === 'SYNC_COMPLETED' && payload?.serverTime) {
          callbacks.onSiblingTabSynced?.(String(payload.serverTime));
          return;
        }
        if (shouldProcessEvent(event, timestamp, payload)) {
          handleIncomingEvent(event, payload, timestamp);
        }
      };
    } catch {
      // BroadcastChannel not available
    }
  }

  function handleIncomingEvent(event: string, payload: any, eventTimestamp?: string) {
    switch (event) {
      case 'RECORD_UPDATED':
        if (payload?.date) {
          const key = getBatteryRecordKey(payload.branchId, payload.date);
          if (getPendingSyncKeys().includes(key)) {
            break;
          }
          const local = loadLocalRecords();
          local[key] = payload;
          saveLocalRecords(local);
          callbacks.onRecordUpdated?.(payload);
        }
        break;
      case 'RECORD_DELETED':
        if (payload?.date) {
          const local = loadLocalRecords();
          delete local[payload.date];
          saveLocalRecords(local);
          callbacks.onRecordDeleted?.(payload.date);
        }
        break;
      case 'SERIAL_UPDATED':
        if (payload?.serialNo) {
          const clean = String(payload.serialNo).trim().toUpperCase();
          clearLocalSerialTombstone('battery', clean);
          removePendingSerialSyncKey(clean);
          const local = loadLocalSerials();
          local[clean] = { ...payload, serialNo: clean };
          saveLocalSerials(local);
          callbacks.onSerialUpdated?.({ ...payload, serialNo: clean });
        }
        break;
      case 'SERIALS_BULK_UPDATED':
        if (Array.isArray(payload)) {
          const local = loadLocalSerials();
          const accepted: BatterySerialItem[] = [];
          payload.forEach((s: BatterySerialItem) => {
            if (!s?.serialNo) return;
            const clean = String(s.serialNo).trim().toUpperCase();
            clearLocalSerialTombstone('battery', clean);
            removePendingSerialSyncKey(clean);
            const normalized = { ...s, serialNo: clean };
            local[clean] = normalized;
            accepted.push(normalized);
          });
          saveLocalSerials(local);
          if (accepted.length > 0) {
            callbacks.onSerialsBulkUpdated?.(accepted);
          }
        }
        break;
      case 'SERIAL_DELETED':
        if (payload?.serialNo) {
          const clean = String(payload.serialNo).trim().toUpperCase();
          // Authoritative server deletion ALWAYS clears stale pending keys & local cache
          removePendingSerialSyncKey(clean);
          recordLocalSerialTombstone('battery', clean, eventTimestamp);
          const local = loadLocalSerials();
          delete local[payload.serialNo];
          delete local[clean];
          saveLocalSerials(local);
          callbacks.onSerialDeleted?.(clean);
        }
        break;
      case 'COLUMNS_UPDATED':
        if (Array.isArray(payload)) {
          saveLocalColumns(payload);
          callbacks.onColumnsUpdated?.(payload);
        }
        break;
      case 'CHARGER_RECORD_UPDATED':
        if (payload?.date) {
          const key = getBatteryRecordKey(payload.branchId, payload.date);
          if (getPendingChargerSyncKeys().includes(key)) {
            break;
          }
          const local = loadLocalChargerLedgers();
          local[key] = payload;
          saveLocalChargerLedgers(local);
          callbacks.onChargerLedgerUpdated?.(payload);
        }
        break;
      case 'CHARGER_RECORD_DELETED':
        if (payload?.date) {
          const local = loadLocalChargerLedgers();
          delete local[payload.date];
          saveLocalChargerLedgers(local);
          callbacks.onChargerLedgerDeleted?.(payload.date);
        }
        break;
      case 'CHARGER_COLUMNS_UPDATED':
        if (Array.isArray(payload)) {
          saveLocalChargerColumns(payload);
          callbacks.onChargerColumnsUpdated?.(payload);
        }
        break;
      case 'CHARGER_SERIAL_UPDATED':
        if (payload?.serialNo) {
          const clean = String(payload.serialNo).trim().toUpperCase();
          clearLocalSerialTombstone('charger', clean);
          removePendingChargerSerialSyncKey(clean);
          const local = loadLocalChargerSerials();
          local[clean] = { ...payload, serialNo: clean };
          saveLocalChargerSerials(local);
          callbacks.onChargerSerialUpdated?.({ ...payload, serialNo: clean });
        }
        break;
      case 'CHARGER_SERIALS_BULK_UPDATED':
        if (Array.isArray(payload)) {
          const local = loadLocalChargerSerials();
          const accepted: BatterySerialItem[] = [];
          payload.forEach((s: BatterySerialItem) => {
            if (!s?.serialNo) return;
            const clean = String(s.serialNo).trim().toUpperCase();
            clearLocalSerialTombstone('charger', clean);
            removePendingChargerSerialSyncKey(clean);
            const normalized = { ...s, serialNo: clean };
            local[clean] = normalized;
            accepted.push(normalized);
          });
          saveLocalChargerSerials(local);
          if (accepted.length > 0) {
            callbacks.onChargerSerialsBulkUpdated?.(accepted);
          }
        }
        break;
      case 'CHARGER_SERIAL_DELETED':
        if (payload?.serialNo) {
          const clean = String(payload.serialNo).trim().toUpperCase();
          removePendingChargerSerialSyncKey(clean);
          recordLocalSerialTombstone('charger', clean, eventTimestamp);
          const local = loadLocalChargerSerials();
          delete local[payload.serialNo];
          delete local[clean];
          saveLocalChargerSerials(local);
          callbacks.onChargerSerialDeleted?.(clean);
        }
        break;
      case 'CHARGER_BOXES_UPDATED':
        callbacks.onChargerBoxesUpdated?.(payload);
        break;
      case 'VEHICLE_RECORD_UPDATED':
        if (payload?.date) {
          const key = getBatteryRecordKey(payload.branchId, payload.date);
          if (getPendingVehicleLedgerSyncKeys().includes(key)) {
            break;
          }
          const local = loadLocalVehicleLedgers();
          local[key] = payload;
          saveLocalVehicleLedgers(local);
          callbacks.onVehicleLedgerUpdated?.(payload);
        }
        break;
      case 'VEHICLE_RECORD_DELETED':
        if (payload?.date) {
          const local = loadLocalVehicleLedgers();
          delete local[payload.date];
          saveLocalVehicleLedgers(local);
          callbacks.onVehicleLedgerDeleted?.(payload.date);
        }
        break;
      case 'VEHICLE_COLUMNS_UPDATED':
        if (Array.isArray(payload)) {
          saveLocalVehicleColumns(payload);
          callbacks.onVehicleColumnsUpdated?.(payload);
        }
        break;
      case 'VEHICLE_SERIAL_UPDATED':
        if (payload?.serialNo) {
          const clean = String(payload.serialNo).trim().toUpperCase();
          clearLocalSerialTombstone('vehicle', clean);
          removePendingVehicleSerialSyncKey(clean);
          const local = loadLocalVehicleSerials();
          local[clean] = { ...payload, serialNo: clean };
          saveLocalVehicleSerials(local);
          callbacks.onVehicleSerialUpdated?.({ ...payload, serialNo: clean });
        }
        break;
      case 'VEHICLE_SERIALS_BULK_UPDATED':
        if (Array.isArray(payload)) {
          const local = loadLocalVehicleSerials();
          const accepted: BatterySerialItem[] = [];
          payload.forEach((s: BatterySerialItem) => {
            if (!s?.serialNo) return;
            const clean = String(s.serialNo).trim().toUpperCase();
            clearLocalSerialTombstone('vehicle', clean);
            removePendingVehicleSerialSyncKey(clean);
            const normalized = { ...s, serialNo: clean };
            local[clean] = normalized;
            accepted.push(normalized);
          });
          saveLocalVehicleSerials(local);
          if (accepted.length > 0) {
            callbacks.onVehicleSerialsBulkUpdated?.(accepted);
          }
        }
        break;
      case 'VEHICLE_SERIAL_DELETED':
        if (payload?.serialNo) {
          const clean = String(payload.serialNo).trim().toUpperCase();
          removePendingVehicleSerialSyncKey(clean);
          recordLocalSerialTombstone('vehicle', clean, eventTimestamp);
          const local = loadLocalVehicleSerials();
          delete local[payload.serialNo];
          delete local[clean];
          saveLocalVehicleSerials(local);
          callbacks.onVehicleSerialDeleted?.(clean);
        }
        break;
      case 'TEAM_UPDATED':
        if (Array.isArray(payload)) {
          saveLocalTeamMembers(payload);
          callbacks.onTeamUpdated?.(payload);
        }
        break;
      case 'CHARGER_UPDATED':
        if (payload?.key && payload?.record) {
          const local = loadLocalChargers();
          local[payload.key] = {
            branchId: payload.branchId,
            date: payload.date,
            items: payload.record,
            updatedBy: payload.updatedBy,
            transactions: payload.transactions,
            updatedAt: payload.updatedAt,
          };
          saveLocalChargers(local);
          callbacks.onChargerUpdated?.(payload);
        }
        break;
      case 'VEHICLE_UPDATED':
        if (payload?.key && payload?.record) {
          const local = loadLocalVehicles();
          local[payload.key] = {
            branchId: payload.branchId,
            date: payload.date,
            items: payload.record,
            updatedBy: payload.updatedBy,
            transactions: payload.transactions,
            updatedAt: payload.updatedAt,
          };
          saveLocalVehicles(local);
          callbacks.onVehicleUpdated?.(payload);
        }
        break;
      case 'TRANSFERS_UPDATED':
        if (Array.isArray(payload)) {
          saveLocalTransfers(payload);
          callbacks.onTransfersUpdated?.(payload);
        }
        break;
      case 'BRANCH_CREDENTIALS_UPDATED':
        if (payload?.loginId) {
          callbacks.onBranchCredentialsUpdated?.(payload);
        }
        break;
      case 'PERMANENT_SYNC_COMPLETE':
        if (callbacks.onPermanentSyncComplete) {
          callbacks.onPermanentSyncComplete();
        } else {
          callbacks.onReconnected?.();
        }
        break;
      case 'FACTORY_RESET':
        clearAllLocalStockStorage(payload?.resetEpoch, payload?.todayIST);
        callbacks.onFactoryReset?.(payload || {});
        break;
      case 'VEHICLE_MANUFACTURED':
        if (payload?.id) {
          const logs = loadLocalManufacturingLogs();
          logs[payload.id] = payload;
          saveLocalManufacturingLogs(logs);
          callbacks.onVehicleManufactured?.(payload);
        }
        break;
      default: {
        const compMatch = event.match(/^(CHASSIS|MOTOR|CONTROLLER)_(RECORD_UPDATED|RECORD_DELETED|COLUMNS_UPDATED|SERIAL_UPDATED|SERIALS_BULK_UPDATED|SERIAL_DELETED)$/);
        if (compMatch) {
          const cat = compMatch[1].toLowerCase() as FactoryComponentCategory;
          const action = compMatch[2];
          const cfg = COMPONENT_API_CFG[cat];
          if (action === 'RECORD_UPDATED' && payload?.date) {
            const key = getBatteryRecordKey(FACTORY_BRANCH_ID, payload.date);
            if (!getPendingComponentLedgerSyncKeys(cat).includes(key)) {
              const local = cfg.loadLedgers();
              local[key] = payload;
              cfg.saveLedgers(local);
              callbacks.onComponentLedgerUpdated?.(cat, payload);
            }
          } else if (action === 'RECORD_DELETED' && payload?.date) {
            const local = cfg.loadLedgers();
            delete local[payload.date];
            cfg.saveLedgers(local);
            callbacks.onComponentLedgerDeleted?.(cat, payload.date);
          } else if (action === 'COLUMNS_UPDATED' && Array.isArray(payload)) {
            cfg.saveColumns(payload);
            callbacks.onComponentColumnsUpdated?.(cat, payload);
          } else if (action === 'SERIAL_UPDATED' && payload?.serialNo) {
            const clean = String(payload.serialNo).trim().toUpperCase();
            clearLocalSerialTombstone(cat, clean);
            removePendingComponentSerialSyncKey(cat, clean);
            const local = loadLocalComponentSerials(cat);
            local[clean] = { ...payload, serialNo: clean };
            saveLocalComponentSerials(cat, local);
            callbacks.onComponentSerialUpdated?.(cat, { ...payload, serialNo: clean });
          } else if (action === 'SERIALS_BULK_UPDATED' && Array.isArray(payload)) {
            const local = loadLocalComponentSerials(cat);
            const accepted: BatterySerialItem[] = [];
            payload.forEach((s: BatterySerialItem) => {
              if (!s?.serialNo) return;
              const clean = String(s.serialNo).trim().toUpperCase();
              clearLocalSerialTombstone(cat, clean);
              removePendingComponentSerialSyncKey(cat, clean);
              const normalized = { ...s, serialNo: clean };
              local[clean] = normalized;
              accepted.push(normalized);
            });
            saveLocalComponentSerials(cat, local);
            if (accepted.length > 0) {
              callbacks.onComponentSerialsBulkUpdated?.(cat, accepted);
            }
          } else if (action === 'SERIAL_DELETED' && payload?.serialNo) {
            const clean = String(payload.serialNo).trim().toUpperCase();
            removePendingComponentSerialSyncKey(cat, clean);
            recordLocalSerialTombstone(cat, clean, eventTimestamp);
            const local = loadLocalComponentSerials(cat);
            delete local[payload.serialNo];
            delete local[clean];
            saveLocalComponentSerials(cat, local);
            callbacks.onComponentSerialDeleted?.(cat, clean);
          }
        }
        break;
      }
    }
  }

  // 2. Connect to Server-Sent Events stream using a short-lived single-use ticket
  async function connectSSE() {
    if (isClosed) return;
    const token = callbacks.branchToken ?? activeBranchToken;
    if (!token) return;
    try {
      const ticketRes = await fetch(`${base}/api/realtime/ticket`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!ticketRes.ok) {
        if (ticketRes.status === 401) {
          handleMaybeUnauthorized(ticketRes);
          return;
        }
        throw new Error(`SSE ticket HTTP ${ticketRes.status}`);
      }
      const ticketData = await safeParseJsonResponse(ticketRes);
      if (isClosed || !ticketData?.ticket) return;
      const url = `${base}/api/realtime?ticket=${encodeURIComponent(ticketData.ticket)}`;
      eventSource = new EventSource(url);

      eventSource.onopen = () => {
        reconnectAttempt = 0;
        callbacks.onConnectionChange?.(true);
        if (hasOpenedOnce) {
          callbacks.onReconnected?.();
        }
        hasOpenedOnce = true;
      };

      eventSource.onmessage = (msg) => {
        try {
          const parsed = JSON.parse(msg.data);
          if (parsed && parsed.event) {
            if (shouldProcessEvent(parsed.event, parsed.timestamp, parsed.payload)) {
              handleIncomingEvent(parsed.event, parsed.payload, parsed.timestamp);
              // Also mirror to other local tabs (deduplicated via payload-aware signature)
              try {
                channel?.postMessage(parsed);
              } catch {}
            }
          }
        } catch {
          // ignore heartbeats
        }
      };

      const scheduleReconnect = () => {
        if (isClosed) return;
        const delayMs = Math.min(30000, 2000 * Math.pow(2, reconnectAttempt));
        reconnectAttempt += 1;
        clearTimeout(reconnectTimeout);
        reconnectTimeout = setTimeout(connectSSE, delayMs);
      };

      eventSource.onerror = () => {
        callbacks.onConnectionChange?.(false);
        eventSource?.close();
        eventSource = null;
        scheduleReconnect();
      };
    } catch {
      callbacks.onConnectionChange?.(false);
      if (!isClosed) {
        const delayMs = Math.min(30000, 2000 * Math.pow(2, reconnectAttempt));
        reconnectAttempt += 1;
        clearTimeout(reconnectTimeout);
        reconnectTimeout = setTimeout(connectSSE, delayMs);
      }
    }
  }

  connectSSE();

  return () => {
    isClosed = true;
    clearTimeout(reconnectTimeout);
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    if (channel) {
      channel.close();
      channel = null;
    }
  };
}

export interface AiSerialScanResult {
  serialNo: string;
  serialNos: string[];
  model?: string;
  batchNo?: string;
  confidence?: 'high' | 'medium' | 'low';
  rawText?: string;
  engine?: string;
}

export async function apiScanSerialFromPhoto(params: {
  imageBase64: string;
  mimeType?: string;
  category?: StockCategoryId;
  modelHint?: string;
}): Promise<AiSerialScanResult> {
  const baseUrl = getApiBaseUrl();
  const res = await fetch(`${baseUrl}/api/scan-barcode-ocr`, {
    method: 'POST',
    headers: buildBranchHeaders(true),
    body: JSON.stringify({
      imageBase64: params.imageBase64,
      mimeType: params.mimeType || 'image/jpeg',
      category: params.category || 'battery',
      modelHint: params.modelHint || '',
    }),
  });
  handleMaybeUnauthorized(res);

  let data: any = null;
  try {
    data = await res.json();
  } catch {
    throw new Error(`AI OCR server returned invalid response (HTTP ${res.status}).`);
  }

  if (!res.ok || !data?.success) {
    throw new Error(data?.error || `AI OCR request failed (HTTP ${res.status}).`);
  }

  const payload = data.data || {};
  const serialNos: string[] = Array.isArray(payload.serialNos)
    ? payload.serialNos.map((s: any) => String(s || '').trim()).filter(Boolean)
    : [];

  if (serialNos.length === 0 && typeof payload.serialNo === 'string' && payload.serialNo.trim()) {
    payload.serialNo
      .split(/[\n,;]+/)
      .map((s: string) => s.trim())
      .filter(Boolean)
      .forEach((s: string) => {
        if (!serialNos.includes(s)) serialNos.push(s);
      });
  }

  return {
    serialNo: serialNos.join(', '),
    serialNos,
    model: typeof payload.model === 'string' ? payload.model : '',
    batchNo: typeof payload.batchNo === 'string' ? payload.batchNo : '',
    confidence: payload.confidence,
    rawText: typeof payload.rawText === 'string' ? payload.rawText : '',
    engine: typeof data.engine === 'string' ? data.engine : undefined,
  };
}

export interface PendingTransferLocationInfo {
  id: string;
  fromBranchId: string;
  fromBranchName: string;
  toBranchId: string;
  toBranchName: string;
  date: string;
}

export async function apiTraceSerialsAcrossBranches(
  category: StockCategoryId,
  query: string,
  signal?: AbortSignal
): Promise<{
  items: BatterySerialItem[];
  pendingTransfersBySerial: Record<string, PendingTransferLocationInfo>;
}> {
  const cleanQ = query.trim();
  if (!cleanQ || !activeBranchToken) {
    return { items: [], pendingTransfersBySerial: {} };
  }
  try {
    const baseUrl = getApiBaseUrl();
    const res = await fetch(
      `${baseUrl}/api/serials/trace?category=${encodeURIComponent(category)}&q=${encodeURIComponent(cleanQ)}`,
      {
        method: 'GET',
        cache: 'no-store',
        headers: buildBranchHeaders(),
        signal,
      }
    );
    handleMaybeUnauthorized(res);
    if (!res.ok) {
      return { items: [], pendingTransfersBySerial: {} };
    }
    const data = await safeParseJsonResponse(res);
    if (!data?.success || !Array.isArray(data.data)) {
      return { items: [], pendingTransfersBySerial: {} };
    }
    return {
      items: data.data as BatterySerialItem[],
      pendingTransfersBySerial:
        data.pendingTransfersBySerial && typeof data.pendingTransfersBySerial === 'object'
          ? (data.pendingTransfersBySerial as Record<string, PendingTransferLocationInfo>)
          : {},
    };
  } catch {
    return { items: [], pendingTransfersBySerial: {} };
  }
}

export async function apiCheckActiveSerialsAcrossBranches(
  category: StockCategoryId,
  tokens: string[],
  signal?: AbortSignal
): Promise<Record<string, BatterySerialItem>> {
  const cleanTokens = Array.from(
    new Set(tokens.map((t) => String(t || '').trim().toUpperCase()).filter(Boolean))
  );
  if (cleanTokens.length === 0 || !activeBranchToken) {
    return {};
  }
  try {
    const baseUrl = getApiBaseUrl();
    const res = await fetch(`${baseUrl}/api/serials/check-active`, {
      method: 'POST',
      cache: 'no-store',
      headers: buildBranchHeaders(true),
      body: JSON.stringify({ category, tokens: cleanTokens }),
      signal,
    });
    handleMaybeUnauthorized(res);
    if (!res.ok) {
      return {};
    }
    const data = await safeParseJsonResponse(res);
    if (!data?.success || !data?.activeByToken || typeof data.activeByToken !== 'object') {
      return {};
    }
    return data.activeByToken as Record<string, BatterySerialItem>;
  } catch {
    return {};
  }
}

// =========================================================================
// Unified Incremental Delta Sync & Admin Bandwidth Diagnostics APIs
// =========================================================================

export interface SyncTombstoneEntry {
  entityType: string;
  entityKey: string;
  branchId?: string;
  category?: StockCategoryId;
  deletedAt: string;
}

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

export interface IncrementalDeltaResponse {
  success: boolean;
  hasChanges: boolean;
  hasMore?: boolean;
  nextCursor?: IncrementalSyncCursor | null;
  checkpointAt?: string;
  serverTime: string;
  resetEpoch?: string;
  resetDateIST?: string;
  storage?: string;
  connectionState?: 'supabase_connected' | 'disconnected' | 'local_mode';
  changedMetaKeys?: string[];
  records?: Record<string, DayRecord>;
  serials?: Record<string, BatterySerialItem>;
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
  tombstones?: SyncTombstoneEntry[];
  error?: string;
}

let inFlightDeltaPromise: Promise<IncrementalDeltaResponse | null> | null = null;

export async function apiFetchIncrementalDelta(
  since: string,
  cursor?: IncrementalSyncCursor | null
): Promise<IncrementalDeltaResponse | null> {
  if (!activeBranchToken || !since) return null;
  // Only deduplicate initial batch (cursorless); continuation cursor batches must run sequentially
  if (!cursor && inFlightDeltaPromise) return inFlightDeltaPromise;

  const base = getApiBaseUrl();
  const qs = new URLSearchParams({ since });
  if (cursor) {
    qs.set('cursor', JSON.stringify(cursor));
  }
  const run = (async () => {
    try {
      const res = await fetch(`${base}/api/sync/delta?${qs.toString()}`, {
        method: 'GET',
        cache: 'no-store',
        headers: buildBranchHeaders(),
      });
      handleMaybeUnauthorized(res);
      if (!res.ok) return null;
      const data = await safeParseJsonResponse(res);
      if (!data?.success) return null;
      return data as IncrementalDeltaResponse;
    } catch {
      return null;
    }
  })();

  if (!cursor) {
    inFlightDeltaPromise = run.finally(() => {
      inFlightDeltaPromise = null;
    });
    return inFlightDeltaPromise;
  }
  return run;
}

export async function apiFetchAdminDiagnostics(adminToken: string): Promise<{
  success: boolean;
  diagnostics?: any;
  backupSchedule?: any;
  unauthorized?: boolean;
  error?: string;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/diagnostics`, {
      method: 'GET',
      cache: 'no-store',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    if (res.status === 401) return { success: false, unauthorized: true };
    const data = await safeParseJsonResponse(res);
    if (!res.ok || !data?.success) {
      return { success: false, error: data?.error || `HTTP ${res.status}` };
    }
    return {
      success: true,
      diagnostics: data.diagnostics,
      backupSchedule: data.backupSchedule,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error' };
  }
}

export async function apiResetAdminDiagnostics(adminToken: string): Promise<boolean> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/diagnostics/reset`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function apiFetchNegativeStockDiagnostics(adminToken: string): Promise<{
  success: boolean;
  report?: any;
  unauthorized?: boolean;
  error?: string;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/diagnostics/negative-stock`, {
      method: 'GET',
      cache: 'no-store',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    if (res.status === 401) return { success: false, unauthorized: true };
    const data = await safeParseJsonResponse(res);
    if (!res.ok || !data?.success) {
      return { success: false, error: data?.error || `HTTP ${res.status}` };
    }
    return { success: true, report: data };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error' };
  }
}

export async function apiCorrectNegativeStock(
  adminToken: string,
  payload: {
    mode: 'reverse_transaction' | 'recalculate_cascade' | 'adjust_historical_baseline';
    category: StockCategoryId;
    branchId: string;
    date: string;
    columnId?: string;
    txId?: string;
    newOpening?: number;
    clearManualOpeningOverrides?: boolean;
    reason: string;
    dryRun?: boolean;
    confirmedByAdmin?: boolean;
    clientRequestId?: string;
  }
): Promise<{
  success: boolean;
  result?: any;
  unauthorized?: boolean;
  error?: string;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/diagnostics/negative-stock/correct`, {
      method: 'POST',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
        ...(payload.clientRequestId ? { 'x-idempotency-key': payload.clientRequestId } : {}),
      },
      body: JSON.stringify(payload),
    });
    if (res.status === 401) return { success: false, unauthorized: true };
    const data = await safeParseJsonResponse(res);
    if (!res.ok || !data?.success) {
      return { success: false, error: data?.error || `HTTP ${res.status}` };
    }
    return { success: true, result: data };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error' };
  }
}

// =========================================================================
// Charger Box-Wise Inventory Management APIs
// =========================================================================

export interface ChargerBoxesResponse {
  success: boolean;
  data: ChargerBoxSummary[];
  transactions: ChargerBoxTransaction[];
  looseChargerSerials: BatterySerialItem[];
  nextBoxCode: string;
  storage?: string;
  connectionState?: 'supabase_connected' | 'disconnected' | 'local_mode';
  error?: string;
}

export async function apiFetchChargerBoxes(filters?: {
  branchId?: string;
  status?: string;
  search?: string;
  inwardDate?: string;
  transferDate?: string;
}): Promise<ChargerBoxesResponse> {
  const base = getApiBaseUrl();
  const qs = new URLSearchParams();
  if (filters?.branchId) qs.set('branchId', filters.branchId);
  if (filters?.status) qs.set('status', filters.status);
  if (filters?.search) qs.set('search', filters.search);
  if (filters?.inwardDate) qs.set('inwardDate', filters.inwardDate);
  if (filters?.transferDate) qs.set('transferDate', filters.transferDate);
  const query = qs.toString() ? `?${qs.toString()}` : '';
  try {
    const res = await fetch(`${base}/api/charger-boxes${query}`, {
      method: 'GET',
      cache: 'no-store',
      headers: buildBranchHeaders(),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    if (!res.ok || !json?.success) {
      return {
        success: false,
        data: [],
        transactions: [],
        looseChargerSerials: [],
        nextBoxCode: '',
        error: json?.error || `HTTP ${res.status}`,
      };
    }
    return {
      success: true,
      data: Array.isArray(json.data) ? json.data : [],
      transactions: Array.isArray(json.transactions) ? json.transactions : [],
      looseChargerSerials: Array.isArray(json.looseChargerSerials) ? json.looseChargerSerials : [],
      nextBoxCode: '',
      storage: json.storage,
      connectionState: json.connectionState,
    };
  } catch (err: any) {
    return {
      success: false,
      data: [],
      transactions: [],
      looseChargerSerials: [],
      nextBoxCode: '',
      error: err?.message || 'Network error',
    };
  }
}

export async function apiGetNextChargerBoxCode(): Promise<string> {
  // Automatic box number generation is permanently disabled.
  return '';
}

export async function apiValidateChargerBoxSerials(payload: {
  serials: string[];
  branchId: string;
  autoCreateBoxes?: boolean;
}): Promise<{ success: boolean; data?: any; error?: string }> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/charger-boxes/validate-serials`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(payload),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    if (!res.ok || !json?.success) {
      return { success: false, error: json?.error || `HTTP ${res.status}` };
    }
    return { success: true, data: json.data };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error' };
  }
}

export async function apiCreateChargerBox(payload: {
  boxCode: string;
  boxName?: string;
  modelId: string;
  modelName: string;
  branchId: string;
  serialNos: string[];
  supplier?: string;
  referenceNo?: string;
  inwardDate: string;
  remarks?: string;
}): Promise<{
  success: boolean;
  statusCode?: number;
  data?: ChargerBoxSummary;
  box?: ChargerBox;
  transaction?: ChargerBoxTransaction;
  updatedLedger?: DayRecord;
  serials?: BatterySerialItem[];
  issues?: any[];
  error?: string;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/charger-boxes`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(payload),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    if (!res.ok || !json?.success) {
      return {
        success: false,
        statusCode: res.status,
        issues: json?.issues,
        error: json?.error || `HTTP ${res.status}`,
      };
    }
    return {
      success: true,
      statusCode: res.status,
      data: json.data,
      box: json.box,
      transaction: json.transaction,
      updatedLedger: json.updatedLedger,
      serials: Array.isArray(json.serials) ? json.serials : undefined,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error' };
  }
}

export async function apiExcelInwardChargerBoxes(payload: {
  serialNos: string[];
  boxCodes?: string[];
  boxGroups?: Array<{ boxCode?: string; boxCodes?: string[]; boxName?: string; serialNos: string[] }>;
  modelId: string;
  modelName: string;
  branchId: string;
  supplier?: string;
  referenceNo?: string;
  inwardDate: string;
  remarks?: string;
  autoCreateBoxes: boolean;
}): Promise<{
  success: boolean;
  statusCode?: number;
  createdBoxes?: ChargerBox[];
  looseSerials?: string[];
  totalInwarded?: number;
  updatedLedger?: DayRecord;
  serials?: BatterySerialItem[];
  issues?: any[];
  boxCodeErrors?: Array<{ index: number; boxCode: string; reason: string; message: string }>;
  error?: string;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/charger-boxes/excel-inward`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(payload),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    if (!res.ok || !json?.success) {
      return {
        success: false,
        statusCode: res.status,
        issues: json?.issues,
        boxCodeErrors: json?.boxCodeErrors,
        error: json?.error || `HTTP ${res.status}`,
      };
    }
    return {
      success: true,
      statusCode: res.status,
      createdBoxes: Array.isArray(json.createdBoxes) ? json.createdBoxes : [],
      looseSerials: Array.isArray(json.looseSerials) ? json.looseSerials : [],
      totalInwarded: Number(json.totalInwarded || 0),
      updatedLedger: json.updatedLedger,
      serials: Array.isArray(json.serials) ? json.serials : undefined,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error' };
  }
}

export async function apiOutwardChargerBox(
  boxId: string,
  payload: {
    sourceBranchId: string;
    mode: 'transfer' | 'dispatch';
    destinationBranchId?: string;
    purpose?: string;
    partner?: string;
    referenceNo?: string;
    date: string;
    remarks?: string;
  }
): Promise<{
  success: boolean;
  statusCode?: number;
  data?: ChargerBoxSummary;
  box?: ChargerBox;
  transaction?: ChargerBoxTransaction;
  createdTransfer?: BranchTransfer;
  transfers?: BranchTransfer[];
  updatedLedger?: DayRecord;
  serials?: BatterySerialItem[];
  error?: string;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/charger-boxes/${encodeURIComponent(boxId)}/outward`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(payload),
    });
    handleMaybeUnauthorized(res);
    const json = await safeParseJsonResponse(res);
    if (!res.ok || !json?.success) {
      return {
        success: false,
        statusCode: res.status,
        error: json?.error || `HTTP ${res.status}`,
      };
    }
    if (Array.isArray(json.transfers)) {
      saveLocalTransfers(json.transfers);
    }
    return {
      success: true,
      statusCode: res.status,
      data: json.data,
      box: json.box,
      transaction: json.transaction,
      createdTransfer: json.createdTransfer,
      transfers: Array.isArray(json.transfers) ? json.transfers : undefined,
      updatedLedger: json.updatedLedger,
      serials: Array.isArray(json.serials) ? json.serials : undefined,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error' };
  }
}

export async function apiFetchReconciliationReport(
  adminToken: string,
  filters?: ReconciliationReportFilter
): Promise<{
  success: boolean;
  status?: 'complete' | 'failed';
  failedSources?: ReconciliationSourceError[];
  httpStatus?: number;
  report?: ReconciliationReport;
  error?: string;
  unauthorized?: boolean;
}> {
  const base = getApiBaseUrl();
  const params = new URLSearchParams();
  if (filters?.categories && filters.categories.length === 1) {
    params.set('category', filters.categories[0]);
  }
  if (filters?.branchId) params.set('branchId', filters.branchId);
  if (filters?.modelId) params.set('modelId', filters.modelId);
  if (filters?.discrepancyType && filters.discrepancyType !== 'all') {
    params.set('discrepancyType', filters.discrepancyType);
  }
  if (filters?.status) params.set('status', filters.status);
  if (filters?.dateFrom) params.set('dateFrom', filters.dateFrom);
  if (filters?.dateTo) params.set('dateTo', filters.dateTo);
  const qs = params.toString();
  try {
    const res = await fetch(`${base}/api/admin/reconciliation/report${qs ? `?${qs}` : ''}`, {
      cache: 'no-store',
      headers: buildAdminHeaders(adminToken),
    });
    const json = await safeParseJsonResponse(res);
    if (res.status === 401) {
      return { success: false, httpStatus: 401, unauthorized: true, error: json?.error || 'Session expired' };
    }
    if (!res.ok || !json?.success) {
      return {
        success: false,
        status: 'failed',
        httpStatus: res.status,
        failedSources: Array.isArray(json?.failedSources) ? json.failedSources : undefined,
        error: json?.error || `HTTP ${res.status}`,
      };
    }
    return {
      success: true,
      status: json.report?.status || 'complete',
      httpStatus: res.status,
      report: json.report,
    };
  } catch (err: any) {
    return {
      success: false,
      status: 'failed',
      error: err?.message || 'Failed to load reconciliation report',
    };
  }
}

export async function apiApplyReconciliation(
  adminToken: string,
  payload: {
    confirmedByAdmin: boolean;
    categories?: StockCategoryId[];
    branchId?: string;
    purgeSerialLess?: boolean;
    allowDestructivePurge?: boolean;
    confirmationText?: string;
    reportId?: string;
    expectedSnapshotVersion?: string;
    reason?: string;
  }
): Promise<{
  success: boolean;
  requiresAdminConfirmation?: boolean;
  correctionAuditId?: string;
  stale?: boolean;
  httpStatus?: number;
  reconciled?: {
    removedCount: number;
    removed: Array<{ category: StockCategoryId; branchId: string; serialNo: string; modelId: string }>;
    healedCount?: number;
    flaggedCount?: number;
    flaggedDiscrepancies?: Array<{
      category: StockCategoryId;
      branchId: string;
      modelId: string;
      reason: string;
      closingQty: number;
      activeSerialCount: number;
      missingLedger?: boolean;
      affectedSerialNos: string[];
    }>;
    skippedReason?: string;
  };
  purged?: {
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
  };
  report?: ReconciliationReport;
  error?: string;
  unauthorized?: boolean;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/reconciliation/apply`, {
      method: 'POST',
      headers: buildAdminHeaders(adminToken, true),
      body: JSON.stringify(payload),
    });
    const json = await safeParseJsonResponse(res);
    if (res.status === 401) {
      return { success: false, httpStatus: 401, unauthorized: true, error: json?.error || 'Session expired' };
    }
    if (!res.ok || !json?.success) {
      return {
        success: false,
        httpStatus: res.status,
        stale: Boolean(json?.stale) || res.status === 409,
        error: json?.error || `HTTP ${res.status}`,
      };
    }
    return {
      success: true,
      httpStatus: res.status,
      requiresAdminConfirmation: Boolean(json.requiresAdminConfirmation),
      correctionAuditId: typeof json.correctionAuditId === 'string' ? json.correctionAuditId : undefined,
      reconciled: json.reconciled,
      purged: json.purged,
      report: json.report,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to apply reconciliation' };
  }
}

export async function apiApproveReconciliationCorrection(
  adminToken: string,
  payload: {
    reportId: string;
    discrepancyId: string;
    action: ReconciliationCorrectionAction;
    expectedRecordVersion: string;
    expectedSnapshotVersion?: string;
    confirmedByAdmin: boolean;
    individualDeleteAuthorized?: boolean;
    reason?: string;
  }
): Promise<{
  success: boolean;
  correctionAudit?: ReconciliationCorrectionAuditRecord;
  removedSerialNo?: string | null;
  httpStatus?: number;
  stale?: boolean;
  duplicate?: boolean;
  notCorrectable?: boolean;
  unauthorized?: boolean;
  error?: string;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/reconciliation/correct`, {
      method: 'POST',
      headers: buildAdminHeaders(adminToken, true),
      body: JSON.stringify(payload),
    });
    const json = await safeParseJsonResponse(res);
    if (res.status === 401) {
      return { success: false, httpStatus: 401, unauthorized: true, error: json?.error || 'Session expired' };
    }
    if (!res.ok || !json?.success) {
      return {
        success: false,
        httpStatus: res.status,
        stale: Boolean(json?.stale),
        duplicate: Boolean(json?.duplicate),
        notCorrectable: Boolean(json?.notCorrectable) || res.status === 422,
        error: json?.error || `HTTP ${res.status}`,
      };
    }
    return {
      success: true,
      httpStatus: res.status,
      correctionAudit: json.correctionAudit,
      removedSerialNo: json.removedSerialNo ?? null,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to apply reconciliation correction' };
  }
}

export async function apiResolveDuplicateMovement(
  adminToken: string,
  payload: {
    reportId: string;
    discrepancyId: string;
    expectedSnapshotVersion?: string;
    removeTarget: {
      ledgerKey: string;
      txId: string;
      occurrenceIndex: number;
      serialNo?: string | null;
      isSerialHistory?: boolean;
      serialTargetKey?: string;
    };
    confirmedByAdmin: boolean;
    reason?: string;
  }
): Promise<{
  success: boolean;
  correctionAudit?: ReconciliationCorrectionAuditRecord;
  removedTxId?: string;
  mode?: 'removed_transaction' | 'removed_serial_from_transaction' | 'removed_serial_history_event';
  httpStatus?: number;
  stale?: boolean;
  duplicate?: boolean;
  unauthorized?: boolean;
  error?: string;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/reconciliation/resolve-duplicate-movement`, {
      method: 'POST',
      headers: buildAdminHeaders(adminToken, true),
      body: JSON.stringify(payload),
    });
    const json = await safeParseJsonResponse(res);
    if (res.status === 401) {
      return {
        success: false,
        httpStatus: 401,
        unauthorized: true,
        error: json?.error || 'Session expired',
      };
    }
    if (!res.ok || !json?.success) {
      return {
        success: false,
        httpStatus: res.status,
        stale: Boolean(json?.stale),
        duplicate: Boolean(json?.duplicate),
        error: json?.error || `HTTP ${res.status}`,
      };
    }
    return {
      success: true,
      httpStatus: res.status,
      correctionAudit: json.correctionAudit,
      removedTxId: json.removedTxId,
      mode: json.mode,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to remove duplicate movement entry' };
  }
}

export async function apiResolveMissingSerial(
  adminToken: string,
  payload: {
    reportId: string;
    discrepancyId: string;
    expectedSnapshotVersion?: string;
    resolutionMode: 'remove_reference' | 'register_serial';
    manualSerialNo?: string;
    confirmedByAdmin: boolean;
    reason?: string;
  }
): Promise<{
  success: boolean;
  correctionAudit?: ReconciliationCorrectionAuditRecord;
  resolutionMode?: 'remove_reference' | 'register_serial';
  serialNo?: string;
  httpStatus?: number;
  stale?: boolean;
  duplicate?: boolean;
  unauthorized?: boolean;
  error?: string;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/reconciliation/resolve-missing-serial`, {
      method: 'POST',
      headers: buildAdminHeaders(adminToken, true),
      body: JSON.stringify(payload),
    });
    const json = await safeParseJsonResponse(res);
    if (res.status === 401) {
      return {
        success: false,
        httpStatus: 401,
        unauthorized: true,
        error: json?.error || 'Session expired',
      };
    }
    if (!res.ok || !json?.success) {
      return {
        success: false,
        httpStatus: res.status,
        stale: Boolean(json?.stale),
        duplicate: Boolean(json?.duplicate),
        error: json?.error || `HTTP ${res.status}`,
      };
    }
    return {
      success: true,
      httpStatus: res.status,
      correctionAudit: json.correctionAudit,
      resolutionMode: json.resolutionMode,
      serialNo: json.serialNo,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to resolve missing serial discrepancy' };
  }
}

export async function apiResolveLocationMismatch(
  adminToken: string,
  payload: {
    reportId: string;
    discrepancyId: string;
    expectedSnapshotVersion?: string;
    resolutionMode: 'move_serial_to_expected' | 'remove_transfer_reference';
    confirmedByAdmin: boolean;
    reason?: string;
  }
): Promise<{
  success: boolean;
  correctionAudit?: ReconciliationCorrectionAuditRecord;
  resolutionMode?: 'move_serial_to_expected' | 'remove_transfer_reference';
  serialNo?: string;
  httpStatus?: number;
  stale?: boolean;
  duplicate?: boolean;
  unauthorized?: boolean;
  error?: string;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/reconciliation/resolve-location-mismatch`, {
      method: 'POST',
      headers: buildAdminHeaders(adminToken, true),
      body: JSON.stringify(payload),
    });
    const json = await safeParseJsonResponse(res);
    if (res.status === 401) {
      return {
        success: false,
        httpStatus: 401,
        unauthorized: true,
        error: json?.error || 'Session expired',
      };
    }
    if (!res.ok || !json?.success) {
      return {
        success: false,
        httpStatus: res.status,
        stale: Boolean(json?.stale),
        duplicate: Boolean(json?.duplicate),
        error: json?.error || `HTTP ${res.status}`,
      };
    }
    return {
      success: true,
      httpStatus: res.status,
      correctionAudit: json.correctionAudit,
      resolutionMode: json.resolutionMode,
      serialNo: json.serialNo,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to resolve location mismatch discrepancy' };
  }
}

export async function apiResolveAllDiscrepancies(
  adminToken: string,
  payload: {
    confirmedByAdmin: boolean;
    categories?: StockCategoryId[];
    branchId?: string;
    reportId?: string;
    expectedSnapshotVersion?: string;
    reason?: string;
  }
): Promise<{
  success: boolean;
  dryRun?: boolean;
  requiresAdminConfirmation?: boolean;
  correctionAuditId?: string;
  summary?: ResolveAllDiscrepanciesSummary;
  previewDetails?: Array<{ category: StockCategoryId; type: string; ref: string; detail: string }>;
  report?: ReconciliationReport;
  persistedToRemote?: boolean;
  httpStatus?: number;
  stale?: boolean;
  duplicate?: boolean;
  unauthorized?: boolean;
  error?: string;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/reconciliation/resolve-all`, {
      method: 'POST',
      headers: buildAdminHeaders(adminToken, true),
      body: JSON.stringify(payload),
    });
    const json = await safeParseJsonResponse(res);
    if (res.status === 401) {
      return {
        success: false,
        httpStatus: 401,
        unauthorized: true,
        error: json?.error || 'Session expired',
      };
    }
    if (!res.ok || !json?.success) {
      return {
        success: false,
        httpStatus: res.status,
        stale: Boolean(json?.stale) || res.status === 409,
        duplicate: Boolean(json?.duplicate),
        error: json?.error || `HTTP ${res.status}`,
      };
    }
    return {
      success: true,
      httpStatus: res.status,
      dryRun: Boolean(json.dryRun),
      requiresAdminConfirmation: Boolean(json.requiresAdminConfirmation),
      correctionAuditId: typeof json.correctionAuditId === 'string' ? json.correctionAuditId : undefined,
      summary: json.summary,
      previewDetails: Array.isArray(json.previewDetails) ? json.previewDetails : [],
      report: json.report,
      persistedToRemote: Boolean(json.persistedToRemote),
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Failed to undo causing transactions & resolve discrepancies',
    };
  }
}

export async function apiFetchReconciliationAudits(
  adminToken: string,
  limit = 100
): Promise<{
  success: boolean;
  audits?: ReconciliationCorrectionAuditRecord[];
  httpStatus?: number;
  unauthorized?: boolean;
  error?: string;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/reconciliation/audits?limit=${Math.max(1, Math.min(500, Math.floor(limit)))}`, {
      cache: 'no-store',
      headers: buildAdminHeaders(adminToken),
    });
    const json = await safeParseJsonResponse(res);
    if (res.status === 401) {
      return { success: false, httpStatus: 401, unauthorized: true, error: json?.error || 'Session expired' };
    }
    if (!res.ok || !json?.success) {
      return { success: false, httpStatus: res.status, error: json?.error || `HTTP ${res.status}` };
    }
    return {
      success: true,
      httpStatus: res.status,
      audits: Array.isArray(json.audits) ? json.audits : [],
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to load reconciliation audits' };
  }
}

export async function apiDeleteOrphanOrExcessSerial(
  adminToken: string,
  payload: {
    reportId: string;
    discrepancyId: string;
    targetKey: string;
    serialNo: string;
    expectedRecordVersion: string;
    expectedSnapshotVersion?: string;
    expectedBranchId?: string | null;
    confirmedByAdmin: boolean;
    individualDeleteAuthorized: boolean;
    reason: string;
  }
): Promise<{
  success: boolean;
  correctionAudit?: ReconciliationCorrectionAuditRecord;
  reportId?: string;
  discrepancyId?: string;
  category?: StockCategoryId;
  removedSerialNo?: string;
  targetKey?: string;
  branchId?: string;
  persistedToRemote?: boolean;
  httpStatus?: number;
  stale?: boolean;
  duplicate?: boolean;
  unauthorized?: boolean;
  error?: string;
}> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/admin/reconciliation/delete-orphan-serial`, {
      method: 'POST',
      headers: buildAdminHeaders(adminToken, true),
      body: JSON.stringify(payload),
    });
    const json = await safeParseJsonResponse(res);
    if (res.status === 401) {
      return {
        success: false,
        httpStatus: 401,
        unauthorized: true,
        error: json?.error || 'Session expired',
      };
    }
    if (!res.ok || !json?.success) {
      return {
        success: false,
        httpStatus: res.status,
        stale: Boolean(json?.stale),
        duplicate: Boolean(json?.duplicate),
        error: json?.error || `HTTP ${res.status}`,
      };
    }
    return {
      success: true,
      httpStatus: res.status,
      correctionAudit: json.correctionAudit,
      reportId: json.reportId,
      discrepancyId: json.discrepancyId,
      category: json.category,
      removedSerialNo: json.removedSerialNo,
      targetKey: json.targetKey,
      branchId: json.branchId,
      persistedToRemote: Boolean(json.persistedToRemote),
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Failed to permanently delete unnecessary serial',
    };
  }
}

export interface AtomicStockTransactionResult {
  success: boolean;
  record?: DayRecord;
  updatedRecords?: DayRecord[];
  savedSerials?: BatterySerialItem[];
  createdTransfer?: BranchTransfer;
  transfers?: BranchTransfer[];
  persistedToRemote: boolean;
  isLocalMode: boolean;
  rejected4xx: boolean;
  conflict409: boolean;
  statusCode?: number;
  error?: string;
}

export async function apiCommitAtomicStockTransaction(payload: {
  category: StockCategoryId;
  record: DayRecord;
  dispatchedSerials?: BatterySerialItem[];
  activeSerials?: BatterySerialItem[];
  expectedLastModified?: string;
  expectedCascadedLastModified?: Record<string, string>;
  clientRequestId?: string;
  requireSerialsForMovement?: boolean;
  pendingTransfer?: {
    clientTransferId?: string;
    fromBranchId?: string;
    toBranchId: string;
    date: string;
    category?: StockCategoryId;
    items: Array<Omit<BranchTransferItem, 'id' | 'received'> & { id?: string; received?: boolean }>;
    partner?: string;
    notes?: string;
  };
}): Promise<AtomicStockTransactionResult> {
  const base = getApiBaseUrl();
  try {
    const res = await fetch(`${base}/api/atomic/stock-transaction`, {
      method: 'POST',
      headers: buildBranchHeaders(true),
      body: JSON.stringify(payload),
    });
    const json = await safeParseJsonResponse(res);
    const isConflict = res.status === 409;
    const isRejected4xx = res.status >= 400 && res.status < 500;
    if (!res.ok || !json?.success) {
      return {
        success: false,
        persistedToRemote: false,
        isLocalMode: json?.storage === 'local_file',
        rejected4xx: isRejected4xx,
        conflict409: isConflict,
        statusCode: res.status,
        error: json?.error || (isConflict ? 'Transaction conflict detected — aborted.' : `HTTP ${res.status}`),
      };
    }
    if (Array.isArray(json.transfers)) {
      saveLocalTransfers(json.transfers);
    }
    const { persistedToRemote, isLocalMode } = evaluateServerPersistence(res.ok, json);
    return {
      success: true,
      record: json.data as DayRecord,
      updatedRecords: Array.isArray(json.updatedRecords) ? json.updatedRecords : json.data ? [json.data] : [],
      savedSerials: Array.isArray(json.savedSerials) ? json.savedSerials : [],
      createdTransfer: json.createdTransfer,
      transfers: Array.isArray(json.transfers) ? json.transfers : undefined,
      persistedToRemote,
      isLocalMode,
      rejected4xx: false,
      conflict409: false,
      statusCode: res.status,
      error: json?.remoteError,
    };
  } catch (err: any) {
    return {
      success: false,
      persistedToRemote: false,
      isLocalMode: false,
      rejected4xx: false,
      conflict409: false,
      error: err?.message || 'Network error while committing atomic transaction.',
    };
  }
}

