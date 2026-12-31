import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  __getMemoryTombstonesForTesting,
  __pgQueryForTesting,
  __runWithDbKeyLockForTesting,
  __setDbAdaptersForTesting,
  __setLocalDataFileForTesting,
  __setReconciliationAdaptersForTesting,
  __setRestoreAdaptersForTesting,
  __withPgSavepointForTesting,
  ConcurrentWriteConflictError,
  PgTxAbortedError,
  ReconciliationAuditError,
  ReconciliationConflictError,
  ReconciliationRollbackError,
  ReconciliationStaleReportError,
  RemoteDbUnavailableError,
  applyReconciliationWithReport,
  approveAndApplyReconciliationCorrection,
  backupPermanentCodebase,
  factoryResetAllData,
  factoryResetBranchData,
  factoryResetCategoryData,
  generateReconciliationReport,
  hashLockKeyToBigInt,
  purgeSerialLessStockServer,
  reconcileZeroStockAndExcessSerialsServer,
  recordSyncTombstone,
  restoreAndVerifySupabaseIndividualSerial,
  restoreFullDatabaseSnapshot,
  saveChargerColumnsWithStatus,
  saveChargerSerialWithStatus,
  saveColumnsWithStatus,
  saveRecordWithStatus,
  saveSerialWithStatus,
  saveVehicleSerialWithStatus,
  __callRemoteRpcForTesting,
} from '../server/db.ts';
import {
  DEFAULT_BATTERY_COLUMNS,
  DEFAULT_CHARGER_COLUMNS,
  DEFAULT_CHASSIS_COLUMNS,
  DEFAULT_CONTROLLER_COLUMNS,
  DEFAULT_MOTOR_COLUMNS,
  DEFAULT_TEAM_MEMBERS,
  DEFAULT_VEHICLE_COLUMNS,
} from '../src/types/stock.ts';

function clone<T>(v: T): T {
  return v === undefined || v === null ? v : JSON.parse(JSON.stringify(v));
}

function stableEquals(a: any, b: any): boolean {
  const norm = (x: any): any => {
    if (x === null || x === undefined) return null;
    if (Array.isArray(x)) return x.map(norm);
    if (typeof x === 'object') {
      const out: Record<string, any> = {};
      for (const k of Object.keys(x).sort()) {
        if (x[k] !== undefined) out[k] = norm(x[k]);
      }
      return out;
    }
    return x;
  };
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

function setupIsolatedEnv(initialOverride: Record<string, any> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volmo-p043-isolation-'));
  const dbFile = path.join(dir, '.runtime-db-cache.json');
  const prevEnv = {
    DATABASE_URL: process.env.DATABASE_URL,
    SUPABASE_DB_URL: process.env.SUPABASE_DB_URL,
    POSTGRES_URL: process.env.POSTGRES_URL,
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
    SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY,
    RENDER: process.env.RENDER,
    RENDER_SERVICE_ID: process.env.RENDER_SERVICE_ID,
  };
  for (const k of Object.keys(prevEnv)) delete process.env[k];

  const baseState = {
    records: {},
    columns: DEFAULT_BATTERY_COLUMNS,
    teamMembers: [],
    serials: {},
    chargerLedgers: {},
    chargerColumns: DEFAULT_CHARGER_COLUMNS,
    chargerSerials: {},
    chargerBoxes: {},
    chargerBoxTransactions: [],
    vehicleLedgers: {},
    vehicleColumns: DEFAULT_VEHICLE_COLUMNS,
    vehicleSerials: {},
    chassisLedgers: {},
    chassisColumns: DEFAULT_CHASSIS_COLUMNS,
    chassisSerials: {},
    motorLedgers: {},
    motorColumns: DEFAULT_MOTOR_COLUMNS,
    motorSerials: {},
    controllerLedgers: {},
    controllerColumns: DEFAULT_CONTROLLER_COLUMNS,
    controllerSerials: {},
    manufacturingLogs: {},
    chargerRecords: {},
    vehicleRecords: {},
    branchTransfers: [],
    logs: [],
    syncTombstones: [],
    reconciliationCorrectionAudits: [],
    ...clone(initialOverride),
  };
  fs.writeFileSync(dbFile, JSON.stringify(baseState, null, 2), 'utf-8');
  __setReconciliationAdaptersForTesting({}, { clearReportCache: true });
  __setLocalDataFileForTesting(dbFile, path.join(dir, 'nonexistent-legacy.json'));

  return {
    dir,
    dbFile,
    readFileJson: () => JSON.parse(fs.readFileSync(dbFile, 'utf-8')),
    readFileRaw: () => fs.readFileSync(dbFile, 'utf-8'),
    cleanup: () => {
      __setReconciliationAdaptersForTesting({}, { clearReportCache: true });
      __setLocalDataFileForTesting(null, null);
      __setDbAdaptersForTesting({
        pgPool: null,
        isPostgresConnected: false,
        supabaseClient: null,
        isSupabaseReady: false,
      });
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeSerial(overrides: Record<string, any> = {}) {
  return {
    serialNo: 'BAT-100',
    modelId: '60x24_flat',
    modelName: '60×24 FLAT',
    branchId: 'chandravadni_naka',
    status: 'in_stock',
    inwardDate: '20-12-2026',
    history: [
      {
        id: 'evt_in_1',
        timestamp: '2026-12-20T10:00:00.000Z',
        date: '20-12-2026',
        type: 'in',
        cause: 'inward',
        branchId: 'chandravadni_naka',
      },
    ],
    ...overrides,
  };
}

function makeBatteryDayRecord(overrides: Record<string, any> = {}) {
  return {
    date: '20-12-2026',
    branchId: 'chandravadni_naka',
    stock: { '60x24_flat': 0 },
    inStock: { '60x24_flat': 0 },
    inCause: {},
    outStock: { '60x24_flat': 0 },
    outCause: {},
    ...overrides,
  };
}

/**
 * Simulates Supabase tables AND PostgreSQL transaction semantics for
 * public.rpc_apply_reconciliation_bulk (for local automated verification only —
 * NOT a substitute for live PostgreSQL/Supabase verification).
 */
function createSimulatedSupabaseWithAtomicRpc(opts: {
  initialBatterySerials?: Record<string, any>;
  initialStockRecords?: Record<string, any>;
  initialMetadata?: Record<string, any>;
  failRpcAt?: 'serial_update' | 'stock_upsert' | 'audit_insert' | 'tombstone_first' | 'tombstone_second' | 'missing_rpc';
  failIndividualRpcAt?: 'audit_insert' | 'tombstone_insert';
  failRestoreRpcAt?: 'metadata_write' | 'count_mismatch' | 'maintenance_lock';
  failFactoryResetAt?: 'maintenance_lock' | 'infra_error';
  onBeforeRpcCommit?: (payload: any, stores: any) => void;
  onBetweenValidationAndMutation?: (payload: any, stores: any) => void;
  onBeforeMaintenanceRpc?: (fnName: string, payload: any, stores: any) => Promise<void> | void;
}) {
  const serialStore = new Map<string, any>(Object.entries(clone(opts.initialBatterySerials || {})));
  const stockStore = new Map<string, any>(Object.entries(clone(opts.initialStockRecords || {})));
  const metaStore = new Map<string, any>(Object.entries(clone(opts.initialMetadata || {})));
  const auditStore: any[] = [];
  const tombstoneStore: any[] = [];
  const rpcCalls: any[] = [];
  const rpcHistory: Array<{ fnName: string; args: any }> = [];
  const directTableMutations: Array<{ table: string; op: string }> = [];

  const state = {
    failRpcAt: opts.failRpcAt || null,
    failIndividualRpcAt: opts.failIndividualRpcAt || null,
    failRestoreRpcAt: opts.failRestoreRpcAt || null,
    failFactoryResetAt: opts.failFactoryResetAt || null,
    concurrentHookFired: false,
    betweenHookFired: false,
    maintenanceLockActive: false,
  };

  const maintenanceLockError = () => ({
    code: '40001',
    message: 'Maintenance lock active (system:maintenance)',
    details: 'MAINTENANCE_LOCK_ACTIVE',
  });

  const snapshotAllStores = () => ({
    serials: clone(Array.from(serialStore.entries())),
    stocks: clone(Array.from(stockStore.entries())),
    metas: clone(Array.from(metaStore.entries())),
    audits: clone(auditStore),
    tombs: clone(tombstoneStore),
  });

  const restoreAllStores = (snap: ReturnType<typeof snapshotAllStores>) => {
    serialStore.clear();
    for (const [k, v] of snap.serials) serialStore.set(k, v);
    stockStore.clear();
    for (const [k, v] of snap.stocks) stockStore.set(k, v);
    metaStore.clear();
    for (const [k, v] of snap.metas) metaStore.set(k, v);
    auditStore.length = 0;
    auditStore.push(...snap.audits);
    tombstoneStore.length = 0;
    tombstoneStore.push(...snap.tombs);
  };

  const client: any = {
    rpc: async (fnName: string, args: any) => {
      rpcHistory.push({ fnName, args: clone(args) });

      if (fnName === 'rpc_conditional_write_stock_record') {
        if (state.maintenanceLockActive) return { data: null, error: maintenanceLockError() };
        const { p_date, p_expected_exists, p_expected_data, p_data } = args || {};
        if (p_expected_exists) {
          if (!stockStore.has(p_date) || !stableEquals(stockStore.get(p_date), p_expected_data)) {
            return {
              data: null,
              error: { code: '40001', message: `Stale or concurrently modified stock record: ${p_date}`, details: 'CONFLICT_STALE_DATA' },
            };
          }
          stockStore.set(p_date, clone(p_data));
          return { data: { ok: true, date: p_date, operation: 'update' }, error: null };
        }
        if (stockStore.has(p_date)) {
          return {
            data: null,
            error: { code: '40001', message: `Stock record inserted concurrently: ${p_date}`, details: 'CONFLICT_CONCURRENT_INSERT' },
          };
        }
        stockStore.set(p_date, clone(p_data));
        return { data: { ok: true, date: p_date, operation: 'insert' }, error: null };
      }

      if (fnName === 'rpc_conditional_delete_stock_record') {
        if (state.maintenanceLockActive) return { data: null, error: maintenanceLockError() };
        const { p_date, p_expected_data } = args || {};
        if (stockStore.has(p_date)) {
          if (!stableEquals(stockStore.get(p_date), p_expected_data)) {
            return {
              data: null,
              error: { code: '40001', message: `Stale or concurrently modified stock record before delete: ${p_date}`, details: 'CONFLICT_STALE_DATA' },
            };
          }
          stockStore.delete(p_date);
          return { data: { ok: true, date: p_date, deleted: true }, error: null };
        }
        return { data: { ok: true, date: p_date, deleted: false }, error: null };
      }

      if (fnName === 'rpc_conditional_write_battery_serial') {
        if (state.maintenanceLockActive) return { data: null, error: maintenanceLockError() };
        const { p_serial_no, p_expected_exists, p_expected_data, p_data } = args || {};
        if (p_expected_exists) {
          if (!serialStore.has(p_serial_no) || !stableEquals(serialStore.get(p_serial_no), p_expected_data)) {
            return {
              data: null,
              error: { code: '40001', message: `Stale or concurrently modified battery serial: ${p_serial_no}`, details: 'CONFLICT_STALE_DATA' },
            };
          }
          serialStore.set(p_serial_no, clone(p_data));
          return { data: { ok: true, serialNo: p_serial_no, operation: 'update' }, error: null };
        }
        if (serialStore.has(p_serial_no)) {
          return {
            data: null,
            error: { code: '40001', message: `Battery serial inserted concurrently: ${p_serial_no}`, details: 'CONFLICT_CONCURRENT_INSERT' },
          };
        }
        serialStore.set(p_serial_no, clone(p_data));
        return { data: { ok: true, serialNo: p_serial_no, operation: 'insert' }, error: null };
      }

      if (fnName === 'rpc_conditional_delete_battery_serial') {
        if (state.maintenanceLockActive) return { data: null, error: maintenanceLockError() };
        const { p_serial_no, p_expected_data } = args || {};
        if (serialStore.has(p_serial_no)) {
          if (!stableEquals(serialStore.get(p_serial_no), p_expected_data)) {
            return {
              data: null,
              error: { code: '40001', message: `Stale or concurrently modified battery serial before delete: ${p_serial_no}`, details: 'CONFLICT_STALE_DATA' },
            };
          }
          serialStore.delete(p_serial_no);
          return { data: { ok: true, serialNo: p_serial_no, deleted: true }, error: null };
        }
        return { data: { ok: true, serialNo: p_serial_no, deleted: false }, error: null };
      }

      if (fnName === 'rpc_conditional_bulk_write_battery_serials') {
        if (state.maintenanceLockActive) return { data: null, error: maintenanceLockError() };
        const items: any[] = args?.p_items || [];
        const snap = clone(Array.from(serialStore.entries()));
        for (const it of items) {
          if (it.expectedExists) {
            if (!serialStore.has(it.serialNo) || !stableEquals(serialStore.get(it.serialNo), it.expectedData)) {
              serialStore.clear();
              for (const [k, v] of snap) serialStore.set(k, v);
              return {
                data: null,
                error: { code: '40001', message: `Stale or concurrently modified battery serial in bulk write: ${it.serialNo}`, details: 'CONFLICT_STALE_DATA' },
              };
            }
          } else if (serialStore.has(it.serialNo)) {
            serialStore.clear();
            for (const [k, v] of snap) serialStore.set(k, v);
            return {
              data: null,
              error: { code: '40001', message: `Battery serial inserted concurrently in bulk write: ${it.serialNo}`, details: 'CONFLICT_CONCURRENT_INSERT' },
            };
          }
          serialStore.set(it.serialNo, clone(it.data));
        }
        return { data: { ok: true, written: items.length }, error: null };
      }

      if (fnName === 'rpc_conditional_write_metadata') {
        if (state.maintenanceLockActive) return { data: null, error: maintenanceLockError() };
        const { p_key, p_expected_exists, p_expected_data, p_data } = args || {};
        if (p_expected_exists) {
          if (!metaStore.has(p_key) || !stableEquals(metaStore.get(p_key), p_expected_data)) {
            return {
              data: null,
              error: { code: '40001', message: `Stale or concurrently modified metadata key: ${p_key}`, details: 'CONFLICT_STALE_DATA' },
            };
          }
          metaStore.set(p_key, clone(p_data));
          return { data: { ok: true, key: p_key, operation: 'update' }, error: null };
        }
        if (metaStore.has(p_key)) {
          return {
            data: null,
            error: { code: '40001', message: `Metadata key inserted concurrently: ${p_key}`, details: 'CONFLICT_CONCURRENT_INSERT' },
          };
        }
        metaStore.set(p_key, clone(p_data));
        return { data: { ok: true, key: p_key, operation: 'insert' }, error: null };
      }

      if (fnName === 'rpc_conditional_write_metadata_batch') {
        if (state.maintenanceLockActive) return { data: null, error: maintenanceLockError() };
        const items: any[] = args?.p_items || [];
        const snap = clone(Array.from(metaStore.entries()));
        for (const it of items) {
          if (it.expectedExists) {
            if (!metaStore.has(it.key) || !stableEquals(metaStore.get(it.key), it.expectedData)) {
              metaStore.clear();
              for (const [k, v] of snap) metaStore.set(k, v);
              return {
                data: null,
                error: { code: '40001', message: `Stale or concurrently modified metadata key in batch: ${it.key}`, details: 'CONFLICT_STALE_DATA' },
              };
            }
          } else if (metaStore.has(it.key)) {
            metaStore.clear();
            for (const [k, v] of snap) metaStore.set(k, v);
            return {
              data: null,
              error: { code: '40001', message: `Metadata key inserted concurrently in batch: ${it.key}`, details: 'CONFLICT_CONCURRENT_INSERT' },
            };
          }
          metaStore.set(it.key, clone(it.data));
        }
        return { data: { ok: true, written: items.length }, error: null };
      }

      if (fnName === 'rpc_apply_individual_reconciliation_correction') {
        if (state.maintenanceLockActive) return { data: null, error: maintenanceLockError() };
        const p = args?.p_payload || args;
        const { category, targetKey, metaKey, expectedData, newData, operation, auditRecord, tombstone } = p;
        const snap = snapshotAllStores();
        try {
          if (auditRecord && auditStore.some((a) => a.report_id === auditRecord.reportId && a.discrepancy_id === auditRecord.discrepancyId)) {
            return {
              data: null,
              error: { code: '23505', message: 'Duplicate reconciliation correction audit', details: 'DUPLICATE_RECONCILIATION_CORRECTION' },
            };
          }
          if (category === 'battery' || !metaKey) {
            if (!serialStore.has(targetKey) || !stableEquals(serialStore.get(targetKey), expectedData)) {
              return {
                data: null,
                error: { code: '40001', message: `Stale or concurrently modified serial: ${targetKey}`, details: 'CONFLICT_STALE_DATA' },
              };
            }
            if (operation === 'delete') {
              serialStore.delete(targetKey);
            } else if (newData) {
              serialStore.set(targetKey, clone(newData));
            }
          } else {
            if (!metaStore.has(metaKey) || !stableEquals(metaStore.get(metaKey), expectedData)) {
              return {
                data: null,
                error: { code: '40001', message: `Stale or concurrently modified metadata key: ${metaKey}`, details: 'CONFLICT_STALE_DATA' },
              };
            }
            metaStore.set(metaKey, clone(newData));
          }
          if (state.failIndividualRpcAt === 'audit_insert') {
            throw { code: '53300', message: 'Simulated individual audit insert failure inside RPC' };
          }
          if (auditRecord) {
            auditStore.push({
              correction_id: auditRecord.correctionId,
              report_id: auditRecord.reportId,
              discrepancy_id: auditRecord.discrepancyId,
            });
          }
          if (state.failIndividualRpcAt === 'tombstone_insert') {
            throw { code: '53300', message: 'Simulated individual tombstone insert failure inside RPC' };
          }
          let tombstoneId: number | undefined;
          if (tombstone) {
            tombstoneId = tombstoneStore.length + 1;
            tombstoneStore.push(clone(tombstone));
          }
          return { data: { ok: true, corrected: true, tombstoneId }, error: null };
        } catch (err: any) {
          restoreAllStores(snap);
          return { data: null, error: err };
        }
      }

      if (fnName === 'rpc_restore_full_snapshot') {
        if (state.maintenanceLockActive || state.failRestoreRpcAt === 'maintenance_lock') {
          return { data: null, error: maintenanceLockError() };
        }
        const p = args?.p_payload || args;
        const snap = snapshotAllStores();
        state.maintenanceLockActive = true;
        try {
          if (opts.onBeforeMaintenanceRpc) {
            await opts.onBeforeMaintenanceRpc(fnName, p, { serialStore, stockStore, metaStore, auditStore, tombstoneStore });
          }
          if (p.mode === 'replace') {
            stockStore.clear();
          }
          for (const sr of p.stockRecords || []) {
            stockStore.set(sr.date, clone(sr.data));
          }
          if (p.hasSerials) {
            if (p.mode === 'replace') {
              serialStore.clear();
            }
            for (const s of p.batterySerials || []) {
              serialStore.set(s.serialNo, clone(s.data));
            }
          }
          for (const m of p.metadataEntries || []) {
            if (state.failRestoreRpcAt === 'metadata_write') {
              throw { code: '53300', message: 'Simulated metadata write failure during atomic restore' };
            }
            metaStore.set(m.key, clone(m.data));
          }
          if (
            state.failRestoreRpcAt === 'count_mismatch' ||
            (p.expectedStockCount !== undefined && stockStore.size !== p.expectedStockCount) ||
            (p.hasSerials && p.expectedSerialCount !== undefined && serialStore.size !== p.expectedSerialCount)
          ) {
            throw { code: 'P0001', message: 'Restoration count verification failed.' };
          }
          return { data: { ok: true, stockWritten: stockStore.size, serialsWritten: serialStore.size }, error: null };
        } catch (err: any) {
          restoreAllStores(snap);
          return { data: null, error: err };
        } finally {
          state.maintenanceLockActive = false;
        }
      }

      if (fnName === 'rpc_factory_reset_branch' || fnName === 'rpc_factory_reset_category' || fnName === 'rpc_factory_reset_all') {
        if (state.failFactoryResetAt === 'infra_error') {
          return { data: null, error: { code: '08006', message: 'Connection refused ECONNREFUSED' } };
        }
        if (state.maintenanceLockActive || state.failFactoryResetAt === 'maintenance_lock') {
          return { data: null, error: maintenanceLockError() };
        }
        const p = args?.p_payload || args;
        const snap = snapshotAllStores();
        state.maintenanceLockActive = true;
        try {
          if (opts.onBeforeMaintenanceRpc) {
            await opts.onBeforeMaintenanceRpc(fnName, p, { serialStore, stockStore, metaStore, auditStore, tombstoneStore });
          }
          if (fnName === 'rpc_factory_reset_all') {
            stockStore.clear();
            for (const sr of p.stockRecords || []) stockStore.set(sr.date, clone(sr.data));
            serialStore.clear();
            for (const m of p.metadataEntries || []) metaStore.set(m.key, clone(m.data));
            metaStore.set('charger_boxes', {});
            metaStore.set('charger_box_transactions', []);
          } else if (fnName === 'rpc_factory_reset_branch') {
            const bId = p.branchId;
            for (const [k, v] of Array.from(stockStore.entries())) {
              const recBranch = v?.branchId || (k.includes('::') ? k.split('::')[0] : 'chandravadni_naka');
              if (recBranch === bId) stockStore.delete(k);
            }
            if (p.freshBatteryRecord && p.freshKey) {
              stockStore.set(p.freshKey, clone(p.freshBatteryRecord));
            }
            for (const [sn, s] of Array.from(serialStore.entries())) {
              if ((s?.branchId || 'chandravadni_naka') === bId) serialStore.delete(sn);
            }
            const pruneLedgerMap = (metaKey: string, freshRec?: any) => {
              const cur = metaStore.get(metaKey) || {};
              const next: Record<string, any> = {};
              for (const [k, v] of Object.entries(cur)) {
                const rb = (v as any)?.branchId || (k.includes('::') ? k.split('::')[0] : 'chandravadni_naka');
                if (rb !== bId) next[k] = v;
              }
              if (freshRec && p.freshKey) next[p.freshKey] = clone(freshRec);
              metaStore.set(metaKey, next);
            };
            pruneLedgerMap('charger_ledgers', p.freshChargerRecord);
            pruneLedgerMap('vehicle_ledgers', p.freshVehicleRecord);
            for (const serKey of ['charger_serials', 'vehicle_serials']) {
              const cur = metaStore.get(serKey) || {};
              const next: Record<string, any> = {};
              for (const [sn, s] of Object.entries(cur)) {
                if (((s as any)?.branchId || 'chandravadni_naka') !== bId) next[sn] = s;
              }
              metaStore.set(serKey, next);
            }
            if (Array.isArray(metaStore.get('branch_transfers'))) {
              metaStore.set(
                'branch_transfers',
                (metaStore.get('branch_transfers') as any[]).filter(
                  (t) => t.fromBranchId !== bId && t.toBranchId !== bId
                )
              );
            }
          } else if (fnName === 'rpc_factory_reset_category') {
            const protectedCatKeys = new Set([
              'admin_credentials',
              'branch_credentials',
              'session_secrets',
              'session_signing_secrets',
              'backup_meta',
              'backup_schedule_meta',
              'branch_transfers',
            ]);
            for (const m of p.metadataEntries || []) {
              if (protectedCatKeys.has(String(m.key))) {
                throw { code: '22023', message: `Category reset cannot overwrite protected/managed metadata key directly: ${m.key}` };
              }
            }
            if (p.category === 'battery') {
              stockStore.clear();
              for (const sr of p.freshBatteryRecords || []) stockStore.set(sr.date, clone(sr.data));
              serialStore.clear();
            }
            const curTransfers = Array.isArray(metaStore.get('branch_transfers'))
              ? metaStore.get('branch_transfers')
              : [];
            metaStore.set(
              'branch_transfers',
              curTransfers.filter((t: any) => (t?.category || 'battery') !== p.category)
            );
            for (const m of p.metadataEntries || []) {
              metaStore.set(m.key, clone(m.data));
            }
            if (p.category === 'charger') {
              metaStore.set('charger_boxes', {});
              metaStore.set('charger_box_transactions', []);
            }
          }
          return { data: { ok: true, reset: true }, error: null };
        } catch (err: any) {
          restoreAllStores(snap);
          return { data: null, error: err };
        } finally {
          state.maintenanceLockActive = false;
        }
      }

      if (fnName === 'rpc_cleanup_negative_stock_battery') {
        if (state.maintenanceLockActive) return { data: null, error: maintenanceLockError() };
        return { data: { ok: true, cleaned: true }, error: null };
      }

      if (fnName !== 'rpc_apply_reconciliation_bulk') {
        return { data: null, error: { code: '42883', message: `Unknown RPC ${fnName}` } };
      }
      if (state.maintenanceLockActive) {
        return { data: null, error: maintenanceLockError() };
      }
      const p = args?.p_payload;
      rpcCalls.push(clone(p));

      if (state.failRpcAt === 'missing_rpc') {
        return {
          data: null,
          error: { code: 'PGRST202', message: 'Could not find the function public.rpc_apply_reconciliation_bulk' },
        };
      }

      if (opts.onBeforeRpcCommit && !state.concurrentHookFired) {
        state.concurrentHookFired = true;
        opts.onBeforeRpcCommit(p, { serialStore, stockStore, metaStore, auditStore, tombstoneStore });
      }

      // Capture pre-RPC baseline for test assertions only; actual transaction savepoint
      // is taken right before step 3 applies THIS transaction's writes so rollback never
      // reverts a competing writer's committed transaction.
      let snapSerial = clone(Array.from(serialStore.entries()));
      let snapStock = clone(Array.from(stockStore.entries()));
      let snapMeta = clone(Array.from(metaStore.entries()));
      let snapAudit = clone(auditStore);
      let snapTomb = clone(tombstoneStore);

      const rollback = () => {
        serialStore.clear();
        for (const [k, v] of snapSerial) serialStore.set(k, v);
        stockStore.clear();
        for (const [k, v] of snapStock) stockStore.set(k, v);
        metaStore.clear();
        for (const [k, v] of snapMeta) metaStore.set(k, v);
        auditStore.length = 0;
        auditStore.push(...snapAudit);
        tombstoneStore.length = 0;
        tombstoneStore.push(...snapTomb);
      };

      try {
        const audit = p.auditRecord;
        // 1. Idempotency check
        if (
          auditStore.some(
            (a) => a.report_id === audit.reportId && a.discrepancy_id === audit.discrepancyId
          )
        ) {
          return {
            data: null,
            error: {
              code: '23505',
              message: 'Duplicate reconciliation correction audit',
              details: 'DUPLICATE_RECONCILIATION_CORRECTION',
            },
          };
        }

        // 2. Targeted row revalidation (matches SQL FOR UPDATE + IS DISTINCT FROM)
        for (const u of p.batterySerialUpdates || []) {
          if (!serialStore.has(u.serialNo) || !stableEquals(serialStore.get(u.serialNo), u.expectedData)) {
            return {
              data: null,
              error: {
                code: '40001',
                message: `Stale or concurrently modified battery serial: ${u.serialNo}`,
                details: 'CONFLICT_STALE_DATA',
              },
            };
          }
        }
        for (const d of p.batterySerialDeletes || []) {
          if (!serialStore.has(d.serialNo) || !stableEquals(serialStore.get(d.serialNo), d.expectedData)) {
            return {
              data: null,
              error: {
                code: '40001',
                message: `Stale or concurrently modified battery serial before delete: ${d.serialNo}`,
                details: 'CONFLICT_STALE_DATA',
              },
            };
          }
        }
        for (const sr of p.stockRecordUpserts || []) {
          const exists = stockStore.has(sr.date);
          if (sr.expectedExists) {
            if (!exists || !stableEquals(stockStore.get(sr.date), sr.expectedData)) {
              return {
                data: null,
                error: { code: '40001', message: `Stale stock record: ${sr.date}`, details: 'CONFLICT_STALE_DATA' },
              };
            }
          } else if (exists) {
            return {
              data: null,
              error: { code: '40001', message: `Stock record inserted concurrently: ${sr.date}`, details: 'CONFLICT_STALE_DATA' },
            };
          }
        }
        for (const m of p.metadataUpserts || []) {
          const exists = metaStore.has(m.key);
          if (m.expectedExists) {
            if (!exists || !stableEquals(metaStore.get(m.key), m.expectedData)) {
              return {
                data: null,
                error: { code: '40001', message: `Stale metadata key: ${m.key}`, details: 'CONFLICT_STALE_DATA' },
              };
            }
          } else if (exists) {
            return {
              data: null,
              error: { code: '40001', message: `Metadata key inserted concurrently: ${m.key}`, details: 'CONFLICT_STALE_DATA' },
            };
          }
        }

        // Simulate competing Supabase REST writer (does NOT hold advisory lock)
        // committing its own independent transaction between step 3 (validation) and step 4 (mutation).
        if (opts.onBetweenValidationAndMutation && !state.betweenHookFired) {
          state.betweenHookFired = true;
          opts.onBetweenValidationAndMutation(p, {
            serialStore,
            stockStore,
            metaStore,
            auditStore,
            tombstoneStore,
          });
          // Re-anchor savepoint AFTER the competing transaction committed so our
          // rollback only reverts THIS RPC transaction's mutations.
          snapSerial = clone(Array.from(serialStore.entries()));
          snapStock = clone(Array.from(stockStore.entries()));
          snapMeta = clone(Array.from(metaStore.entries()));
          snapAudit = clone(auditStore);
          snapTomb = clone(tombstoneStore);
        }

        // 3. Apply targeted mutations with STRICT optimistic concurrency
        //    (matches SQL conditional UPDATE/DELETE and plain INSERT — NO ON CONFLICT DO UPDATE!)
        for (const u of p.batterySerialUpdates || []) {
          if (state.failRpcAt === 'serial_update') {
            throw { code: '53300', message: 'Simulated serial update failure inside RPC' };
          }
          if (!serialStore.has(u.serialNo) || !stableEquals(serialStore.get(u.serialNo), u.expectedData)) {
            throw {
              code: '40001',
              message: `Stale or concurrently modified battery serial during update: ${u.serialNo}`,
              details: 'CONFLICT_STALE_DATA',
            };
          }
          serialStore.set(u.serialNo, clone(u.data));
        }
        for (const d of p.batterySerialDeletes || []) {
          if (!serialStore.has(d.serialNo) || !stableEquals(serialStore.get(d.serialNo), d.expectedData)) {
            throw {
              code: '40001',
              message: `Stale or concurrently modified battery serial during delete: ${d.serialNo}`,
              details: 'CONFLICT_STALE_DATA',
            };
          }
          serialStore.delete(d.serialNo);
        }
        for (const sr of p.stockRecordUpserts || []) {
          if (state.failRpcAt === 'stock_upsert') {
            throw { code: '53300', message: 'Simulated stock_records upsert failure inside RPC' };
          }
          if (sr.expectedExists) {
            if (!stockStore.has(sr.date) || !stableEquals(stockStore.get(sr.date), sr.expectedData)) {
              throw {
                code: '40001',
                message: `Stale or concurrently modified stock record during update: ${sr.date}`,
                details: 'CONFLICT_STALE_DATA',
              };
            }
            stockStore.set(sr.date, clone(sr.data));
          } else {
            if (stockStore.has(sr.date)) {
              throw {
                code: '40001',
                message: `Stock record inserted concurrently before mutation: ${sr.date}`,
                details: 'CONFLICT_CONCURRENT_INSERT',
              };
            }
            stockStore.set(sr.date, clone(sr.data));
          }
        }
        for (const m of p.metadataUpserts || []) {
          if (m.expectedExists) {
            if (!metaStore.has(m.key) || !stableEquals(metaStore.get(m.key), m.expectedData)) {
              throw {
                code: '40001',
                message: `Stale or concurrently modified metadata key during update: ${m.key}`,
                details: 'CONFLICT_STALE_DATA',
              };
            }
            metaStore.set(m.key, clone(m.data));
          } else {
            if (metaStore.has(m.key)) {
              throw {
                code: '40001',
                message: `Metadata key inserted concurrently before mutation: ${m.key}`,
                details: 'CONFLICT_CONCURRENT_INSERT',
              };
            }
            metaStore.set(m.key, clone(m.data));
          }
        }

        // 4. Insert strict audit
        if (state.failRpcAt === 'audit_insert') {
          throw { code: '53300', message: 'Simulated audit insert failure inside RPC' };
        }
        auditStore.push({
          correction_id: audit.correctionId,
          report_id: audit.reportId,
          discrepancy_id: audit.discrepancyId,
        });

        // 5. Insert tombstones
        const tombs = p.tombstones || [];
        for (let i = 0; i < tombs.length; i++) {
          if (state.failRpcAt === 'tombstone_first' && i === 0) {
            throw { code: '53300', message: 'Simulated tombstone insert failure inside RPC' };
          }
          if (state.failRpcAt === 'tombstone_second' && i === 1) {
            throw { code: '53300', message: 'Simulated partial tombstone failure on 2nd row inside RPC' };
          }
          tombstoneStore.push(clone(tombs[i]));
        }

        return {
          data: {
            ok: true,
            correctionId: audit.correctionId,
            reportId: audit.reportId,
            discrepancyId: audit.discrepancyId,
            tombstonesInserted: tombs.length,
          },
          error: null,
        };
      } catch (err: any) {
        rollback();
        return { data: null, error: err };
      }
    },
    from: (table: string) => {
      const filters: Record<string, any> = {};
      const builder: any = {
        select: () => builder,
        eq: (k: string, v: any) => {
          filters[k] = v;
          return builder;
        },
        in: (k: string, vals: any[]) => {
          filters[`in:${k}`] = vals;
          return builder;
        },
        order: () => builder,
        range: () => builder,
        limit: () => builder,
        maybeSingle: async () => {
          if (table === 'battery_serials' && filters.serial_no) {
            const row = serialStore.get(filters.serial_no);
            return { data: row ? { serial_no: filters.serial_no, data: clone(row) } : null, error: null };
          }
          if (table === 'battery_metadata' && filters.key) {
            return {
              data: metaStore.has(filters.key)
                ? { key: filters.key, data: clone(metaStore.get(filters.key)) }
                : null,
              error: null,
            };
          }
          return { data: null, error: null };
        },
        update: (payload: any) => ({
          eq: async (k: string, v: any) => {
            directTableMutations.push({ table, op: 'update' });
            if (table === 'battery_serials' && k === 'serial_no') {
              serialStore.set(v, clone(payload.data));
            }
            return { data: null, error: null };
          },
        }),
        upsert: (payload: any) => {
          const exec = async () => {
            directTableMutations.push({ table, op: 'upsert' });
            const rows = Array.isArray(payload) ? payload : [payload];
            for (const row of rows) {
              if (table === 'battery_serials') serialStore.set(row.serial_no, clone(row.data));
              if (table === 'stock_records') stockStore.set(row.date, clone(row.data));
              if (table === 'battery_metadata') metaStore.set(row.key, clone(row.data));
            }
            return { data: rows, error: null };
          };
          return {
            select: () => exec(),
            then: (res: any, rej: any) => exec().then(res, rej),
          };
        },
        delete: () => ({
          eq: async (k: string, v: any) => {
            directTableMutations.push({ table, op: 'delete' });
            if (table === 'battery_serials' && k === 'serial_no') serialStore.delete(v);
            if (table === 'battery_metadata' && k === 'key') metaStore.delete(v);
            return { data: null, error: null };
          },
          in: async (k: string, vals: any[]) => {
            directTableMutations.push({ table, op: 'delete' });
            if (table === 'battery_serials' && k === 'serial_no') {
              for (const v of vals) serialStore.delete(v);
            }
            return { data: null, error: null };
          },
        }),
        insert: async () => ({ data: null, error: { code: '53300', message: 'Simulated audit insert failure' } }),
        then: (resolve: any, reject: any) => {
          let result: any = { data: [], error: null };
          if (table === 'battery_serials') {
            result = {
              data: Array.from(serialStore.entries()).map(([serial_no, data]) => ({ serial_no, data: clone(data) })),
              error: null,
            };
          } else if (table === 'stock_records') {
            result = {
              data: Array.from(stockStore.entries()).map(([date, data]) => ({ date, data: clone(data) })),
              error: null,
            };
          } else if (table === 'battery_metadata') {
            result = filters.key
              ? {
                  data: metaStore.has(filters.key)
                    ? [{ key: filters.key, data: clone(metaStore.get(filters.key)) }]
                    : [],
                  error: null,
                }
              : {
                  data: Array.from(metaStore.entries()).map(([key, data]) => ({ key, data: clone(data) })),
                  error: null,
                };
          } else if (table === 'reconciliation_correction_audits') {
            result = { data: clone(auditStore), error: null };
          }
          return Promise.resolve(result).then(resolve, reject);
        },
      };
      return builder;
    },
  };

  return {
    client,
    serialStore,
    stockStore,
    metaStore,
    auditStore,
    tombstoneStore,
    rpcCalls,
    rpcHistory,
    directTableMutations,
    state,
  };
}

// ---------------------------------------------------------------------------
// 1. Concurrent inventory insertion during Supabase rollback (preserved!)
// ---------------------------------------------------------------------------
test('P0-4.3 #1 [SIMULATED SUPABASE RPC]: Concurrent inventory insertion during failed reconciliation is NEVER deleted', async () => {
  const ctx = setupIsolatedEnv();
  const concurrentSerial = makeSerial({ serialNo: 'BAT-CONC-NEW' });
  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialBatterySerials: {
      'BAT-EXCESS-1': makeSerial({ serialNo: 'BAT-EXCESS-1' }),
    },
    initialStockRecords: { '20-12-2026': makeBatteryDayRecord() },
    failRpcAt: 'audit_insert',
    onBeforeRpcCommit: (_payload, stores) => {
      // Unrelated writer inserts a brand-new battery serial before RPC finishes
      stores.serialStore.set('BAT-CONC-NEW', clone(concurrentSerial));
    },
  });

  try {
    __setDbAdaptersForTesting({ pgPool: null, isPostgresConnected: false, supabaseClient: sb.client, isSupabaseReady: true });
    const report = await generateReconciliationReport({ categories: ['battery'] });
    await assert.rejects(
      () =>
        applyReconciliationWithReport({
          confirmedByAdmin: true,
          categories: ['battery'],
          reportId: report.reportId,
          expectedSnapshotVersion: report.snapshotVersion,
          requireSnapshotMatch: true,
        }),
      (err: any) => err instanceof ReconciliationAuditError
    );
    assert.deepEqual(sb.serialStore.get('BAT-CONC-NEW'), concurrentSerial);
    assert.equal(sb.serialStore.has('BAT-EXCESS-1'), true);
    assert.equal(sb.auditStore.length, 0);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. Concurrent inventory update during Supabase rollback (conflict rejected!)
// ---------------------------------------------------------------------------
test('P0-4.3 #2 [SIMULATED SUPABASE RPC]: Concurrent update to targeted serial causes 409 conflict without overwriting newer data', async () => {
  const ctx = setupIsolatedEnv();
  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialBatterySerials: {
      'BAT-UPD-1': makeSerial({
        serialNo: 'BAT-UPD-1',
        status: 'in_stock',
        history: [
          { id: 'h1', timestamp: '2026-12-20T10:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'inward', branchId: 'chandravadni_naka' },
          { id: 'h2', timestamp: '2026-12-21T10:00:00.000Z', date: '21-12-2026', type: 'out', cause: 'sale', branchId: 'chandravadni_naka' },
        ],
      }),
    },
    initialStockRecords: { '20-12-2026': makeBatteryDayRecord() },
    onBeforeRpcCommit: (_payload, stores) => {
      const updated = { ...stores.serialStore.get('BAT-UPD-1'), remarks: 'Updated by concurrent operator' };
      stores.serialStore.set('BAT-UPD-1', updated);
    },
  });

  try {
    __setDbAdaptersForTesting({ pgPool: null, isPostgresConnected: false, supabaseClient: sb.client, isSupabaseReady: true });
    const report = await generateReconciliationReport({ categories: ['battery'] });
    await assert.rejects(
      () =>
        applyReconciliationWithReport({
          confirmedByAdmin: true,
          categories: ['battery'],
          reportId: report.reportId,
          expectedSnapshotVersion: report.snapshotVersion,
          requireSnapshotMatch: true,
        }),
      (err: any) => err instanceof ReconciliationStaleReportError && err.statusCode === 409
    );
    assert.equal(sb.serialStore.get('BAT-UPD-1').remarks, 'Updated by concurrent operator');
    assert.equal(sb.auditStore.length, 0);
    assert.equal(sb.tombstoneStore.length, 0);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. Prevention of unrelated record deletion (individual rollback & bulk RPC)
// ---------------------------------------------------------------------------
test('P0-4.3 #3 [SIMULATED SUPABASE RPC]: Individual delete rollback refuses to clobber concurrently re-created serial', async () => {
  const ctx = setupIsolatedEnv();
  const orig = makeSerial({ serialNo: 'BAT-IND-DEL' });
  const freshConcurrent = makeSerial({ serialNo: 'BAT-IND-DEL', remarks: 'Fresh inward by branch B' });
  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialBatterySerials: { 'BAT-IND-DEL': freshConcurrent },
    initialStockRecords: { '20-12-2026': makeBatteryDayRecord() },
  });

  try {
    __setDbAdaptersForTesting({ pgPool: null, isPostgresConnected: false, supabaseClient: sb.client, isSupabaseReady: true });

    await assert.rejects(
      () =>
        restoreAndVerifySupabaseIndividualSerial({
          category: 'battery',
          targetKey: 'BAT-IND-DEL',
          wasDelete: true,
          originalSerial: orig as any,
          expectedPostMutationSerial: null,
          previousSerialsSnapshot: {},
          auditRecord: { correctionId: 'c3', reportId: 'r3', discrepancyId: 'd3' } as any,
          auditErr: new Error('Simulated audit failure'),
        }),
      (err: any) => err instanceof ReconciliationRollbackError && err.statusCode === 500
    );
    assert.equal(sb.serialStore.get('BAT-IND-DEL').remarks, 'Fresh inward by branch B');
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. Prevention of unrelated record overwrite
// ---------------------------------------------------------------------------
test('P0-4.3 #4 [SIMULATED SUPABASE RPC]: Targeted RPC payload never includes untouched serials or stock rows', async () => {
  const ctx = setupIsolatedEnv();
  const healthy = makeSerial({ serialNo: 'BAT-HEALTHY-KEEP', modelId: '60x24_flat' });
  const drift = makeSerial({
    serialNo: 'BAT-DRIFT-HEAL',
    modelId: '60x24_flat',
    status: 'in_stock',
    inwardDate: '22-12-2026',
    history: [
      { id: 'e_new', timestamp: '2026-12-22T10:00:00.000Z', date: '22-12-2026', type: 'in', cause: 'inward', branchId: 'chandravadni_naka' },
      { id: 'e_out', timestamp: '2026-12-23T10:00:00.000Z', date: '23-12-2026', type: 'out', cause: 'sale', branchId: 'chandravadni_naka' },
    ],
  });
  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialBatterySerials: {
      'BAT-HEALTHY-KEEP': healthy,
      'BAT-DRIFT-HEAL': drift,
    },
    initialStockRecords: {
      '20-12-2026': makeBatteryDayRecord({ stock: { '60x24_flat': 1 } }),
    },
  });

  try {
    __setDbAdaptersForTesting({ pgPool: null, isPostgresConnected: false, supabaseClient: sb.client, isSupabaseReady: true });
    const report = await generateReconciliationReport({ categories: ['battery'] });
    const res = await applyReconciliationWithReport({
      confirmedByAdmin: true,
      categories: ['battery'],
      reportId: report.reportId,
      expectedSnapshotVersion: report.snapshotVersion,
      requireSnapshotMatch: true,
    });
    assert.ok(res.correctionAuditId);
    assert.equal(sb.rpcCalls.length, 1);
    const payload = sb.rpcCalls[0];
    assert.equal(payload.batterySerialDeletes.length, 0);
    assert.deepEqual(payload.batterySerialUpdates.map((u: any) => u.serialNo), ['BAT-DRIFT-HEAL']);
    assert.equal(payload.stockRecordUpserts.length, 0);
    assert.deepEqual(sb.serialStore.get('BAT-HEALTHY-KEEP'), healthy);
    assert.equal(sb.serialStore.get('BAT-DRIFT-HEAL').status, 'dispatched');
    assert.equal(sb.auditStore.length, 1);
    assert.equal(sb.tombstoneStore.length, 0);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5. Supabase audit success followed by tombstone failure (atomic rollback!)
// ---------------------------------------------------------------------------
test('P0-4.3 #5 [SIMULATED SUPABASE RPC]: Tombstone failure after audit insert rolls back synthetic purge AND audit atomically while preserving active serials', async () => {
  const ctx = setupIsolatedEnv();
  const orig = makeSerial({ serialNo: 'BAT-TOMB-FAIL' });
  const synth = makeSerial({ serialNo: 'AUTO-RCV-TOMB-FAIL', autoGenerated: true });
  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialBatterySerials: { 'BAT-TOMB-FAIL': orig, 'AUTO-RCV-TOMB-FAIL': synth },
    initialStockRecords: { '20-12-2026': makeBatteryDayRecord() },
    failRpcAt: 'tombstone_first',
  });

  try {
    __setDbAdaptersForTesting({ pgPool: null, isPostgresConnected: false, supabaseClient: sb.client, isSupabaseReady: true });
    const report = await generateReconciliationReport({ categories: ['battery'] });
    await assert.rejects(
      () =>
        applyReconciliationWithReport({
          confirmedByAdmin: true,
          categories: ['battery'],
          purgeSerialLess: true,
          allowDestructivePurge: true,
          confirmationText: 'DELETE',
          reportId: report.reportId,
          expectedSnapshotVersion: report.snapshotVersion,
          requireSnapshotMatch: true,
        }),
      (err: any) => err instanceof ReconciliationAuditError && err.statusCode === 503
    );
    assert.deepEqual(sb.serialStore.get('BAT-TOMB-FAIL'), orig);
    assert.deepEqual(sb.serialStore.get('AUTO-RCV-TOMB-FAIL'), synth);
    assert.equal(sb.auditStore.length, 0);
    assert.equal(sb.tombstoneStore.length, 0);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 6. Partial tombstone insertion failure (2nd row fails -> 1st rolled back!)
// ---------------------------------------------------------------------------
test('P0-4.3 #6 [SIMULATED SUPABASE RPC]: Partial tombstone failure on 2nd row rolls back synthetic purge, audit, and 1st tombstone while preserving active serials', async () => {
  const ctx = setupIsolatedEnv();
  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialBatterySerials: {
      'BAT-PART-KEEP': makeSerial({ serialNo: 'BAT-PART-KEEP' }),
      'AUTO-RCV-PART-1': makeSerial({ serialNo: 'AUTO-RCV-PART-1', autoGenerated: true }),
      'AUTO-RCV-PART-2': makeSerial({ serialNo: 'AUTO-RCV-PART-2', autoGenerated: true }),
    },
    initialStockRecords: { '20-12-2026': makeBatteryDayRecord() },
    failRpcAt: 'tombstone_second',
  });

  try {
    __setDbAdaptersForTesting({ pgPool: null, isPostgresConnected: false, supabaseClient: sb.client, isSupabaseReady: true });
    const report = await generateReconciliationReport({ categories: ['battery'] });
    await assert.rejects(
      () =>
        applyReconciliationWithReport({
          confirmedByAdmin: true,
          categories: ['battery'],
          purgeSerialLess: true,
          allowDestructivePurge: true,
          confirmationText: 'DELETE',
          reportId: report.reportId,
          expectedSnapshotVersion: report.snapshotVersion,
          requireSnapshotMatch: true,
        }),
      (err: any) => err instanceof ReconciliationAuditError && err.statusCode === 503
    );
    assert.equal(sb.serialStore.size, 3);
    assert.equal(sb.auditStore.length, 0);
    assert.equal(sb.tombstoneStore.length, 0);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 7. Duplicate bulk correction submission (idempotent 409 rejection)
// ---------------------------------------------------------------------------
test('P0-4.3 #7 [SIMULATED SUPABASE RPC]: Duplicate bulk correction submission is rejected with 409 ReconciliationConflictError', async () => {
  const ctx = setupIsolatedEnv();
  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialBatterySerials: {
      'BAT-DUP-1': makeSerial({ serialNo: 'BAT-DUP-1' }),
    },
    initialStockRecords: { '20-12-2026': makeBatteryDayRecord() },
  });

  try {
    __setDbAdaptersForTesting({ pgPool: null, isPostgresConnected: false, supabaseClient: sb.client, isSupabaseReady: true });
    const report = await generateReconciliationReport({ categories: ['battery'] });

    // Pre-seed same (report_id, discrepancy_id) to simulate replay of identical request
    sb.auditStore.push({
      correction_id: 'cor_prev',
      report_id: report.reportId,
      discrepancy_id: 'bulk_excess_serial_cleanup',
    });

    await assert.rejects(
      () =>
        applyReconciliationWithReport({
          confirmedByAdmin: true,
          categories: ['battery'],
          reportId: report.reportId,
          expectedSnapshotVersion: report.snapshotVersion,
          requireSnapshotMatch: true,
        }),
      (err: any) => err instanceof ReconciliationConflictError && err.statusCode === 409
    );
    assert.equal(sb.serialStore.has('BAT-DUP-1'), true);
    assert.equal(sb.auditStore.length, 1);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 8. Cross-instance correction conflict
// ---------------------------------------------------------------------------
test('P0-4.3 #8 [SIMULATED SUPABASE RPC]: Second concurrent instance submitting same report snapshot fails cleanly with 409', async () => {
  const ctx = setupIsolatedEnv();
  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialBatterySerials: {
      'BAT-XINST-1': makeSerial({
        serialNo: 'BAT-XINST-1',
        status: 'in_stock',
        history: [
          { id: 'h1', timestamp: '2026-12-20T10:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'inward', branchId: 'chandravadni_naka' },
          { id: 'h2', timestamp: '2026-12-21T10:00:00.000Z', date: '21-12-2026', type: 'out', cause: 'sale', branchId: 'chandravadni_naka' },
        ],
      }),
    },
    initialStockRecords: { '20-12-2026': makeBatteryDayRecord() },
  });

  try {
    __setDbAdaptersForTesting({ pgPool: null, isPostgresConnected: false, supabaseClient: sb.client, isSupabaseReady: true });
    const report = await generateReconciliationReport({ categories: ['battery'] });

    const [r1, r2] = await Promise.allSettled([
      applyReconciliationWithReport({
        confirmedByAdmin: true,
        categories: ['battery'],
        reportId: report.reportId,
        expectedSnapshotVersion: report.snapshotVersion,
        requireSnapshotMatch: true,
        adminUserId: 'instance_a',
      }),
      applyReconciliationWithReport({
        confirmedByAdmin: true,
        categories: ['battery'],
        reportId: report.reportId,
        expectedSnapshotVersion: report.snapshotVersion,
        requireSnapshotMatch: true,
        adminUserId: 'instance_b',
      }),
    ]);

    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.ok(
      rejected[0].reason instanceof ReconciliationConflictError ||
        rejected[0].reason instanceof ReconciliationStaleReportError
    );
    assert.equal(sb.auditStore.length, 1);
    assert.equal(sb.tombstoneStore.length, 0);
    assert.equal(sb.serialStore.get('BAT-XINST-1').status, 'dispatched');
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 9. Local reconciliation failure after partial mutation
// ---------------------------------------------------------------------------
test('P0-4.3 #9 [LOCAL JSON]: Failure mid-way through multi-category reconciliation restores original JSON cleanly', async () => {
  const ctx = setupIsolatedEnv({
    serials: { 'BAT-LOC-1': makeSerial({ serialNo: 'BAT-LOC-1' }) },
    chargerSerials: { 'CHG-LOC-1': makeSerial({ serialNo: 'CHG-LOC-1', modelId: 'chg_60v', modelName: '60V Charger' }) },
    records: { '20-12-2026': makeBatteryDayRecord() },
  });
  const beforeRaw = ctx.readFileRaw();

  try {
    const report = await generateReconciliationReport({ categories: ['battery', 'charger'] });
    // Fail read of charger source AFTER battery reconcile? Trigger failure via failLocalSave at final commit
    // AND verify partial intermediate file changes written by reconcile are completely rolled back!
    __setReconciliationAdaptersForTesting({
      failLocalSave: (phase) => (phase === 'apply' ? new Error('Disk full mid-reconciliation') : null),
    });

    await assert.rejects(
      () =>
        applyReconciliationWithReport({
          confirmedByAdmin: true,
          categories: ['battery', 'charger'],
          reportId: report.reportId,
          expectedSnapshotVersion: report.snapshotVersion,
          requireSnapshotMatch: true,
        }),
      /Disk full mid-reconciliation/i
    );
    assert.deepEqual(ctx.readFileJson(), JSON.parse(beforeRaw));
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 10. Local purge failure after partial mutation
// ---------------------------------------------------------------------------
test('P0-4.3 #10 [LOCAL JSON]: Failure during purge phase after excess serial deletion restores original JSON cleanly', async () => {
  const ctx = setupIsolatedEnv({
    serials: {
      'BAT-LOC-PURGE-1': makeSerial({ serialNo: 'BAT-LOC-PURGE-1' }),
      'AUTO-RCV-LOC-PURGE-1': makeSerial({ serialNo: 'AUTO-RCV-LOC-PURGE-1', autoGenerated: true }),
    },
    records: {
      '20-12-2026': makeBatteryDayRecord({ stock: { '60x24_flat': 0 }, inStock: { '60x24_flat': 0 } }),
      '21-12-2026': makeBatteryDayRecord({ date: '21-12-2026', stock: { '60x24_flat': 0 }, inStock: { '60x24_flat': 0 } }),
    },
  });
  const beforeJson = ctx.readFileJson();

  try {
    const report = await generateReconciliationReport({ categories: ['battery'] });
    __setReconciliationAdaptersForTesting({
      failTombstonePersist: () => new Error('Simulated tombstone write failure after purge'),
    });

    await assert.rejects(
      () =>
        applyReconciliationWithReport({
          confirmedByAdmin: true,
          categories: ['battery'],
          purgeSerialLess: true,
          allowDestructivePurge: true,
          confirmationText: 'DELETE',
          reportId: report.reportId,
          expectedSnapshotVersion: report.snapshotVersion,
          requireSnapshotMatch: true,
        }),
      (err: any) => err instanceof ReconciliationAuditError
    );
    assert.deepEqual(ctx.readFileJson(), beforeJson);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 11. Local audit failure after successful mutation
// ---------------------------------------------------------------------------
test('P0-4.3 #11 [LOCAL JSON]: Audit persistence failure after reconcile + purge restores original stock, serials, and leaves zero tombstones', async () => {
  const ctx = setupIsolatedEnv({
    serials: { 'BAT-LOC-AUD-1': makeSerial({ serialNo: 'BAT-LOC-AUD-1' }) },
    records: { '20-12-2026': makeBatteryDayRecord() },
  });
  const beforeJson = ctx.readFileJson();

  try {
    const report = await generateReconciliationReport({ categories: ['battery'] });
    __setReconciliationAdaptersForTesting({
      failAuditPersist: () => new Error('Audit write rejected'),
    });

    await assert.rejects(
      () =>
        applyReconciliationWithReport({
          confirmedByAdmin: true,
          categories: ['battery'],
          reportId: report.reportId,
          expectedSnapshotVersion: report.snapshotVersion,
          requireSnapshotMatch: true,
        }),
      (err: any) => err instanceof ReconciliationAuditError && err.statusCode === 503
    );
    assert.deepEqual(ctx.readFileJson(), beforeJson);
    assert.equal(ctx.readFileJson().syncTombstones.length, 0);
    assert.equal(ctx.readFileJson().reconciliationCorrectionAudits.length, 0);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 12. Verified local rollback (corrupted read-back & failed rollback throw 500!)
// ---------------------------------------------------------------------------
test('P0-4.3 #12 [LOCAL JSON]: Unverifiable local rollback throws ReconciliationRollbackError instead of claiming clean rollback', async () => {
  const ctx = setupIsolatedEnv({
    serials: { 'BAT-LOC-VRB-1': makeSerial({ serialNo: 'BAT-LOC-VRB-1' }) },
    records: { '20-12-2026': makeBatteryDayRecord() },
  });

  try {
    const report = await generateReconciliationReport({ categories: ['battery'] });

    // A) Corrupted read-back after rollback
    __setReconciliationAdaptersForTesting({
      failAuditPersist: () => new Error('Audit failed'),
      corruptLocalRollbackReadBack: true,
    });
    await assert.rejects(
      () =>
        applyReconciliationWithReport({
          confirmedByAdmin: true,
          categories: ['battery'],
          reportId: report.reportId,
          expectedSnapshotVersion: report.snapshotVersion,
          requireSnapshotMatch: true,
        }),
      (err: any) =>
        err instanceof ReconciliationRollbackError &&
        err.statusCode === 500 &&
        err.criticalIntegrityError === true &&
        err.failedSteps.some((s: string) => /hash mismatches/i.test(s))
    );

    // B) Rollback write itself fails
    __setReconciliationAdaptersForTesting({
      failAuditPersist: () => new Error('Audit failed'),
      failLocalSave: (phase) => (phase === 'rollback' ? new Error('Rollback EIO') : null),
    });
    await assert.rejects(
      () =>
        applyReconciliationWithReport({
          confirmedByAdmin: true,
          categories: ['battery'],
          reportId: report.reportId,
          expectedSnapshotVersion: report.snapshotVersion,
          requireSnapshotMatch: true,
        }),
      (err: any) =>
        err instanceof ReconciliationRollbackError &&
        err.statusCode === 500 &&
        err.failedSteps.some((s: string) => /Rollback EIO/i.test(s))
    );
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 13. PostgreSQL nested helper transaction participation
// ---------------------------------------------------------------------------
test('P0-4.3 #13 [SIMULATED PG ADAPTER]: Every mutating query during bulk reconciliation + purge + audit + tombstones executes on the SAME transaction client', async () => {
  const ctx = setupIsolatedEnv();
  const serialRows = new Map<string, any>([
    ['BAT-PG-TX-KEEP', makeSerial({ serialNo: 'BAT-PG-TX-KEEP' })],
    ['AUTO-RCV-PG-TX-1', makeSerial({ serialNo: 'AUTO-RCV-PG-TX-1', autoGenerated: true })],
  ]);
  const stockRows = new Map<string, any>([
    ['20-12-2026', makeBatteryDayRecord({ stock: { '60x24_flat': 0 }, inStock: { '60x24_flat': 0 } })],
  ]);
  const txQueries: Array<{ sql: string; txActive: boolean }> = [];
  let outsidePoolCallsDuringTx = 0;
  let txCommitted = false;

  const client = {
    query: async (sql: string, params: any[] = []) => {
      const q = sql.trim().replace(/\s+/g, ' ');
      if (/^COMMIT/i.test(q)) {
        txCommitted = true;
        return { rows: [], rowCount: 0 };
      }
      if (/^(BEGIN|ROLLBACK|SAVEPOINT|RELEASE SAVEPOINT|SELECT pg_advisory_xact_lock)/i.test(q)) {
        return { rows: [], rowCount: 0 };
      }
      if (/SELECT 1 FROM public\.reconciliation_correction_audits/i.test(q)) return { rows: [], rowCount: 0 };
      if (/INSERT INTO public\.reconciliation_correction_audits/i.test(q)) return { rows: [], rowCount: 1 };
      if (/INSERT INTO sync_tombstones/i.test(q)) return { rows: [{ id: 1, cursor_ts: new Date().toISOString() }], rowCount: 1 };
      if (/DELETE FROM battery_serials/i.test(q)) {
        const list: string[] = Array.isArray(params[0]) ? params[0] : params[0] ? [String(params[0])] : [];
        const deletedRows: Array<{ serial_no: string }> = [];
        for (const sn of list) {
          if (serialRows.delete(sn)) deletedRows.push({ serial_no: sn });
        }
        return { rows: deletedRows, rowCount: deletedRows.length };
      }
      if (/SELECT .* FROM battery_serials/i.test(q)) {
        return {
          rows: Array.from(serialRows.entries()).map(([serial_no, data]) => ({ serial_no, data: clone(data) })),
          rowCount: serialRows.size,
        };
      }
      if (/SELECT .* FROM stock_records/i.test(q)) {
        return {
          rows: Array.from(stockRows.entries()).map(([date, data]) => ({ date, data: clone(data) })),
          rowCount: stockRows.size,
        };
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => {},
  };

  try {
    __setDbAdaptersForTesting({
      pgPool: {
        query: async (sql: string, params?: any[]) => {
          if (!txCommitted) outsidePoolCallsDuringTx++;
          return client.query(sql, params);
        },
        connect: async () => client,
      } as any,
      isPostgresConnected: true,
      supabaseClient: null,
      isSupabaseReady: false,
    });

    const report = await generateReconciliationReport({ categories: ['battery'] });
    outsidePoolCallsDuringTx = 0;
    txCommitted = false;
    __setReconciliationAdaptersForTesting({
      onPgQuery: (sql, txActive) => txQueries.push({ sql: sql.trim().replace(/\s+/g, ' '), txActive }),
    });

    const res = await applyReconciliationWithReport({
      confirmedByAdmin: true,
      categories: ['battery'],
      purgeSerialLess: true,
      allowDestructivePurge: true,
      confirmationText: 'DELETE',
      reportId: report.reportId,
      expectedSnapshotVersion: report.snapshotVersion,
      requireSnapshotMatch: true,
    });

    assert.ok(res.correctionAuditId);
    assert.equal(txCommitted, true);
    assert.equal(outsidePoolCallsDuringTx, 0, 'No query during bulk apply transaction should bypass the transaction client');
    assert.ok(txQueries.length > 0 && txQueries.every((q) => q.txActive));
    assert.ok(txQueries.some((q) => /DELETE FROM battery_serials/i.test(q.sql)));
    assert.ok(txQueries.some((q) => /INSERT INTO public\.reconciliation_correction_audits/i.test(q.sql)));
    assert.ok(txQueries.some((q) => /INSERT INTO sync_tombstones/i.test(q.sql)));
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 14. PostgreSQL rollback after tombstone failure + aborted-tx loud failure
// ---------------------------------------------------------------------------
test('P0-4.3 #14 [SIMULATED PG ADAPTER]: Tombstone failure rolls back synthetic purge + audit atomically and never deletes active serials', async () => {
  const ctx = setupIsolatedEnv();
  const serialRows = new Map<string, any>([
    ['BAT-PG-TOMB', makeSerial({ serialNo: 'BAT-PG-TOMB' })],
    ['AUTO-RCV-PG-TOMB', makeSerial({ serialNo: 'AUTO-RCV-PG-TOMB', autoGenerated: true })],
  ]);
  const stockRows = new Map<string, any>([['20-12-2026', makeBatteryDayRecord()]]);
  const initialSerials = clone(Array.from(serialRows.entries()));
  let txSnapshot: any[] | null = null;
  const auditRows: any[] = [];
  const txEvents: string[] = [];

  const client = {
    query: async (sql: string, params: any[] = []) => {
      const q = sql.trim().replace(/\s+/g, ' ');
      if (/^BEGIN/i.test(q)) {
        txEvents.push('BEGIN');
        txSnapshot = clone(Array.from(serialRows.entries()));
        return { rows: [], rowCount: 0 };
      }
      if (/^COMMIT/i.test(q)) {
        txEvents.push('COMMIT');
        txSnapshot = null;
        return { rows: [], rowCount: 0 };
      }
      if (/^ROLLBACK TO SAVEPOINT/i.test(q)) {
        return { rows: [], rowCount: 0 };
      }
      if (/^ROLLBACK/i.test(q)) {
        txEvents.push('ROLLBACK');
        if (txSnapshot) {
          serialRows.clear();
          for (const [k, v] of txSnapshot) serialRows.set(k, v);
          txSnapshot = null;
        }
        auditRows.length = 0;
        return { rows: [], rowCount: 0 };
      }
      if (/SAVEPOINT|RELEASE SAVEPOINT|pg_advisory_xact_lock/i.test(q)) return { rows: [], rowCount: 0 };
      if (/SELECT 1 FROM public\.reconciliation_correction_audits/i.test(q)) return { rows: [], rowCount: 0 };
      if (/INSERT INTO public\.reconciliation_correction_audits/i.test(q)) {
        auditRows.push({ id: params[0] });
        return { rows: [], rowCount: 1 };
      }
      if (/INSERT INTO sync_tombstones/i.test(q)) {
        const e: any = new Error('Simulated tombstone insert failure in PG');
        e.code = '53300';
        throw e;
      }
      if (/DELETE FROM battery_serials/i.test(q)) {
        const list: string[] = Array.isArray(params[0]) ? params[0] : params[0] ? [String(params[0])] : [];
        const deletedRows: Array<{ serial_no: string }> = [];
        for (const sn of list) {
          if (serialRows.delete(sn)) deletedRows.push({ serial_no: sn });
        }
        return { rows: deletedRows, rowCount: deletedRows.length };
      }
      if (/SELECT .* FROM battery_serials/i.test(q)) {
        return {
          rows: Array.from(serialRows.entries()).map(([serial_no, data]) => ({ serial_no, data: clone(data) })),
          rowCount: serialRows.size,
        };
      }
      if (/SELECT .* FROM stock_records/i.test(q)) {
        return {
          rows: Array.from(stockRows.entries()).map(([date, data]) => ({ date, data: clone(data) })),
          rowCount: stockRows.size,
        };
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => {},
  };

  try {
    __setDbAdaptersForTesting({
      pgPool: { query: client.query, connect: async () => client } as any,
      isPostgresConnected: true,
      supabaseClient: null,
      isSupabaseReady: false,
    });

    // Also verify recordSyncTombstone throws strictly when called directly with strictErrors
    await assert.rejects(() => recordSyncTombstone('serial', 'BAT-PG-TOMB', 'chandravadni_naka', 'battery', { strictErrors: true }));

    const report = await generateReconciliationReport({ categories: ['battery'] });
    txEvents.length = 0;

    await assert.rejects(() =>
      applyReconciliationWithReport({
        confirmedByAdmin: true,
        categories: ['battery'],
        purgeSerialLess: true,
        allowDestructivePurge: true,
        confirmationText: 'DELETE',
        reportId: report.reportId,
        expectedSnapshotVersion: report.snapshotVersion,
        requireSnapshotMatch: true,
      })
    );

    assert.deepEqual(Array.from(serialRows.entries()), initialSerials);
    assert.equal(auditRows.length, 0);
    assert.ok(txEvents.includes('ROLLBACK'));
    assert.equal(txEvents.includes('COMMIT'), false);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 15. Supabase RPC transaction rollback across serial & stock failures
// ---------------------------------------------------------------------------
test('P0-4.3 #15 [SIMULATED SUPABASE RPC]: Failure during serial update, stock update, or missing RPC leaves all tables untouched', async () => {
  const ctx = setupIsolatedEnv();
  const initialSerials = {
    'BAT-RPC-UPD': makeSerial({
      serialNo: 'BAT-RPC-UPD',
      status: 'in_stock',
      history: [
        { id: 'e1', timestamp: '2026-12-20T10:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'inward', branchId: 'chandravadni_naka' },
        { id: 'e2', timestamp: '2026-12-21T10:00:00.000Z', date: '21-12-2026', type: 'out', cause: 'sale', branchId: 'chandravadni_naka' },
      ],
    }),
  };
  const initialStock = {
    '21-12-2026': makeBatteryDayRecord({
      date: '21-12-2026',
      stock: { '60x24_flat': 0 },
      inStock: { '60x24_flat': 4 },
      hasManualOpeningOverride: true,
    }),
  };

  for (const mode of ['serial_update', 'stock_upsert', 'missing_rpc'] as const) {
    const sb = createSimulatedSupabaseWithAtomicRpc({
      initialBatterySerials: initialSerials,
      initialStockRecords: initialStock,
      failRpcAt: mode,
    });
    try {
      __setDbAdaptersForTesting({ pgPool: null, isPostgresConnected: false, supabaseClient: sb.client, isSupabaseReady: true });
      const report = await generateReconciliationReport({ categories: ['battery'] });
      await assert.rejects(
        () =>
          applyReconciliationWithReport({
            confirmedByAdmin: true,
            categories: ['battery'],
            purgeSerialLess: mode === 'stock_upsert',
            ...(mode === 'stock_upsert'
              ? { allowDestructivePurge: true, confirmationText: 'DELETE' }
              : {}),
            reportId: report.reportId,
            expectedSnapshotVersion: report.snapshotVersion,
            requireSnapshotMatch: true,
          }),
        (err: any) => err instanceof ReconciliationAuditError && err.statusCode === 503
      );
      assert.deepEqual(Object.fromEntries(sb.serialStore.entries()), initialSerials);
      assert.deepEqual(Object.fromEntries(sb.stockStore.entries()), initialStock);
      assert.equal(sb.auditStore.length, 0);
      assert.equal(sb.tombstoneStore.length, 0);
    } finally {
      __setReconciliationAdaptersForTesting({}, { clearReportCache: true });
    }
  }
  ctx.cleanup();
});

// ---------------------------------------------------------------------------
// 16. Backup scheduling only after confirmed commit
// ---------------------------------------------------------------------------
test('P0-4.3 #16: Backup scheduling fires ZERO times on failed transactions and ONCE after confirmed commit', async () => {
  const ctx = setupIsolatedEnv({
    serials: { 'BAT-BKP-1': makeSerial({ serialNo: 'BAT-BKP-1' }) },
    records: { '20-12-2026': makeBatteryDayRecord() },
  });
  const backupCalls: string[] = [];

  try {
    // A) Failed local JSON apply -> 0 backup schedules
    const reportFail = await generateReconciliationReport({ categories: ['battery'] });
    __setReconciliationAdaptersForTesting({
      failAuditPersist: () => new Error('Forced audit failure'),
      onBackupScheduled: (r) => backupCalls.push(r),
    });
    await assert.rejects(() =>
      applyReconciliationWithReport({
        confirmedByAdmin: true,
        categories: ['battery'],
        reportId: reportFail.reportId,
        expectedSnapshotVersion: reportFail.snapshotVersion,
        requireSnapshotMatch: true,
      })
    );
    assert.equal(backupCalls.length, 0);

    // B) Failed Supabase RPC -> 0 backup schedules
    const sbFail = createSimulatedSupabaseWithAtomicRpc({
      initialBatterySerials: {
        'BAT-BKP-SB': makeSerial({ serialNo: 'BAT-BKP-SB' }),
        'AUTO-RCV-BKP-1': makeSerial({ serialNo: 'AUTO-RCV-BKP-1', autoGenerated: true }),
      },
      initialStockRecords: { '20-12-2026': makeBatteryDayRecord() },
      failRpcAt: 'audit_insert',
    });
    __setDbAdaptersForTesting({ pgPool: null, isPostgresConnected: false, supabaseClient: sbFail.client, isSupabaseReady: true });
    __setReconciliationAdaptersForTesting({ onBackupScheduled: (r) => backupCalls.push(r) });
    const sbFailRpt = await generateReconciliationReport({ categories: ['battery'] });
    await assert.rejects(() =>
      applyReconciliationWithReport({
        confirmedByAdmin: true,
        categories: ['battery'],
        purgeSerialLess: true,
        allowDestructivePurge: true,
        confirmationText: 'DELETE',
        reportId: sbFailRpt.reportId,
        expectedSnapshotVersion: sbFailRpt.snapshotVersion,
        requireSnapshotMatch: true,
      })
    );
    assert.equal(backupCalls.length, 0);

    // C) Successful Supabase RPC commit -> EXACTLY 1 backup schedule
    sbFail.state.failRpcAt = null;
    await applyReconciliationWithReport({
      confirmedByAdmin: true,
      categories: ['battery'],
      purgeSerialLess: true,
      allowDestructivePurge: true,
      confirmationText: 'DELETE',
      reportId: sbFailRpt.reportId,
      expectedSnapshotVersion: sbFailRpt.snapshotVersion,
      requireSnapshotMatch: true,
    });
    assert.equal(backupCalls.length, 1);
    assert.match(backupCalls[0], /^reconcileSerials:1$/);
    assert.ok(sbFail.serialStore.has('BAT-BKP-SB'));
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 17. Concurrent insertion into a missing stock_records row between validation & mutation
// ---------------------------------------------------------------------------
test('P0-4.3 #17 [SIMULATED SUPABASE RPC]: Concurrent insert into missing stock_records row between validation and mutation fails 409 without overwriting it', async () => {
  const ctx = setupIsolatedEnv();
  const competingStockRow = makeBatteryDayRecord({
    date: '25-12-2026',
    stock: { '60x24_flat': 7 },
    remarks: 'Competing branch insert during RPC window',
  });
  const origSerial = makeSerial({ serialNo: 'BAT-CI-SR-1' });
  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialBatterySerials: { 'BAT-CI-SR-1': origSerial },
    initialStockRecords: { '20-12-2026': makeBatteryDayRecord() },
    onBetweenValidationAndMutation: (_payload, stores) => {
      // Competing writer (e.g. Supabase REST writer bypassing advisory lock) inserts missing row
      stores.stockStore.set('25-12-2026', clone(competingStockRow));
    },
  });

  try {
    __setDbAdaptersForTesting({ pgPool: null, isPostgresConnected: false, supabaseClient: sb.client, isSupabaseReady: true });
    __setReconciliationAdaptersForTesting({
      beforeRpcApply: (payload: any) => {
        payload.stockRecordUpserts.push({
          date: '25-12-2026',
          expectedExists: false,
          expectedData: null,
          data: makeBatteryDayRecord({ date: '25-12-2026', stock: { '60x24_flat': 0 } }),
        });
      },
    });
    const report = await generateReconciliationReport({ categories: ['battery'] });
    await assert.rejects(
      () =>
        applyReconciliationWithReport({
          confirmedByAdmin: true,
          categories: ['battery'],
          reportId: report.reportId,
          expectedSnapshotVersion: report.snapshotVersion,
          requireSnapshotMatch: true,
        }),
      (err: any) =>
        err instanceof ReconciliationStaleReportError &&
        err.statusCode === 409 &&
        /competing writer inserted/i.test(err.message)
    );
    // Competing insert must be preserved verbatim; RPC must roll back ALL preceding serial deletes!
    assert.deepEqual(sb.stockStore.get('25-12-2026'), competingStockRow);
    assert.deepEqual(sb.serialStore.get('BAT-CI-SR-1'), origSerial);
    assert.equal(sb.auditStore.length, 0);
    assert.equal(sb.tombstoneStore.length, 0);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 18. Concurrent insertion into a missing battery_metadata row between validation & mutation
// ---------------------------------------------------------------------------
test('P0-4.3 #18 [SIMULATED SUPABASE RPC]: Concurrent insert into missing battery_metadata key between validation and mutation fails 409 without overwriting it', async () => {
  const ctx = setupIsolatedEnv();
  const competingMeta = { 'CHG-COMP-1': makeSerial({ serialNo: 'CHG-COMP-1', modelId: 'chg_60v', modelName: '60V Charger' }) };
  const origSerial = makeSerial({ serialNo: 'BAT-CI-MD-1' });
  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialBatterySerials: { 'BAT-CI-MD-1': origSerial },
    initialStockRecords: { '20-12-2026': makeBatteryDayRecord() },
    onBetweenValidationAndMutation: (_payload, stores) => {
      // Competing writer inserts a previously missing metadata key right before step 4
      stores.metaStore.set('charger_serials', clone(competingMeta));
    },
  });

  try {
    __setDbAdaptersForTesting({ pgPool: null, isPostgresConnected: false, supabaseClient: sb.client, isSupabaseReady: true });
    __setReconciliationAdaptersForTesting({
      beforeRpcApply: (payload: any) => {
        payload.metadataUpserts.push({
          key: 'charger_serials',
          expectedExists: false,
          expectedData: null,
          data: {},
        });
      },
    });
    const report = await generateReconciliationReport({ categories: ['battery'] });
    await assert.rejects(
      () =>
        applyReconciliationWithReport({
          confirmedByAdmin: true,
          categories: ['battery'],
          reportId: report.reportId,
          expectedSnapshotVersion: report.snapshotVersion,
          requireSnapshotMatch: true,
        }),
      (err: any) =>
        err instanceof ReconciliationStaleReportError &&
        err.statusCode === 409 &&
        /competing writer inserted/i.test(err.message)
    );
    assert.deepEqual(sb.metaStore.get('charger_serials'), competingMeta);
    assert.deepEqual(sb.serialStore.get('BAT-CI-MD-1'), origSerial);
    assert.equal(sb.auditStore.length, 0);
    assert.equal(sb.tombstoneStore.length, 0);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 19. Concurrent update of an existing stock_records row between validation & mutation
// ---------------------------------------------------------------------------
test('P0-4.3 #19 [SIMULATED SUPABASE RPC]: Concurrent update to existing stock_records row between validation and mutation fails 409 and rolls back', async () => {
  const ctx = setupIsolatedEnv();
  const origSerial = makeSerial({ serialNo: 'BAT-CU-SR-1' });
  const initialStockRow = makeBatteryDayRecord({
    date: '21-12-2026',
    stock: { '60x24_flat': 0 },
    inStock: { '60x24_flat': 4 },
    hasManualOpeningOverride: true,
  });
  let newerStockRow: any = null;

  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialBatterySerials: { 'BAT-CU-SR-1': origSerial },
    initialStockRecords: { '21-12-2026': initialStockRow },
    onBetweenValidationAndMutation: (_payload, stores) => {
      newerStockRow = { ...stores.stockStore.get('21-12-2026'), inStock: { '60x24_flat': 9 }, remarks: 'Updated between check and write' };
      stores.stockStore.set('21-12-2026', clone(newerStockRow));
    },
  });

  try {
    __setDbAdaptersForTesting({ pgPool: null, isPostgresConnected: false, supabaseClient: sb.client, isSupabaseReady: true });
    const report = await generateReconciliationReport({ categories: ['battery'] });
    await assert.rejects(
      () =>
        applyReconciliationWithReport({
          confirmedByAdmin: true,
          categories: ['battery'],
          purgeSerialLess: true,
          allowDestructivePurge: true,
          confirmationText: 'DELETE',
          reportId: report.reportId,
          expectedSnapshotVersion: report.snapshotVersion,
          requireSnapshotMatch: true,
        }),
      (err: any) => err instanceof ReconciliationStaleReportError && err.statusCode === 409
    );
    assert.ok(newerStockRow);
    assert.deepEqual(sb.stockStore.get('21-12-2026'), newerStockRow);
    assert.deepEqual(sb.serialStore.get('BAT-CU-SR-1'), origSerial);
    assert.equal(sb.auditStore.length, 0);
    assert.equal(sb.tombstoneStore.length, 0);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 20. Concurrent update of an existing battery_metadata row between validation & mutation
// ---------------------------------------------------------------------------
test('P0-4.3 #20 [SIMULATED SUPABASE RPC]: Concurrent update to existing battery_metadata row between validation and mutation fails 409 and rolls back', async () => {
  const ctx = setupIsolatedEnv();
  const initialChargerSerials = {
    'CHG-CU-MD-1': makeSerial({
      serialNo: 'CHG-CU-MD-1',
      modelId: 'chg_60v',
      modelName: '60V Charger',
      status: 'in_stock',
      history: [
        { id: 'h1', timestamp: '2026-12-20T10:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'inward', branchId: 'chandravadni_naka' },
        { id: 'h2', timestamp: '2026-12-21T10:00:00.000Z', date: '21-12-2026', type: 'out', cause: 'sale', branchId: 'chandravadni_naka' },
      ],
    }),
  };
  let newerChargerSerials: any = null;

  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialMetadata: {
      charger_serials: initialChargerSerials,
      charger_ledgers: {
        '20-12-2026': makeBatteryDayRecord({
          stock: { chg_60v: 0 },
          inStock: { chg_60v: 0 },
          outStock: { chg_60v: 0 },
        }),
      },
    },
    onBetweenValidationAndMutation: (_payload, stores) => {
      newerChargerSerials = {
        ...clone(stores.metaStore.get('charger_serials')),
        'CHG-CONC-ADD': makeSerial({ serialNo: 'CHG-CONC-ADD', modelId: 'chg_60v', modelName: '60V Charger' }),
      };
      stores.metaStore.set('charger_serials', clone(newerChargerSerials));
    },
  });

  try {
    __setDbAdaptersForTesting({ pgPool: null, isPostgresConnected: false, supabaseClient: sb.client, isSupabaseReady: true });
    const report = await generateReconciliationReport({ categories: ['charger'] });
    await assert.rejects(
      () =>
        applyReconciliationWithReport({
          confirmedByAdmin: true,
          categories: ['charger'],
          reportId: report.reportId,
          expectedSnapshotVersion: report.snapshotVersion,
          requireSnapshotMatch: true,
        }),
      (err: any) => err instanceof ReconciliationStaleReportError && err.statusCode === 409
    );
    assert.ok(newerChargerSerials);
    assert.deepEqual(sb.metaStore.get('charger_serials'), newerChargerSerials);
    assert.equal(sb.auditStore.length, 0);
    assert.equal(sb.tombstoneStore.length, 0);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 21. Concurrent local JSON inventory mutation (shared file mutex!)
// ---------------------------------------------------------------------------
test('P0-4.3 #21 [LOCAL JSON]: Concurrent saveSerialWithStatus and saveRecordWithStatus serialize cleanly with applyReconciliationWithReport', async () => {
  const ctx = setupIsolatedEnv({
    serials: {
      'BAT-LOC-CONC-KEEP': makeSerial({ serialNo: 'BAT-LOC-CONC-KEEP' }),
      'BAT-LOC-CONC-DRIFT': makeSerial({
        serialNo: 'BAT-LOC-CONC-DRIFT',
        status: 'in_stock',
        history: [
          { id: 'h1', timestamp: '2026-12-20T10:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'inward', branchId: 'chandravadni_naka' },
          { id: 'h2', timestamp: '2026-12-21T10:00:00.000Z', date: '21-12-2026', type: 'out', cause: 'sale', branchId: 'chandravadni_naka' },
        ],
      }),
    },
    records: {
      '20-12-2026': makeBatteryDayRecord({ stock: { '60x24_flat': 0 } }),
    },
  });

  try {
    const report = await generateReconciliationReport({ categories: ['battery'] });
    const newSerial = makeSerial({
      serialNo: 'BAT-LOC-CONC-NEW',
      modelId: '60x24_flat',
      inwardDate: '24-12-2026',
      history: [
        { id: 'e_new_loc', timestamp: '2026-12-24T10:00:00.000Z', date: '24-12-2026', type: 'in', cause: 'inward', branchId: 'chandravadni_naka' },
      ],
    });
    const newRecord = makeBatteryDayRecord({
      date: '24-12-2026',
      stock: { '60x24_flat': 1 },
      inStock: { '60x24_flat': 1 },
    });

    const [reconRes, serRes, recRes] = await Promise.all([
      applyReconciliationWithReport({
        confirmedByAdmin: true,
        categories: ['battery'],
        reportId: report.reportId,
        expectedSnapshotVersion: report.snapshotVersion,
        requireSnapshotMatch: true,
      }),
      saveSerialWithStatus(newSerial as any),
      saveRecordWithStatus(newRecord as any),
    ]);

    assert.ok(reconRes.correctionAuditId);
    assert.equal(serRes.item.serialNo, 'BAT-LOC-CONC-NEW');
    assert.equal(recRes.record.date, '24-12-2026');

    const finalState = ctx.readFileJson();
    assert.ok(finalState.serials['BAT-LOC-CONC-KEEP'], 'Active serial must NEVER be auto-deleted');
    assert.equal(finalState.serials['BAT-LOC-CONC-DRIFT'].status, 'dispatched', 'Status drift should be safely healed');
    assert.ok(finalState.serials['BAT-LOC-CONC-NEW'], 'Concurrent serial save must NOT be lost');
    assert.ok(finalState.records['24-12-2026'], 'Concurrent record save must NOT be lost');
    assert.equal(finalState.reconciliationCorrectionAudits.length, 1);
    assert.equal(finalState.syncTombstones.length, 0);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 22. Local rollback while another operation is waiting for the shared lock
// ---------------------------------------------------------------------------
test('P0-4.3 #22 [LOCAL JSON]: Waiting writer sees restored pre-mutation snapshot after local rollback and is NEVER overwritten', async () => {
  const ctx = setupIsolatedEnv({
    serials: {
      'BAT-LOC-WAIT-EXCESS': makeSerial({ serialNo: 'BAT-LOC-WAIT-EXCESS' }),
    },
    records: {
      '20-12-2026': makeBatteryDayRecord({ stock: { '60x24_flat': 0 } }),
    },
  });

  try {
    const report = await generateReconciliationReport({ categories: ['battery'] });
    // Cause reconciliation to fail AFTER reconcile mutates disk, triggering verified rollback
    __setReconciliationAdaptersForTesting({
      failAuditPersist: () => new Error('Forced audit failure while writer waits'),
    });

    const waitingSerial = makeSerial({
      serialNo: 'BAT-LOC-WAITING-NEW',
      modelId: '60x24_flat',
      inwardDate: '26-12-2026',
    });

    const reconPromise = applyReconciliationWithReport({
      confirmedByAdmin: true,
      categories: ['battery'],
      reportId: report.reportId,
      expectedSnapshotVersion: report.snapshotVersion,
      requireSnapshotMatch: true,
    });
    const waitingPromise = saveSerialWithStatus(waitingSerial as any);

    await assert.rejects(() => reconPromise, (err: any) => err instanceof ReconciliationAuditError);
    const saved = await waitingPromise;
    assert.equal(saved.item.serialNo, 'BAT-LOC-WAITING-NEW');

    const finalState = ctx.readFileJson();
    // Original excess serial MUST be restored by rollback; waiting writer's serial MUST survive!
    assert.ok(finalState.serials['BAT-LOC-WAIT-EXCESS'], 'Rolled-back serial must remain intact');
    assert.ok(finalState.serials['BAT-LOC-WAITING-NEW'], 'Waiting writer serial must NOT be wiped by rollback');
    assert.equal(finalState.reconciliationCorrectionAudits.length, 0);
    assert.equal(finalState.syncTombstones.length, 0);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 23. Failed local rollback verification throws 500 and releases lock cleanly
// ---------------------------------------------------------------------------
test('P0-4.3 #23 [LOCAL JSON]: Failed local rollback verification throws ReconciliationRollbackError (500, criticalIntegrityError) and releases shared lock', async () => {
  const ctx = setupIsolatedEnv({
    serials: {
      'BAT-LOC-RBFAIL-1': makeSerial({ serialNo: 'BAT-LOC-RBFAIL-1' }),
    },
    records: {
      '20-12-2026': makeBatteryDayRecord({ stock: { '60x24_flat': 0 } }),
    },
  });

  try {
    const report = await generateReconciliationReport({ categories: ['battery'] });
    __setReconciliationAdaptersForTesting({
      failAuditPersist: () => new Error('Audit write failure'),
      corruptLocalRollbackReadBack: true,
    });

    const reconPromise = applyReconciliationWithReport({
      confirmedByAdmin: true,
      categories: ['battery'],
      reportId: report.reportId,
      expectedSnapshotVersion: report.snapshotVersion,
      requireSnapshotMatch: true,
    });
    const followUpPromise = saveRecordWithStatus(
      makeBatteryDayRecord({ date: '27-12-2026', stock: { '60x24_flat': 2 } }) as any
    );

    await assert.rejects(
      () => reconPromise,
      (err: any) =>
        err instanceof ReconciliationRollbackError &&
        err.statusCode === 500 &&
        err.criticalIntegrityError === true &&
        err.failedSteps.some((s: string) => /hash mismatches/i.test(s))
    );

    // Ensure the shared local JSON mutex was released (no deadlock)
    const saved = await followUpPromise;
    assert.equal(saved.record.date, '27-12-2026');
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 24. Duplicate correction under concurrent submission (Local JSON + Supabase RPC)
// ---------------------------------------------------------------------------
test('P0-4.3 #24 [LOCAL JSON & SIMULATED SUPABASE RPC]: Duplicate correction under concurrent submission commits once and rejects duplicate with 409', async () => {
  // A) Local JSON parallel duplicate submission
  const localCtx = setupIsolatedEnv({
    serials: {
      'BAT-DUPC-LOC': makeSerial({
        serialNo: 'BAT-DUPC-LOC',
        status: 'in_stock',
        history: [
          { id: 'h1', timestamp: '2026-12-20T10:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'inward', branchId: 'chandravadni_naka' },
          { id: 'h2', timestamp: '2026-12-21T10:00:00.000Z', date: '21-12-2026', type: 'out', cause: 'sale', branchId: 'chandravadni_naka' },
        ],
      }),
    },
    records: { '20-12-2026': makeBatteryDayRecord() },
  });
  try {
    const rpt = await generateReconciliationReport({ categories: ['battery'] });
    const [l1, l2] = await Promise.allSettled([
      applyReconciliationWithReport({
        confirmedByAdmin: true,
        categories: ['battery'],
        reportId: rpt.reportId,
        expectedSnapshotVersion: rpt.snapshotVersion,
        requireSnapshotMatch: true,
      }),
      applyReconciliationWithReport({
        confirmedByAdmin: true,
        categories: ['battery'],
        reportId: rpt.reportId,
        expectedSnapshotVersion: rpt.snapshotVersion,
        requireSnapshotMatch: true,
      }),
    ]);
    const ok = [l1, l2].filter((r) => r.status === 'fulfilled');
    const rej = [l1, l2].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    assert.equal(ok.length, 1);
    assert.equal(rej.length, 1);
    assert.ok(
      rej[0].reason instanceof ReconciliationConflictError ||
        rej[0].reason instanceof ReconciliationStaleReportError
    );
    assert.equal(rej[0].reason.statusCode, 409);
    const localState = localCtx.readFileJson();
    assert.equal(localState.reconciliationCorrectionAudits.length, 1);
    assert.equal(localState.syncTombstones.length, 0);
    assert.equal(localState.serials['BAT-DUPC-LOC'].status, 'dispatched');
  } finally {
    localCtx.cleanup();
  }

  // B) Simulated Supabase RPC parallel duplicate submission (distinct correctionIds, same report/discrepancy)
  const sbCtx = setupIsolatedEnv();
  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialBatterySerials: {
      'BAT-DUPC-SB': makeSerial({
        serialNo: 'BAT-DUPC-SB',
        status: 'in_stock',
        history: [
          { id: 'h1', timestamp: '2026-12-20T10:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'inward', branchId: 'chandravadni_naka' },
          { id: 'h2', timestamp: '2026-12-21T10:00:00.000Z', date: '21-12-2026', type: 'out', cause: 'sale', branchId: 'chandravadni_naka' },
        ],
      }),
    },
    initialStockRecords: { '20-12-2026': makeBatteryDayRecord() },
  });
  try {
    __setDbAdaptersForTesting({ pgPool: null, isPostgresConnected: false, supabaseClient: sb.client, isSupabaseReady: true });
    const rpt = await generateReconciliationReport({ categories: ['battery'] });
    const [s1, s2] = await Promise.allSettled([
      applyReconciliationWithReport({
        confirmedByAdmin: true,
        categories: ['battery'],
        reportId: rpt.reportId,
        expectedSnapshotVersion: rpt.snapshotVersion,
        requireSnapshotMatch: true,
      }),
      applyReconciliationWithReport({
        confirmedByAdmin: true,
        categories: ['battery'],
        reportId: rpt.reportId,
        expectedSnapshotVersion: rpt.snapshotVersion,
        requireSnapshotMatch: true,
      }),
    ]);
    const ok = [s1, s2].filter((r) => r.status === 'fulfilled');
    const rej = [s1, s2].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    assert.equal(ok.length, 1);
    assert.equal(rej.length, 1);
    assert.ok(
      rej[0].reason instanceof ReconciliationConflictError ||
        rej[0].reason instanceof ReconciliationStaleReportError
    );
    assert.equal(rej[0].reason.statusCode, 409);
    assert.equal(sb.auditStore.length, 1);
    assert.equal(sb.tombstoneStore.length, 0);
    assert.equal(sb.serialStore.get('BAT-DUPC-SB').status, 'dispatched');
  } finally {
    sbCtx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 25. Stale Supabase REST stock writer after successful reconciliation
// ---------------------------------------------------------------------------
test('P0-4.3 #25 [SIMULATED SUPABASE RPC]: Stale REST saveRecordWithStatus after committed reconciliation is rejected with 409 without overwriting reconciled stock', async () => {
  const ctx = setupIsolatedEnv();
  const initialRecord = makeBatteryDayRecord({
    date: '21-12-2026',
    stock: { '60x24_flat': 0 },
    inStock: { '60x24_flat': 5 },
    hasManualOpeningOverride: true,
  });
  let reconciledRecordSnapshot: any = null;

  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialStockRecords: { '21-12-2026': initialRecord },
  });

  try {
    __setDbAdaptersForTesting({ pgPool: null, isPostgresConnected: false, supabaseClient: sb.client, isSupabaseReady: true });
    const report = await generateReconciliationReport({ categories: ['battery'] });
    let reconCommitted = false;

    __setReconciliationAdaptersForTesting({
      beforeRestWrite: async ({ table, key }) => {
        if (reconCommitted || table !== 'stock_records') return;
        reconCommitted = true;
        await applyReconciliationWithReport({
          confirmedByAdmin: true,
          categories: ['battery'],
          purgeSerialLess: true,
          allowDestructivePurge: true,
          confirmationText: 'DELETE',
          reportId: report.reportId,
          expectedSnapshotVersion: report.snapshotVersion,
          requireSnapshotMatch: true,
        });
        reconciledRecordSnapshot = clone(sb.stockStore.get(key));
      },
    });

    await assert.rejects(
      () =>
        saveRecordWithStatus({
          ...clone(initialRecord),
          notes: 'Stale REST write from outdated snapshot',
        } as any),
      (err: any) => err instanceof ConcurrentWriteConflictError && err.statusCode === 409
    );
    assert.equal(reconCommitted, true);
    assert.ok(reconciledRecordSnapshot);
    assert.deepEqual(sb.stockStore.get('21-12-2026'), reconciledRecordSnapshot);
    assert.notEqual(sb.stockStore.get('21-12-2026').notes, 'Stale REST write from outdated snapshot');
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 26. Stale Supabase REST serial writer after successful reconciliation
// ---------------------------------------------------------------------------
test('P0-4.3 #26 [SIMULATED SUPABASE RPC]: Stale REST saveSerialWithStatus after committed reconciliation is rejected with 409 without overwriting healed serial', async () => {
  const ctx = setupIsolatedEnv();
  const origSerial = makeSerial({
    serialNo: 'BAT-STALE-SER-1',
    status: 'in_stock',
    history: [
      { id: 'h1', timestamp: '2026-12-20T10:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'inward', branchId: 'chandravadni_naka' },
      { id: 'h2', timestamp: '2026-12-21T10:00:00.000Z', date: '21-12-2026', type: 'out', cause: 'sale', branchId: 'chandravadni_naka' },
    ],
  });
  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialBatterySerials: { 'BAT-STALE-SER-1': origSerial },
    initialStockRecords: { '20-12-2026': makeBatteryDayRecord({ stock: { '60x24_flat': 0 } }) },
  });

  try {
    __setDbAdaptersForTesting({ pgPool: null, isPostgresConnected: false, supabaseClient: sb.client, isSupabaseReady: true });
    const report = await generateReconciliationReport({ categories: ['battery'] });
    let reconCommitted = false;

    __setReconciliationAdaptersForTesting({
      beforeRestWrite: async ({ table }) => {
        if (reconCommitted || table !== 'battery_serials') return;
        reconCommitted = true;
        await applyReconciliationWithReport({
          confirmedByAdmin: true,
          categories: ['battery'],
          reportId: report.reportId,
          expectedSnapshotVersion: report.snapshotVersion,
          requireSnapshotMatch: true,
        });
      },
    });

    await assert.rejects(
      () =>
        saveSerialWithStatus({
          ...clone(origSerial),
          remarks: 'Stale serial edit after status healing by reconciliation',
        } as any),
      (err: any) => err instanceof ConcurrentWriteConflictError && err.statusCode === 409
    );
    assert.equal(reconCommitted, true);
    assert.equal(sb.serialStore.get('BAT-STALE-SER-1')?.status, 'dispatched', 'Healed serial status must NOT be overwritten');
    assert.equal(sb.auditStore.length, 1);
    assert.equal(sb.tombstoneStore.length, 0);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 27. Stale Supabase REST metadata writer after successful reconciliation
// ---------------------------------------------------------------------------
test('P0-4.3 #27 [SIMULATED SUPABASE RPC]: Stale REST charger metadata writer after committed reconciliation is rejected with 409 without overwriting reconciled metadata', async () => {
  const ctx = setupIsolatedEnv();
  const initialChargerSerials = {
    'CHG-STALE-DRIFT': makeSerial({
      serialNo: 'CHG-STALE-DRIFT',
      modelId: 'chg_60v',
      modelName: '60V Charger',
      status: 'in_stock',
      history: [
        { id: 'h1', timestamp: '2026-12-20T10:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'inward', branchId: 'chandravadni_naka' },
        { id: 'h2', timestamp: '2026-12-21T10:00:00.000Z', date: '21-12-2026', type: 'out', cause: 'sale', branchId: 'chandravadni_naka' },
      ],
    }),
  };
  let reconciledMetaSnapshot: any = null;

  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialMetadata: {
      charger_serials: initialChargerSerials,
      charger_ledgers: {
        '20-12-2026': makeBatteryDayRecord({
          stock: { chg_60v: 0 },
          inStock: { chg_60v: 0 },
          outStock: { chg_60v: 0 },
        }),
      },
    },
  });

  try {
    __setDbAdaptersForTesting({ pgPool: null, isPostgresConnected: false, supabaseClient: sb.client, isSupabaseReady: true });
    const report = await generateReconciliationReport({ categories: ['charger'] });
    let reconCommitted = false;

    __setReconciliationAdaptersForTesting({
      beforeRestWrite: async ({ table, key }) => {
        if (reconCommitted || table !== 'battery_metadata' || key !== 'charger_serials') return;
        reconCommitted = true;
        await applyReconciliationWithReport({
          confirmedByAdmin: true,
          categories: ['charger'],
          reportId: report.reportId,
          expectedSnapshotVersion: report.snapshotVersion,
          requireSnapshotMatch: true,
        });
        reconciledMetaSnapshot = clone(sb.metaStore.get('charger_serials'));
      },
    });

    await assert.rejects(
      () =>
        saveChargerSerialWithStatus(
          makeSerial({
            serialNo: 'CHG-STALE-NEW',
            modelId: 'chg_60v',
            modelName: '60V Charger',
          }) as any
        ),
      (err: any) => err instanceof ConcurrentWriteConflictError && err.statusCode === 409
    );
    assert.equal(reconCommitted, true);
    assert.ok(reconciledMetaSnapshot);
    assert.deepEqual(sb.metaStore.get('charger_serials'), reconciledMetaSnapshot);
    assert.equal(sb.metaStore.get('charger_serials')?.['CHG-STALE-DRIFT']?.status, 'dispatched');
    assert.equal(Boolean(sb.metaStore.get('charger_serials')?.['CHG-STALE-NEW']), false);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 28. PostgreSQL aborted transaction cannot return success WITHOUT throwOnAbort
// ---------------------------------------------------------------------------
test('P0-4.3 #28 [SIMULATED PG ADAPTER]: Aborted PG transaction (including failed nested savepoint rollback) ALWAYS throws without throwOnAbort', async () => {
  const ctx = setupIsolatedEnv();
  const txEvents: string[] = [];
  let released = false;
  const rootDbError = Object.assign(new Error('Forced PG query abort inside tx'), { code: '23505' });

  const client = {
    query: async (sql: string) => {
      const q = sql.trim().replace(/\s+/g, ' ');
      txEvents.push(q);
      if (/^ROLLBACK TO SAVEPOINT/i.test(q)) {
        throw new Error('Savepoint rollback failed (25P02 simulated)');
      }
      if (/INSERT INTO bad_table/i.test(q)) {
        throw rootDbError;
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => {
      released = true;
    },
  };

  try {
    __setDbAdaptersForTesting({
      pgPool: { query: client.query, connect: async () => client } as any,
      isPostgresConnected: true,
      supabaseClient: null,
      isSupabaseReady: false,
    });

    // A) Direct query error swallowed inside callback (NO throwOnAbort option)
    await assert.rejects(
      () =>
        __runWithDbKeyLockForTesting('test:abort_no_opt', async () => {
          try {
            await __pgQueryForTesting('INSERT INTO bad_table VALUES (1)');
          } catch {
            // Caller accidentally swallows query failure — transaction is still aborted!
          }
          return { falseSuccess: true };
        }),
      (err: any) =>
        err instanceof PgTxAbortedError &&
        err.transactionRolledBack === true &&
        err.cause === rootDbError &&
        /Forced PG query abort/i.test(err.message)
    );
    assert.equal(released, true);
    assert.ok(txEvents.some((e) => /^ROLLBACK$/i.test(e)));
    assert.equal(txEvents.some((e) => /^COMMIT$/i.test(e)), false);

    // B) Nested savepoint rollback failure swallowed inside outer callback
    txEvents.length = 0;
    released = false;
    await assert.rejects(
      () =>
        __runWithDbKeyLockForTesting('test:abort_sp_fail', async () => {
          try {
            await __withPgSavepointForTesting(async () => {
              await __pgQueryForTesting('INSERT INTO bad_table VALUES (2)');
            });
          } catch {
            // Caller swallows failed savepoint error — ctx.aborted MUST remain true!
          }
          return { falseSuccess: true };
        }),
      (err: any) => err instanceof PgTxAbortedError && err.transactionRolledBack === true
    );
    assert.equal(released, true);
    assert.ok(txEvents.some((e) => /^ROLLBACK$/i.test(e)));
    assert.equal(txEvents.some((e) => /^COMMIT$/i.test(e)), false);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 29. PostgreSQL aborted transaction cannot return success WITH throwOnAbort
// ---------------------------------------------------------------------------
test('P0-4.3 #29 [SIMULATED PG ADAPTER]: Aborted PG transaction ALWAYS throws PgTxAbortedError with throwOnAbort=true and preserves original cause', async () => {
  const ctx = setupIsolatedEnv();
  const txEvents: string[] = [];
  let released = false;
  const rootDbError = Object.assign(new Error('Simulated PG serialization failure'), { code: '40001' });

  const client = {
    query: async (sql: string) => {
      const q = sql.trim().replace(/\s+/g, ' ');
      txEvents.push(q);
      if (/UPDATE stock_records/i.test(q)) {
        throw rootDbError;
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => {
      released = true;
    },
  };

  try {
    __setDbAdaptersForTesting({
      pgPool: { query: client.query, connect: async () => client } as any,
      isPostgresConnected: true,
      supabaseClient: null,
      isSupabaseReady: false,
    });

    await assert.rejects(
      () =>
        __runWithDbKeyLockForTesting(
          'test:abort_with_opt',
          async () => {
            try {
              await __pgQueryForTesting('UPDATE stock_records SET data = $1', ['{}']);
            } catch {
              // Swallowed error should still fail outer transaction!
            }
            return { falseSuccess: true };
          },
          { throwOnAbort: true }
        ),
      (err: any) =>
        err instanceof PgTxAbortedError &&
        err.cause === rootDbError &&
        /Simulated PG serialization failure/i.test(err.message)
    );
    assert.equal(released, true);
    assert.ok(txEvents.some((e) => /^ROLLBACK$/i.test(e)));
    assert.equal(txEvents.some((e) => /^COMMIT$/i.test(e)), false);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 30. Deferred tombstones and other effects are discarded following PG rollback
// ---------------------------------------------------------------------------
test('P0-4.3 #30 [SIMULATED PG ADAPTER]: Deferred tombstones are discarded on PG transaction rollback even when inner error is swallowed', async () => {
  const ctx = setupIsolatedEnv();
  const txEvents: string[] = [];
  let released = false;
  const tombstoneKey = 'BAT-DEFERRED-ROLLBACK-30';

  const client = {
    query: async (sql: string) => {
      const q = sql.trim().replace(/\s+/g, ' ');
      txEvents.push(q);
      if (/INSERT INTO sync_tombstones/i.test(q)) {
        return { rows: [{ id: 99, cursor_ts: new Date().toISOString() }], rowCount: 1 };
      }
      if (/INSERT INTO fail_after_tombstone/i.test(q)) {
        throw Object.assign(new Error('Failure after tombstone staging'), { code: '53300' });
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => {
      released = true;
    },
  };

  try {
    __setDbAdaptersForTesting({
      pgPool: { query: client.query, connect: async () => client } as any,
      isPostgresConnected: true,
      supabaseClient: null,
      isSupabaseReady: false,
    });

    const beforeTombstones = __getMemoryTombstonesForTesting();
    assert.equal(beforeTombstones.some((t) => t.entityKey === tombstoneKey), false);

    await assert.rejects(
      () =>
        __runWithDbKeyLockForTesting('test:discard_tombstones', async () => {
          // Stage a deferred tombstone inside the PG transaction
          await recordSyncTombstone('serial', tombstoneKey, 'chandravadni_naka', 'battery');
          try {
            await __pgQueryForTesting('INSERT INTO fail_after_tombstone VALUES (1)');
          } catch {
            // Swallow failure — rollback MUST still discard the staged tombstone!
          }
          return { falseSuccess: true };
        }),
      (err: any) => err instanceof PgTxAbortedError
    );

    const afterTombstones = __getMemoryTombstonesForTesting();
    assert.equal(afterTombstones.some((t) => t.entityKey === tombstoneKey), false);
    assert.equal(released, true);
    assert.ok(txEvents.some((e) => /^ROLLBACK$/i.test(e)));
    assert.equal(txEvents.some((e) => /^COMMIT$/i.test(e)), false);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 31. Individual reconciliation correction versus concurrent serial update
// ---------------------------------------------------------------------------
test('P0-4.3 #31 [SIMULATED SUPABASE RPC]: Individual reconciliation correction versus concurrent serial update raises 409 conflict', async () => {
  const original = makeSerial({
    serialNo: 'BAT-IND-31',
    status: 'in_stock',
    history: [
      { id: 'e1', timestamp: '2026-12-20T10:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'inward', branchId: 'chandravadni_naka' },
      { id: 'e2', timestamp: '2026-12-21T10:00:00.000Z', date: '21-12-2026', type: 'out', cause: 'sale', branchId: 'chandravadni_naka' },
    ],
  });
  const ctx = setupIsolatedEnv();
  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialBatterySerials: { 'BAT-IND-31': original },
    initialStockRecords: {
      '20-12-2026': makeBatteryDayRecord({ stock: { '60x24_flat': 1 }, inStock: { '60x24_flat': 1 } }),
      '21-12-2026': makeBatteryDayRecord({ date: '21-12-2026', stock: { '60x24_flat': 0 }, outStock: { '60x24_flat': 1 } }),
    },
  });

  try {
    __setDbAdaptersForTesting({
      pgPool: null,
      isPostgresConnected: false,
      supabaseClient: sb.client,
      isSupabaseReady: true,
    });

    const report = await generateReconciliationReport({ categories: ['battery'] });
    const discrepancy = report.discrepancies.find((d) => d.serialNo === 'BAT-IND-31');
    assert.ok(discrepancy);

    const competing = { ...original, status: 'dispatched', outwardPartner: 'CompetingInstance' };
    __setReconciliationAdaptersForTesting({
      beforeRpcApply: async () => {
        sb.serialStore.set('BAT-IND-31', competing);
      },
    });

    await assert.rejects(
      () =>
        approveAndApplyReconciliationCorrection({
          reportId: report.reportId!,
          discrepancyId: discrepancy.id,
          action: discrepancy.proposedCorrection!.action,
          expectedRecordVersion: discrepancy.recordVersion!,
          confirmedByAdmin: true,
          adminUserId: 'admin',
        }),
      (err: any) => err instanceof ConcurrentWriteConflictError && err.statusCode === 409
    );
    assert.equal(sb.serialStore.get('BAT-IND-31').outwardPartner, 'CompetingInstance');
    assert.equal(sb.auditStore.length, 0);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 32. Individual reconciliation correction versus concurrent metadata update
// ---------------------------------------------------------------------------
test('P0-4.3 #32 [SIMULATED SUPABASE RPC]: Individual reconciliation correction versus concurrent metadata update raises 409 conflict', async () => {
  const chargerOrig = makeSerial({
    serialNo: 'CHG-32',
    modelId: '48v_chg',
    modelName: '48V Charger',
    status: 'dispatched',
    history: [
      { id: 'c1', timestamp: '2026-12-20T10:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'inward', branchId: 'chandravadni_naka' },
    ],
  });
  const ctx = setupIsolatedEnv();
  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialMetadata: {
      charger_serials: { 'CHG-32': chargerOrig },
      charger_ledgers: {
        'chandravadni_naka::20-12-2026': makeBatteryDayRecord({ stock: { '48v_chg': 1 }, inStock: { '48v_chg': 1 } }),
      },
    },
  });

  try {
    __setDbAdaptersForTesting({
      pgPool: null,
      isPostgresConnected: false,
      supabaseClient: sb.client,
      isSupabaseReady: true,
    });

    const report = await generateReconciliationReport({ categories: ['charger'] });
    const discrepancy = report.discrepancies.find((d) => d.serialNo === 'CHG-32' && d.actionability === 'correctable');
    assert.ok(discrepancy);

    // Competing metadata update after report validation, right before RPC runs
    __setReconciliationAdaptersForTesting({
      beforeRpcApply: async () => {
        sb.metaStore.set('charger_serials', {
          'CHG-32': { ...chargerOrig, notes: 'Updated concurrently before RPC' },
          'CHG-OTHER': makeSerial({ serialNo: 'CHG-OTHER', modelId: '48v_chg', modelName: '48V Charger' }),
        });
      },
    });

    await assert.rejects(
      () =>
        approveAndApplyReconciliationCorrection({
          reportId: report.reportId!,
          discrepancyId: discrepancy.id,
          action: discrepancy.proposedCorrection!.action,
          expectedRecordVersion: discrepancy.recordVersion!,
          confirmedByAdmin: true,
          adminUserId: 'admin',
        }),
      (err: any) => err instanceof ConcurrentWriteConflictError && err.statusCode === 409
    );
    assert.ok(sb.metaStore.get('charger_serials')['CHG-OTHER']);
    assert.equal(sb.metaStore.get('charger_serials')['CHG-32'].notes, 'Updated concurrently before RPC');
    assert.equal(sb.auditStore.length, 0);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 33. Restoration cannot overwrite a newer serial record / backup sync & restore isolation
// ---------------------------------------------------------------------------
test('P0-4.3 #33 [SIMULATED RESTORE + CONCURRENCY]: Atomic full restoration enforces maintenance lock & backup sync cannot overwrite newer serial', async () => {
  const ctx = setupIsolatedEnv();
  const newerSerial = makeSerial({
    serialNo: 'BAT-33',
    status: 'dispatched',
    outwardDate: '25-12-2026',
    history: [
      { id: 'e1', timestamp: '2026-12-20T10:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'inward', branchId: 'chandravadni_naka' },
      { id: 'e2', timestamp: '2026-12-25T10:00:00.000Z', date: '25-12-2026', type: 'out', cause: 'sale', branchId: 'chandravadni_naka' },
    ],
  });
  const staleSerialFromClient = makeSerial({
    serialNo: 'BAT-33',
    status: 'in_stock',
    inwardDate: '20-12-2026',
  });
  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialBatterySerials: { 'BAT-33': newerSerial },
    initialStockRecords: { '25-12-2026': makeBatteryDayRecord({ date: '25-12-2026', stock: { '60x24_flat': 0 } }) },
  });

  try {
    __setDbAdaptersForTesting({
      pgPool: null,
      isPostgresConnected: false,
      supabaseClient: sb.client,
      isSupabaseReady: true,
    });

    // Older serial uploaded via backupPermanentCodebase must NOT overwrite newer server serial
    const bkpRes = await backupPermanentCodebase(undefined, { 'BAT-33': staleSerialFromClient as any });
    assert.equal(bkpRes.success, true);
    assert.equal(sb.serialStore.get('BAT-33').status, 'dispatched');
    assert.equal(sb.rpcHistory.length, 0);

    // Full snapshot restore atomically updates stock + serials + metadata with count verification and maintenance lock
    let concurrentWriteErr: any = null;
    const sbWithHook = createSimulatedSupabaseWithAtomicRpc({
      initialBatterySerials: { 'BAT-33': newerSerial },
      initialStockRecords: { '25-12-2026': makeBatteryDayRecord({ date: '25-12-2026' }) },
      onBeforeMaintenanceRpc: async () => {
        try {
          await saveSerialWithStatus(makeSerial({ serialNo: 'BAT-33-RACE' }) as any);
        } catch (err) {
          concurrentWriteErr = err;
        }
      },
    });
    __setDbAdaptersForTesting({
      pgPool: null,
      isPostgresConnected: false,
      supabaseClient: sbWithHook.client,
      isSupabaseReady: true,
    });
    __setRestoreAdaptersForTesting({
      uploadSafetyBackup: async () => ({
        success: true,
        cloudUrl: 'mock://safety',
        cloudinaryConfigured: false,
        uploadedToCloudinary: false,
        uploadedExcelToCloudinary: false,
        localBackupPath: '',
        timestamp: new Date().toISOString(),
      }),
      verifySafetyBackup: async () => ({
        verified: true,
        source: 'cloudinary',
        bytes: 1,
        sha256: 'mock',
      }),
    });

    const restoreRes = await restoreFullDatabaseSnapshot(
      {
        version: 1,
        app: 'battery-stock-register',
        state: {
          records: { '26-12-2026': makeBatteryDayRecord({ date: '26-12-2026', stock: { '60x24_flat': 2 } }) },
          serials: {
            'BAT-33-RESTORED': makeSerial({ serialNo: 'BAT-33-RESTORED' }),
          },
        },
      },
      { mode: 'replace' }
    );
    assert.equal(restoreRes.success, true);
    assert.equal(restoreRes.verifiedCounts?.records, 1);
    assert.equal(restoreRes.verifiedCounts?.serials, 1);
    assert.ok(concurrentWriteErr instanceof ConcurrentWriteConflictError && concurrentWriteErr.statusCode === 409);
    assert.equal(sbWithHook.serialStore.has('BAT-33-RACE'), false);
    assert.ok(sbWithHook.serialStore.has('BAT-33-RESTORED'));
  } finally {
    __setRestoreAdaptersForTesting({});
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 34. Factory reset cannot race with an inventory writer
// ---------------------------------------------------------------------------
test('P0-4.3 #34 [SIMULATED MAINTENANCE LOCK]: Overlapping inventory & reconciliation writers fail fast with 409 when factoryResetAllData holds exclusive maintenance lock', async () => {
  const original = makeSerial({
    serialNo: 'BAT-MAINT-34',
    status: 'in_stock',
    history: [
      { id: 'e1', timestamp: '2026-12-20T10:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'inward', branchId: 'chandravadni_naka' },
      { id: 'e2', timestamp: '2026-12-21T10:00:00.000Z', date: '21-12-2026', type: 'out', cause: 'sale', branchId: 'chandravadni_naka' },
    ],
  });
  const ctx = setupIsolatedEnv();
  let racingRecordErr: any = null;
  let racingSerialErr: any = null;

  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialBatterySerials: { 'BAT-MAINT-34': original },
    initialStockRecords: {
      '20-12-2026': makeBatteryDayRecord({ stock: { '60x24_flat': 1 }, inStock: { '60x24_flat': 1 } }),
      '21-12-2026': makeBatteryDayRecord({ date: '21-12-2026', stock: { '60x24_flat': 0 }, outStock: { '60x24_flat': 1 } }),
    },
    onBeforeMaintenanceRpc: async () => {
      try {
        await saveRecordWithStatus(
          makeBatteryDayRecord({ date: '22-12-2026', stock: { '60x24_flat': 3 } }) as any
        );
      } catch (err) {
        racingRecordErr = err;
      }
      try {
        await saveSerialWithStatus(makeSerial({ serialNo: 'BAT-RACING-34' }) as any);
      } catch (err) {
        racingSerialErr = err;
      }
    },
  });

  try {
    __setDbAdaptersForTesting({
      pgPool: null,
      isPostgresConnected: false,
      supabaseClient: sb.client,
      isSupabaseReady: true,
    });
    const resetRes = await factoryResetAllData({ confirmed: true, confirmationPhrase: 'RESET ALL' });
    assert.equal(resetRes.success, true);
    assert.ok(racingRecordErr instanceof ConcurrentWriteConflictError && racingRecordErr.statusCode === 409);
    assert.ok(racingSerialErr instanceof ConcurrentWriteConflictError && racingSerialErr.statusCode === 409);
    assert.equal(sb.serialStore.has('BAT-RACING-34'), false);
    assert.equal(sb.stockStore.has('22-12-2026'), false);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 35. Branch reset cannot overwrite concurrent branch inventory
// ---------------------------------------------------------------------------
test('P0-4.3 #35 [SIMULATED BRANCH RESET]: factoryResetBranchData preserves other branches and rejects overlapping branch writes with 409', async () => {
  const ctx = setupIsolatedEnv();
  const chargerLedgers = {
    'chandravadni_naka::20-12-2026': makeBatteryDayRecord({ branchId: 'chandravadni_naka' }),
    'gwalior_branch::20-12-2026': makeBatteryDayRecord({ branchId: 'gwalior_branch', stock: { '48v_chg': 4 } }),
  };
  const gwaliorBat = makeSerial({ serialNo: 'BAT-GWL-35', branchId: 'gwalior_branch' });
  const chnBat = makeSerial({ serialNo: 'BAT-CHN-35', branchId: 'chandravadni_naka' });
  const transfers = [
    { id: 'tr-chn', category: 'battery', fromBranchId: 'chandravadni_naka', toBranchId: 'gwalior_branch' },
    { id: 'tr-other', category: 'battery', fromBranchId: 'gwalior_branch', toBranchId: 'morena_branch' },
  ];
  let racingErr: any = null;

  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialStockRecords: {
      'chandravadni_naka::20-12-2026': makeBatteryDayRecord({ branchId: 'chandravadni_naka', stock: { '60x24_flat': 1 } }),
      'gwalior_branch::20-12-2026': makeBatteryDayRecord({ branchId: 'gwalior_branch', stock: { '60x24_flat': 7 } }),
    },
    initialBatterySerials: {
      'BAT-CHN-35': chnBat,
      'BAT-GWL-35': gwaliorBat,
    },
    initialMetadata: {
      charger_ledgers: chargerLedgers,
      branch_transfers: transfers,
    },
    onBeforeMaintenanceRpc: async () => {
      try {
        await saveRecordWithStatus(
          makeBatteryDayRecord({ branchId: 'gwalior_branch', date: '21-12-2026', stock: { '60x24_flat': 9 } }) as any
        );
      } catch (err) {
        racingErr = err;
      }
    },
  });

  try {
    __setDbAdaptersForTesting({
      pgPool: null,
      isPostgresConnected: false,
      supabaseClient: sb.client,
      isSupabaseReady: true,
    });

    const res = await factoryResetBranchData('chandravadni_naka', { confirmed: true, confirmationPhrase: 'RESET BRANCH' });
    assert.equal(res.success, true);
    assert.equal(res.branchId, 'chandravadni_naka');
    // Overlapping writer failed safely with 409
    assert.ok(racingErr instanceof ConcurrentWriteConflictError && racingErr.statusCode === 409);
    // Unaffected branch data strictly preserved
    assert.equal(sb.stockStore.get('gwalior_branch::20-12-2026')?.stock?.['60x24_flat'], 7);
    assert.equal(sb.serialStore.has('BAT-GWL-35'), true);
    assert.equal(sb.serialStore.has('BAT-CHN-35'), false);
    assert.equal(sb.metaStore.get('charger_ledgers')['gwalior_branch::20-12-2026']?.stock?.['48v_chg'], 4);
    assert.deepEqual(
      sb.metaStore.get('branch_transfers').map((t: any) => t.id),
      ['tr-other']
    );
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 36. Category reset cannot overwrite concurrent inventory
// ---------------------------------------------------------------------------
test('P0-4.3 #36 [SIMULATED CATEGORY RESET]: factoryResetCategoryData preserves other category data and rejects overlapping category writes with 409', async () => {
  const ctx = setupIsolatedEnv();
  const transfers = [
    { id: 't-bat', category: 'battery', fromBranchId: 'chandravadni_naka', toBranchId: 'gwalior_branch' },
    { id: 't-chg', category: 'charger', fromBranchId: 'chandravadni_naka', toBranchId: 'gwalior_branch' },
  ];
  const chgSerial = makeSerial({ serialNo: 'CHG-KEEP-36', modelId: '48v_chg' });
  let racingErr: any = null;

  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialStockRecords: {
      'chandravadni_naka::20-12-2026': makeBatteryDayRecord({ stock: { '60x24_flat': 5 } }),
    },
    initialBatterySerials: {
      'BAT-OLD-36': makeSerial({ serialNo: 'BAT-OLD-36' }),
    },
    initialMetadata: {
      branch_transfers: transfers,
      charger_serials: { 'CHG-KEEP-36': chgSerial },
    },
    onBeforeMaintenanceRpc: async () => {
      try {
        await saveChargerSerialWithStatus(makeSerial({ serialNo: 'CHG-RACE-36', modelId: '48v_chg' }) as any);
      } catch (err) {
        racingErr = err;
      }
    },
  });

  try {
    __setDbAdaptersForTesting({
      pgPool: null,
      isPostgresConnected: false,
      supabaseClient: sb.client,
      isSupabaseReady: true,
    });

    const res = await factoryResetCategoryData('battery', { confirmed: true, confirmationPhrase: 'RESET CATEGORY' });
    assert.equal(res.success, true);
    assert.equal(res.category, 'battery');
    assert.ok(racingErr instanceof ConcurrentWriteConflictError && racingErr.statusCode === 409);
    // Battery serials cleared, charger serials & charger transfers strictly preserved
    assert.equal(sb.serialStore.size, 0);
    assert.equal(sb.metaStore.get('charger_serials')['CHG-KEEP-36']?.serialNo, 'CHG-KEEP-36');
    assert.equal(sb.metaStore.get('charger_serials')['CHG-RACE-36'], undefined);
    assert.deepEqual(
      sb.metaStore.get('branch_transfers').map((t: any) => t.id),
      ['t-chg']
    );
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 37. Failed full backup restoration leaves all original tables unchanged
// ---------------------------------------------------------------------------
test('P0-4.3 #37 [SIMULATED RESTORE FAILURE]: Failed restoreFullDatabaseSnapshot rolls back stock, serials, and metadata across ALL tables', async () => {
  const ctx = setupIsolatedEnv();
  const origStock = makeBatteryDayRecord({ date: '20-12-2026', stock: { '60x24_flat': 4 } });
  const origSerial = makeSerial({ serialNo: 'BAT-37', status: 'in_stock' });
  const origChargers = { 'CHG-37': makeSerial({ serialNo: 'CHG-37', modelId: '48v_chg' }) };
  const origTransfers = [{ id: 'tr-37', category: 'battery', fromBranchId: 'chandravadni_naka', toBranchId: 'gwalior_branch' }];

  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialStockRecords: { '20-12-2026': origStock },
    initialBatterySerials: { 'BAT-37': origSerial },
    initialMetadata: {
      charger_serials: origChargers,
      branch_transfers: origTransfers,
    },
    failRestoreRpcAt: 'metadata_write',
  });

  try {
    __setDbAdaptersForTesting({
      pgPool: null,
      isPostgresConnected: false,
      supabaseClient: sb.client,
      isSupabaseReady: true,
    });
    __setRestoreAdaptersForTesting({
      uploadSafetyBackup: async () => ({
        success: true,
        cloudUrl: 'mock://safety',
        cloudinaryConfigured: false,
        uploadedToCloudinary: false,
        uploadedExcelToCloudinary: false,
        localBackupPath: '',
        timestamp: new Date().toISOString(),
      }),
      verifySafetyBackup: async () => ({
        verified: true,
        source: 'cloudinary',
        bytes: 1,
        sha256: 'mock',
      }),
    });

    await assert.rejects(
      () =>
        restoreFullDatabaseSnapshot(
          {
            version: 1,
            app: 'battery-stock-register',
            state: {
              records: { '25-12-2026': makeBatteryDayRecord({ date: '25-12-2026', stock: { '60x24_flat': 9 } }) },
              serials: { 'BAT-NEW-37': makeSerial({ serialNo: 'BAT-NEW-37' }) },
              chargerSerials: { 'CHG-NEW-37': makeSerial({ serialNo: 'CHG-NEW-37', modelId: '48v_chg' }) },
              branchTransfers: [],
            },
          },
          { mode: 'replace' }
        ),
      (err: any) => (err?.statusCode === 503 || err instanceof Error)
    );

    // Every table MUST match pre-restore baseline identically
    assert.deepEqual(Array.from(sb.stockStore.keys()), ['20-12-2026']);
    assert.equal(sb.stockStore.get('20-12-2026').stock['60x24_flat'], 4);
    assert.deepEqual(Array.from(sb.serialStore.keys()), ['BAT-37']);
    assert.deepEqual(sb.metaStore.get('charger_serials'), origChargers);
    assert.deepEqual(sb.metaStore.get('branch_transfers'), origTransfers);
  } finally {
    __setRestoreAdaptersForTesting({});
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 38. Concurrent writer during backup restoration is rejected or safely serialized
// ---------------------------------------------------------------------------
test('P0-4.3 #38 [SIMULATED RESTORE CONCURRENCY]: Maintenance lock rejects overlapping stock & serial writers during restoreFullDatabaseSnapshot with 409', async () => {
  const ctx = setupIsolatedEnv();
  let stockWriteErr: any = null;
  let serialWriteErr: any = null;

  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialStockRecords: { '20-12-2026': makeBatteryDayRecord({ stock: { '60x24_flat': 1 } }) },
    initialBatterySerials: { 'BAT-ORIG-38': makeSerial({ serialNo: 'BAT-ORIG-38' }) },
    onBeforeMaintenanceRpc: async () => {
      try {
        await saveRecordWithStatus(
          makeBatteryDayRecord({ date: '21-12-2026', stock: { '60x24_flat': 5 } }) as any
        );
      } catch (err) {
        stockWriteErr = err;
      }
      try {
        await saveSerialWithStatus(makeSerial({ serialNo: 'BAT-RACE-38' }) as any);
      } catch (err) {
        serialWriteErr = err;
      }
    },
  });

  try {
    __setDbAdaptersForTesting({
      pgPool: null,
      isPostgresConnected: false,
      supabaseClient: sb.client,
      isSupabaseReady: true,
    });
    __setRestoreAdaptersForTesting({
      uploadSafetyBackup: async () => ({
        success: true,
        cloudUrl: 'mock://safety',
        cloudinaryConfigured: false,
        uploadedToCloudinary: false,
        uploadedExcelToCloudinary: false,
        localBackupPath: '',
        timestamp: new Date().toISOString(),
      }),
      verifySafetyBackup: async () => ({
        verified: true,
        source: 'cloudinary',
        bytes: 1,
        sha256: 'mock',
      }),
    });

    const res = await restoreFullDatabaseSnapshot(
      {
        version: 1,
        app: 'battery-stock-register',
        state: {
          records: { '27-12-2026': makeBatteryDayRecord({ date: '27-12-2026', stock: { '60x24_flat': 2 } }) },
          serials: { 'BAT-REST-38': makeSerial({ serialNo: 'BAT-REST-38' }) },
        },
      },
      { mode: 'replace' }
    );
    assert.equal(res.success, true);
    assert.ok(stockWriteErr instanceof ConcurrentWriteConflictError && stockWriteErr.statusCode === 409);
    assert.ok(serialWriteErr instanceof ConcurrentWriteConflictError && serialWriteErr.statusCode === 409);
    assert.equal(sb.stockStore.has('21-12-2026'), false);
    assert.equal(sb.serialStore.has('BAT-RACE-38'), false);
    assert.ok(sb.serialStore.has('BAT-REST-38'));
  } finally {
    __setRestoreAdaptersForTesting({});
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 39. Failed individual correction rollback cannot overwrite newer data
// ---------------------------------------------------------------------------
test('P0-4.3 #39 [SIMULATED ROLLBACK ISOLATION]: Failed individual correction rollback checks post-mutation state against third newer state (battery & charger)', async () => {
  const ctx = setupIsolatedEnv();
  const original = makeSerial({ serialNo: 'BAT-39', status: 'in_stock' });
  const mutatedByReconcile = makeSerial({ serialNo: 'BAT-39', status: 'dispatched', outwardPartner: 'ReconcileStep' });
  const thirdNewerState = makeSerial({ serialNo: 'BAT-39', status: 'in_repair', outwardPartner: 'ThirdWriter' });

  const chgOrig = makeSerial({ serialNo: 'CHG-39', modelId: '48v_chg', status: 'in_stock' });
  const chgMutated = makeSerial({ serialNo: 'CHG-39', modelId: '48v_chg', status: 'dispatched' });
  const chgThirdNewer = { 'CHG-39': { ...chgMutated, status: 'in_repair' }, 'CHG-OTHER': makeSerial({ serialNo: 'CHG-OTHER', modelId: '48v_chg' }) };

  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialBatterySerials: { 'BAT-39': thirdNewerState },
    initialMetadata: { charger_serials: chgThirdNewer },
  });

  try {
    __setDbAdaptersForTesting({
      pgPool: null,
      isPostgresConnected: false,
      supabaseClient: sb.client,
      isSupabaseReady: true,
    });

    await assert.rejects(
      () =>
        restoreAndVerifySupabaseIndividualSerial({
          category: 'battery',
          targetKey: 'BAT-39',
          wasDelete: false,
          originalSerial: original as any,
          expectedPostMutationSerial: mutatedByReconcile as any,
          previousSerialsSnapshot: { 'BAT-39': original as any },
          auditRecord: { correctionId: 'c39', reportId: 'r39', discrepancyId: 'd39' } as any,
          auditErr: new Error('audit failed'),
        }),
      (err: any) => err instanceof ReconciliationRollbackError && err.failedSteps.some((s) => /concurrently modified/i.test(s))
    );
    assert.equal(sb.serialStore.get('BAT-39').outwardPartner, 'ThirdWriter');

    await assert.rejects(
      () =>
        restoreAndVerifySupabaseIndividualSerial({
          category: 'charger',
          targetKey: 'CHG-39',
          metaKey: 'charger_serials',
          wasDelete: false,
          originalSerial: chgOrig as any,
          expectedPostMutationSerial: chgMutated as any,
          previousSerialsSnapshot: { 'CHG-39': chgOrig as any },
          expectedPostMutationSnapshot: { 'CHG-39': chgMutated as any },
          auditRecord: { correctionId: 'c39b', reportId: 'r39b', discrepancyId: 'd39b' } as any,
          auditErr: new Error('audit failed'),
        }),
      (err: any) => err instanceof ReconciliationRollbackError && err.failedSteps.some((s) => /concurrently modified/i.test(s))
    );
    assert.ok(sb.metaStore.get('charger_serials')['CHG-OTHER']);
    assert.equal(sb.metaStore.get('charger_serials')['CHG-39'].status, 'in_repair');
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 40. All deferred audit/tombstone effects remain consistent after failed operations
// ---------------------------------------------------------------------------
test('P0-4.3 #40 [SIMULATED CONSISTENCY]: Failed individual AND bulk RPC operations leave inventory, audits, and tombstones untouched', async () => {
  const ctx = setupIsolatedEnv();
  const orphanBulk = makeSerial({ serialNo: 'BAT-CONSIST-40' });
  const synthBulk = makeSerial({ serialNo: 'AUTO-RCV-CONSIST-40', autoGenerated: true });
  const healInd = makeSerial({
    serialNo: 'BAT-IND-40',
    status: 'in_stock',
    history: [
      { id: 'h1', timestamp: '2026-12-20T10:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'inward', branchId: 'chandravadni_naka' },
      { id: 'h2', timestamp: '2026-12-21T10:00:00.000Z', date: '21-12-2026', type: 'out', cause: 'sale', branchId: 'chandravadni_naka' },
    ],
  });
  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialBatterySerials: {
      'BAT-CONSIST-40': orphanBulk,
      'AUTO-RCV-CONSIST-40': synthBulk,
      'BAT-IND-40': healInd,
    },
    initialStockRecords: {
      '20-12-2026': makeBatteryDayRecord({ stock: { '60x24_flat': 0 } }),
      '21-12-2026': makeBatteryDayRecord({ date: '21-12-2026', stock: { '60x24_flat': 0 } }),
    },
    failRpcAt: 'tombstone_first',
    failIndividualRpcAt: 'audit_insert',
  });

  try {
    __setDbAdaptersForTesting({
      pgPool: null,
      isPostgresConnected: false,
      supabaseClient: sb.client,
      isSupabaseReady: true,
    });
    const report = await generateReconciliationReport({ categories: ['battery'] });
    const indDisc = report.discrepancies.find((d) => d.serialNo === 'BAT-IND-40');
    assert.ok(indDisc);

    // Individual correction atomic RPC failure
    await assert.rejects(
      () =>
        approveAndApplyReconciliationCorrection({
          reportId: report.reportId!,
          discrepancyId: indDisc.id,
          action: indDisc.proposedCorrection!.action,
          expectedRecordVersion: indDisc.recordVersion!,
          confirmedByAdmin: true,
          adminUserId: 'admin',
        }),
      (err: any) => err instanceof ReconciliationAuditError
    );
    assert.equal(sb.serialStore.get('BAT-IND-40').status, 'in_stock');
    assert.equal(sb.auditStore.length, 0);
    assert.equal(sb.tombstoneStore.length, 0);

    // Bulk correction atomic RPC failure (tombstone failure during explicit synthetic purge)
    await assert.rejects(
      () =>
        applyReconciliationWithReport({
          confirmedByAdmin: true,
          categories: ['battery'],
          purgeSerialLess: true,
          allowDestructivePurge: true,
          confirmationText: 'DELETE',
          reportId: report.reportId,
          expectedSnapshotVersion: report.snapshotVersion,
          requireSnapshotMatch: true,
        }),
      (err: any) => err instanceof ReconciliationAuditError
    );
    assert.equal(sb.auditStore.length, 0);
    assert.equal(sb.tombstoneStore.length, 0);
    assert.equal(__getMemoryTombstonesForTesting().some((t) => t.entityKey === 'BAT-CONSIST-40'), false);
    assert.equal(__getMemoryTombstonesForTesting().some((t) => t.entityKey === 'AUTO-RCV-CONSIST-40'), false);
    assert.ok(sb.serialStore.has('BAT-CONSIST-40'));
    assert.ok(sb.serialStore.has('AUTO-RCV-CONSIST-40'));
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 41. reconcileZeroStockAndExcessSerialsServer uses conditional RPCs & rejects stale writes (409)
// ---------------------------------------------------------------------------
test('P0-4.3 #41 [SIMULATED RECONCILE-ZERO-STOCK]: Heals status drift via conditional RPCs, NEVER deletes active excess serials, and rejects stale writes with 409', async () => {
  const ctx = setupIsolatedEnv();
  const healBat = makeSerial({
    serialNo: 'BAT-HEAL-41',
    status: 'in_stock',
    history: [
      { id: 'h1', timestamp: '2026-12-20T10:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'inward', branchId: 'chandravadni_naka' },
      { id: 'h2', timestamp: '2026-12-21T10:00:00.000Z', date: '21-12-2026', type: 'out', cause: 'sale', branchId: 'chandravadni_naka' },
    ],
  });
  const excessBat = makeSerial({ serialNo: 'BAT-EXCESS-41', status: 'in_stock' });
  const excessChg = makeSerial({ serialNo: 'CHG-EXCESS-41', modelId: '48v_chg', status: 'in_stock' });

  // Case A: clean run heals status drift via conditional RPC and NEVER deletes active battery/charger serials
  const sbClean = createSimulatedSupabaseWithAtomicRpc({
    initialBatterySerials: {
      'BAT-HEAL-41': healBat,
      'BAT-EXCESS-41': excessBat,
    },
    initialStockRecords: {
      '21-12-2026': makeBatteryDayRecord({ date: '21-12-2026', stock: { '60x24_flat': 0 } }),
    },
    initialMetadata: {
      charger_serials: { 'CHG-EXCESS-41': excessChg },
      charger_ledgers: {
        'chandravadni_naka::21-12-2026': makeBatteryDayRecord({ date: '21-12-2026', stock: { '48v_chg': 0 } }),
      },
    },
  });

  try {
    __setDbAdaptersForTesting({
      pgPool: null,
      isPostgresConnected: false,
      supabaseClient: sbClean.client,
      isSupabaseReady: true,
    });
    const res = await reconcileZeroStockAndExcessSerialsServer({
      confirmedByAdmin: true,
      categories: ['battery', 'charger'],
      deferEffects: true,
    });
    assert.equal(res.removedCount, 0);
    assert.equal(sbClean.serialStore.get('BAT-HEAL-41').status, 'dispatched');
    assert.equal(sbClean.serialStore.has('BAT-EXCESS-41'), true);
    assert.ok(sbClean.metaStore.get('charger_serials')['CHG-EXCESS-41']);
    assert.equal(sbClean.directTableMutations.length, 0);
    assert.ok(sbClean.rpcHistory.some((r) => r.fnName === 'rpc_conditional_bulk_write_battery_serials'));
    assert.equal(sbClean.rpcHistory.some((r) => r.fnName === 'rpc_conditional_delete_battery_serial'), false);

    // Case B: concurrent serial modification during status-drift healing raises 409 without silent retry
    const sbRace = createSimulatedSupabaseWithAtomicRpc({
      initialBatterySerials: { 'BAT-HEAL-41': healBat },
      initialStockRecords: {
        '21-12-2026': makeBatteryDayRecord({ date: '21-12-2026', stock: { '60x24_flat': 0 } }),
      },
    });
    __setDbAdaptersForTesting({
      pgPool: null,
      isPostgresConnected: false,
      supabaseClient: sbRace.client,
      isSupabaseReady: true,
    });
    __setReconciliationAdaptersForTesting({
      beforeRestWrite: async () => {
        sbRace.serialStore.set('BAT-HEAL-41', { ...healBat, notes: 'Modified concurrently' });
      },
    });
    await assert.rejects(
      () => reconcileZeroStockAndExcessSerialsServer({ confirmedByAdmin: true, categories: ['battery'], deferEffects: true }),
      (err: any) => err instanceof ConcurrentWriteConflictError && err.statusCode === 409
    );
    assert.equal(sbRace.serialStore.get('BAT-HEAL-41').notes, 'Modified concurrently');
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 42. purgeSerialLessStockServer uses conditional RPCs across serials, ledgers & transfers (409 on race)
// ---------------------------------------------------------------------------
test('P0-4.3 #42 [SIMULATED PURGE-SERIAL-LESS]: Uses conditional RPCs for synthetic serials, ledgers, & transfers and rejects concurrent modification with 409', async () => {
  const ctx = setupIsolatedEnv();
  const synthBat = makeSerial({ serialNo: 'AUTO-RCV-001', autoGenerated: true });
  const unserialedRec = makeBatteryDayRecord({
    date: '20-12-2026',
    stock: { '60x24_flat': 0 },
    inStock: { '60x24_flat': 3 },
  });
  const pendingTransfers = [
    {
      id: 'tr-42',
      category: 'battery',
      fromBranchId: 'chandravadni_naka',
      toBranchId: 'gwalior_branch',
      items: [{ modelId: '60x24_flat', quantity: 1, received: false, serialNos: ['AUTO-RCV-999'], serialDetails: [] }],
    },
  ];

  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialBatterySerials: { 'AUTO-RCV-001': synthBat },
    initialStockRecords: { '20-12-2026': unserialedRec },
    initialMetadata: { branch_transfers: pendingTransfers },
  });

  try {
    __setDbAdaptersForTesting({
      pgPool: null,
      isPostgresConnected: false,
      supabaseClient: sb.client,
      isSupabaseReady: true,
    });
    const purgeRes = await purgeSerialLessStockServer({
      confirmedByAdmin: true,
      allowDestructivePurge: true,
      confirmationText: 'DELETE',
      categories: ['battery'],
      deferEffects: true,
    });
    assert.equal(purgeRes.removedSyntheticSerials.length, 1);
    assert.equal(purgeRes.purgedStockEntries.length, 1);
    assert.equal(purgeRes.cleanedTransferItems, 1);
    assert.equal(sb.directTableMutations.length, 0);
    assert.ok(sb.rpcHistory.some((r) => r.fnName === 'rpc_conditional_delete_battery_serial'));
    assert.ok(sb.rpcHistory.some((r) => r.fnName === 'rpc_conditional_write_stock_record'));
    assert.ok(sb.rpcHistory.some((r) => r.fnName === 'rpc_conditional_write_metadata'));

    // Concurrent ledger modification raises 409 without clobbering
    const sbRace = createSimulatedSupabaseWithAtomicRpc({
      initialStockRecords: { '20-12-2026': unserialedRec },
    });
    __setDbAdaptersForTesting({
      pgPool: null,
      isPostgresConnected: false,
      supabaseClient: sbRace.client,
      isSupabaseReady: true,
    });
    __setReconciliationAdaptersForTesting({
      beforeRestWrite: async ({ table, key }) => {
        if (table === 'stock_records' && key === '20-12-2026') {
          sbRace.stockStore.set(key, { ...unserialedRec, notes: 'Concurrent ledger write' });
        }
      },
    });
    await assert.rejects(
      () => purgeSerialLessStockServer({ confirmedByAdmin: true, allowDestructivePurge: true, confirmationText: 'DELETE', categories: ['battery'], deferEffects: true }),
      (err: any) => err instanceof ConcurrentWriteConflictError && err.statusCode === 409
    );
    assert.equal(sbRace.stockStore.get('20-12-2026').notes, 'Concurrent ledger write');
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 43. reconcileZeroStockAndExcessSerialsServer & purgeSerialLessStockServer enforce maintenance lock
// ---------------------------------------------------------------------------
test('P0-4.3 #43 [SIMULATED MAINTENANCE LOCK]: reconcileZeroStockAndExcessSerialsServer & purgeSerialLessStockServer reject 409 during active maintenance', async () => {
  const ctx = setupIsolatedEnv();
  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialBatterySerials: {
      'BAT-EXCESS-43': makeSerial({ serialNo: 'BAT-EXCESS-43' }),
      'BAT-DRIFT-43': makeSerial({
        serialNo: 'BAT-DRIFT-43',
        status: 'in_stock',
        history: [
          { id: 'h1', timestamp: '2026-12-20T10:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'inward', branchId: 'chandravadni_naka' },
          { id: 'h2', timestamp: '2026-12-21T10:00:00.000Z', date: '21-12-2026', type: 'out', cause: 'sale', branchId: 'chandravadni_naka' },
        ],
      }),
      'AUTO-RCV-43': makeSerial({ serialNo: 'AUTO-RCV-43', autoGenerated: true }),
    },
    initialStockRecords: {
      'chandravadni_naka::20-12-2026': makeBatteryDayRecord({ stock: { '60x24_flat': 0 } }),
    },
  });
  sb.state.maintenanceLockActive = true;

  try {
    __setDbAdaptersForTesting({
      pgPool: null,
      isPostgresConnected: false,
      supabaseClient: sb.client,
      isSupabaseReady: true,
    });
    await assert.rejects(
      () => reconcileZeroStockAndExcessSerialsServer({ confirmedByAdmin: true, categories: ['battery'], deferEffects: true }),
      (err: any) => err instanceof ConcurrentWriteConflictError && err.statusCode === 409
    );
    await assert.rejects(
      () => purgeSerialLessStockServer({ confirmedByAdmin: true, allowDestructivePurge: true, confirmationText: 'DELETE', categories: ['battery'], deferEffects: true }),
      (err: any) => err instanceof ConcurrentWriteConflictError && err.statusCode === 409
    );
    assert.ok(sb.serialStore.has('BAT-EXCESS-43'));
    assert.ok(sb.serialStore.has('AUTO-RCV-43'));
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 44. backupPermanentCodebase read-only fast path & conditional delta protection
// ---------------------------------------------------------------------------
test('P0-4.3 #44 [SIMULATED BACKUP SYNC]: backupPermanentCodebase skips DB writes on stale/equal data, uses conditional RPCs for newer deltas, and rejects 409 on race', async () => {
  const ctx = setupIsolatedEnv();
  const newerRec = makeBatteryDayRecord({
    date: '20-12-2026',
    lastModified: '2026-12-26T12:00:00.000Z',
    stock: { '60x24_flat': 8 },
  });
  const staleClientRec = makeBatteryDayRecord({
    date: '20-12-2026',
    lastModified: '2026-12-25T10:00:00.000Z',
    stock: { '60x24_flat': 1 },
  });
  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialStockRecords: { '20-12-2026': newerRec },
  });

  try {
    __setDbAdaptersForTesting({
      pgPool: null,
      isPostgresConnected: false,
      supabaseClient: sb.client,
      isSupabaseReady: true,
    });

    // Stale payload triggers read-only fast path: zero RPC calls, zero direct upserts, newer server stock preserved
    const staleRes = await backupPermanentCodebase({ '20-12-2026': staleClientRec as any }, undefined);
    assert.equal(staleRes.success, true);
    assert.equal(sb.rpcHistory.length, 0);
    assert.equal(sb.stockStore.get('20-12-2026').stock['60x24_flat'], 8);

    // Strictly newer delta uses conditional RPC and detects concurrent modification with 409
    const evenNewerRec = { ...newerRec, lastModified: '2026-12-27T12:00:00.000Z', stock: { '60x24_flat': 10 } };
    __setReconciliationAdaptersForTesting({
      beforeRestWrite: async ({ table, key }) => {
        if (table === 'stock_records' && key === '20-12-2026') {
          sb.stockStore.set(key, { ...newerRec, stock: { '60x24_flat': 99 } });
        }
      },
    });
    await assert.rejects(
      () => backupPermanentCodebase({ '20-12-2026': evenNewerRec as any }, undefined),
      (err: any) => err instanceof ConcurrentWriteConflictError && err.statusCode === 409
    );
    assert.equal(sb.directTableMutations.length, 0);
    assert.equal(sb.stockStore.get('20-12-2026').stock['60x24_flat'], 99);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 45. factoryReset* preserve HTTP 409 (ConcurrentWriteConflictError) vs HTTP 503 outage
// ---------------------------------------------------------------------------
test('P0-4.3 #45 [SIMULATED ERROR MAPPING]: factoryReset* preserve HTTP 409 on lock conflict across PG & Supabase while real outages still return HTTP 503', async () => {
  const ctx = setupIsolatedEnv();
  try {
    // 1. Supabase RPC lock conflict -> 409 ConcurrentWriteConflictError
    const sbConflict = createSimulatedSupabaseWithAtomicRpc({ failFactoryResetAt: 'maintenance_lock' });
    __setDbAdaptersForTesting({
      pgPool: null,
      isPostgresConnected: false,
      supabaseClient: sbConflict.client,
      isSupabaseReady: true,
    });
    for (const fn of [
      () => factoryResetAllData({ confirmed: true, confirmationPhrase: 'RESET ALL' }),
      () => factoryResetBranchData('chandravadni_naka', { confirmed: true, confirmationPhrase: 'RESET BRANCH' }),
      () => factoryResetCategoryData('battery', { confirmed: true, confirmationPhrase: 'RESET CATEGORY' }),
    ]) {
      await assert.rejects(fn, (err: any) => err instanceof ConcurrentWriteConflictError && err.statusCode === 409);
    }

    // 2. Supabase real infra outage -> 503 RemoteDbUnavailableError
    for (const fn of [
      () => factoryResetAllData({ confirmed: true, confirmationPhrase: 'RESET ALL' }),
      () => factoryResetBranchData('chandravadni_naka', { confirmed: true, confirmationPhrase: 'RESET BRANCH' }),
      () => factoryResetCategoryData('battery', { confirmed: true, confirmationPhrase: 'RESET CATEGORY' }),
    ]) {
      const sbInfra = createSimulatedSupabaseWithAtomicRpc({ failFactoryResetAt: 'infra_error' });
      __setDbAdaptersForTesting({
        pgPool: null,
        isPostgresConnected: false,
        supabaseClient: sbInfra.client,
        isSupabaseReady: true,
      });
      await assert.rejects(fn, (err: any) => err instanceof RemoteDbUnavailableError && err.statusCode === 503);
    }

    // 3. PG SQLSTATE 55P03 (lock timeout) -> 409 ConcurrentWriteConflictError
    const mockPgPool = {
      query: async (sql: string) => {
        if (/SELECT public\.rpc_factory_reset_/i.test(sql)) {
          throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
        }
        return { rows: [], rowCount: 0 };
      },
      connect: async () => ({
        query: async () => ({ rows: [], rowCount: 0 }),
        release: () => {},
      }),
    };
    __setDbAdaptersForTesting({
      pgPool: mockPgPool as any,
      isPostgresConnected: true,
      supabaseClient: null,
      isSupabaseReady: false,
    });
    await assert.rejects(
      () => factoryResetBranchData('chandravadni_naka', { confirmed: true, confirmationPhrase: 'RESET BRANCH' }),
      (err: any) => err instanceof ConcurrentWriteConflictError && err.statusCode === 409
    );
  } finally {
    ctx.cleanup();
  }
});

// =========================================================================
// Fifth Independent Review — [SIMULATED PG] Concurrency Regression Suite
// Tests #46–#52 run strictly against an in-memory simulated PostgreSQL pool
// (NOT a live PostgreSQL or Supabase server).
// =========================================================================

function createHighFidelitySimulatedPgPool(options?: {
  lockTimeoutMs?: number;
  onBeforeQuery?: (sql: string, params: any[], clientId: number) => Promise<void> | void;
  onRpcInsideLock?: (rpcName: string, payload: any) => Promise<void> | void;
  failOnSql?: (sql: string, params: any[], clientId: number) => Error | null;
}) {
  const lockTimeoutMs = options?.lockTimeoutMs ?? 80;
  const stock_records = new Map<string, any>();
  const battery_serials = new Map<string, any>();
  const battery_metadata = new Map<string, any>();
  let sync_tombstones: any[] = [];
  let audit_logs: any[] = [];
  let nextTombstoneId = 1;
  let nextClientId = 10;
  let checkedOutCount = 0;
  let commits = 0;
  let rollbacks = 0;
  const queryLog: Array<{ clientId: number; sql: string; params: any[]; inTx: boolean }> = [];

  // Real SHARED vs EXCLUSIVE advisory lock tables
  const exclusiveLocks = new Map<string, number>(); // lockId -> clientId
  const sharedLocks = new Map<string, Set<number>>(); // lockId -> Set<clientId>
  const lockWaiters = new Map<string, Array<() => void>>();

  let tableWriteLockOwner: number | null = null;
  const tableWriteWaiters: Array<() => void> = [];

  const canonicalJson = (v: any): string => {
    if (v === null || v === undefined) return 'null';
    const parsed = JSON.parse(JSON.stringify(v));
    const sort = (x: any): any => {
      if (Array.isArray(x)) return x.map(sort);
      if (x && typeof x === 'object') {
        const out: Record<string, any> = {};
        for (const k of Object.keys(x).sort()) out[k] = sort(x[k]);
        return out;
      }
      return x;
    };
    return JSON.stringify(sort(parsed));
  };

  const wakeWaiters = (lockId: string) => {
    const list = lockWaiters.get(lockId);
    if (!list || list.length === 0) return;
    lockWaiters.delete(lockId);
    for (const wake of list) wake();
  };

  const waitForLockEvent = (lockId: string, remainingMs: number): Promise<boolean> => {
    if (remainingMs <= 0) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(false);
      }, remainingMs);
      const wake = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      };
      const list = lockWaiters.get(lockId) || [];
      list.push(wake);
      lockWaiters.set(lockId, list);
    });
  };

  const canAcquireExclusive = (clientId: number, lockId: string): boolean => {
    const exOwner = exclusiveLocks.get(lockId);
    if (exOwner !== undefined && exOwner !== clientId) return false;
    const sh = sharedLocks.get(lockId);
    if (sh) {
      for (const owner of sh) {
        if (owner !== clientId) return false;
      }
    }
    return true;
  };

  const canAcquireShared = (clientId: number, lockId: string): boolean => {
    const exOwner = exclusiveLocks.get(lockId);
    return exOwner === undefined || exOwner === clientId;
  };

  const acquireLock = async (clientId: number, lockId: string, mode: 'exclusive' | 'shared') => {
    const deadline = Date.now() + lockTimeoutMs;
    while (
      mode === 'exclusive'
        ? !canAcquireExclusive(clientId, lockId)
        : !canAcquireShared(clientId, lockId)
    ) {
      const remaining = deadline - Date.now();
      const woke = await waitForLockEvent(lockId, remaining);
      if (!woke && (mode === 'exclusive' ? !canAcquireExclusive(clientId, lockId) : !canAcquireShared(clientId, lockId))) {
        throw Object.assign(new Error('canceling statement due to lock timeout'), {
          code: '55P03',
        });
      }
    }
    if (mode === 'exclusive') {
      exclusiveLocks.set(lockId, clientId);
    } else {
      let set = sharedLocks.get(lockId);
      if (!set) {
        set = new Set();
        sharedLocks.set(lockId, set);
      }
      set.add(clientId);
    }
  };

  const releaseAllLocksForClient = (clientId: number) => {
    for (const [lockId, owner] of Array.from(exclusiveLocks.entries())) {
      if (owner === clientId) {
        exclusiveLocks.delete(lockId);
        wakeWaiters(lockId);
      }
    }
    for (const [lockId, owners] of Array.from(sharedLocks.entries())) {
      if (owners.delete(clientId)) {
        if (owners.size === 0) sharedLocks.delete(lockId);
        wakeWaiters(lockId);
      }
    }
    if (tableWriteLockOwner === clientId) {
      tableWriteLockOwner = null;
      const waiters = tableWriteWaiters.splice(0);
      for (const w of waiters) w();
    }
  };

  const waitForTableWriteLock = async (clientId: number) => {
    const deadline = Date.now() + lockTimeoutMs;
    while (tableWriteLockOwner !== null && tableWriteLockOwner !== clientId) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw Object.assign(new Error('canceling statement due to lock timeout'), {
          code: '55P03',
        });
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        tableWriteWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };

  type Snap = {
    stock_records: Map<string, any>;
    battery_serials: Map<string, any>;
    battery_metadata: Map<string, any>;
    sync_tombstones: any[];
    audit_logs: any[];
    nextTombstoneId: number;
    clientExLocks: Set<string>;
    clientShLocks: Set<string>;
  };

  const takeSnap = (clientId: number): Snap => {
    const clientExLocks = new Set<string>();
    const clientShLocks = new Set<string>();
    for (const [k, v] of exclusiveLocks.entries()) {
      if (v === clientId) clientExLocks.add(k);
    }
    for (const [k, s] of sharedLocks.entries()) {
      if (s.has(clientId)) clientShLocks.add(k);
    }
    return {
      stock_records: new Map(Array.from(stock_records.entries()).map(([k, v]) => [k, clone(v)])),
      battery_serials: new Map(Array.from(battery_serials.entries()).map(([k, v]) => [k, clone(v)])),
      battery_metadata: new Map(Array.from(battery_metadata.entries()).map(([k, v]) => [k, clone(v)])),
      sync_tombstones: clone(sync_tombstones),
      audit_logs: clone(audit_logs),
      nextTombstoneId,
      clientExLocks,
      clientShLocks,
    };
  };

  const restoreSnap = (snap: Snap, clientId?: number) => {
    stock_records.clear();
    for (const [k, v] of snap.stock_records.entries()) stock_records.set(k, v);
    battery_serials.clear();
    for (const [k, v] of snap.battery_serials.entries()) battery_serials.set(k, v);
    battery_metadata.clear();
    for (const [k, v] of snap.battery_metadata.entries()) battery_metadata.set(k, v);
    sync_tombstones = snap.sync_tombstones;
    audit_logs = snap.audit_logs;
    nextTombstoneId = snap.nextTombstoneId;
    if (clientId !== undefined) {
      for (const [lockId, owner] of Array.from(exclusiveLocks.entries())) {
        if (owner === clientId && !snap.clientExLocks.has(lockId)) {
          exclusiveLocks.delete(lockId);
          wakeWaiters(lockId);
        }
      }
      for (const [lockId, owners] of Array.from(sharedLocks.entries())) {
        if (owners.has(clientId) && !snap.clientShLocks.has(lockId)) {
          owners.delete(clientId);
          if (owners.size === 0) sharedLocks.delete(lockId);
          wakeWaiters(lockId);
        }
      }
    }
  };

  const activeTxSnaps = new Set<Snap>();
  const externalDeleteBatterySerial = (sn: string) => {
    battery_serials.delete(sn);
    for (const s of activeTxSnaps) s.battery_serials.delete(sn);
  };
  const externalSetBatterySerial = (sn: string, data: any) => {
    battery_serials.set(sn, clone(data));
    for (const s of activeTxSnaps) s.battery_serials.set(sn, clone(data));
  };

  const parseJson = (v: any) => (typeof v === 'string' ? JSON.parse(v) : v);

  const execSql = (sql: string, params: any[] = [], inTx: boolean) => {
    const trimmed = sql.trim();

    // stock_records
    if (/^SELECT\s+date,\s*data\s+FROM\s+stock_records/i.test(trimmed)) {
      const rows = Array.from(stock_records.entries()).map(([date, data]) => ({ date, data: clone(data) }));
      return { rows, rowCount: rows.length };
    }
    if (/^SELECT\s+data\s+FROM\s+stock_records\s+WHERE\s+date\s*=\s*\$1/i.test(trimmed)) {
      const key = String(params[0]);
      if (!stock_records.has(key)) return { rows: [], rowCount: 0 };
      return { rows: [{ data: clone(stock_records.get(key)) }], rowCount: 1 };
    }
    if (/^UPDATE\s+stock_records\s+SET\s+data\s*=\s*\$2(?:::jsonb)?,\s*updated_at\s*=\s*NOW\(\)\s+WHERE\s+date\s*=\s*\$1/i.test(trimmed)) {
      const key = String(params[0]);
      if (!stock_records.has(key)) return { rows: [], rowCount: 0 };
      if (/IS NOT DISTINCT FROM\s+\$3/i.test(trimmed)) {
        if (canonicalJson(stock_records.get(key)) !== canonicalJson(parseJson(params[2]))) {
          return { rows: [], rowCount: 0 };
        }
      }
      stock_records.set(key, clone(parseJson(params[1])));
      return { rows: [{ date: key }], rowCount: 1 };
    }
    if (/^INSERT\s+INTO\s+stock_records/i.test(trimmed)) {
      const key = String(params[0]);
      if (/DO NOTHING/i.test(trimmed) && stock_records.has(key)) {
        return { rows: [], rowCount: 0 };
      }
      stock_records.set(key, clone(parseJson(params[1])));
      return { rows: [{ date: key }], rowCount: 1 };
    }
    if (/^DELETE\s+FROM\s+stock_records$/i.test(trimmed)) {
      const n = stock_records.size;
      stock_records.clear();
      return { rows: [], rowCount: n };
    }
    if (/^DELETE\s+FROM\s+stock_records\s+WHERE\s+date\s*=\s*\$1/i.test(trimmed)) {
      const key = String(params[0]);
      if (!stock_records.has(key)) return { rows: [], rowCount: 0 };
      if (/IS NOT DISTINCT FROM\s+\$2/i.test(trimmed)) {
        if (canonicalJson(stock_records.get(key)) !== canonicalJson(parseJson(params[1]))) {
          return { rows: [], rowCount: 0 };
        }
      }
      stock_records.delete(key);
      return { rows: [{ date: key }], rowCount: 1 };
    }

    // battery_serials
    if (/^SELECT\s+serial_no,\s*data\s+FROM\s+battery_serials/i.test(trimmed)) {
      const rows = Array.from(battery_serials.entries()).map(([serial_no, data]) => ({
        serial_no,
        data: clone(data),
      }));
      return { rows, rowCount: rows.length };
    }
    if (/^SELECT\s+data\s+FROM\s+battery_serials\s+WHERE\s+serial_no\s*=\s*\$1/i.test(trimmed)) {
      const sn = String(params[0]);
      if (!battery_serials.has(sn)) return { rows: [], rowCount: 0 };
      return { rows: [{ data: clone(battery_serials.get(sn)) }], rowCount: 1 };
    }
    if (/^UPDATE\s+battery_serials\s+SET\s+data\s*=\s*\$2(?:::jsonb)?,\s*updated_at\s*=\s*NOW\(\)\s+WHERE\s+serial_no\s*=\s*\$1/i.test(trimmed)) {
      const sn = String(params[0]);
      if (!battery_serials.has(sn)) return { rows: [], rowCount: 0 };
      if (/IS NOT DISTINCT FROM\s+\$3/i.test(trimmed)) {
        if (canonicalJson(battery_serials.get(sn)) !== canonicalJson(parseJson(params[2]))) {
          return { rows: [], rowCount: 0 };
        }
      }
      battery_serials.set(sn, clone(parseJson(params[1])));
      return { rows: [{ serial_no: sn }], rowCount: 1 };
    }
    if (/^INSERT\s+INTO\s+battery_serials/i.test(trimmed)) {
      const sn = String(params[0]);
      if (/DO NOTHING/i.test(trimmed) && battery_serials.has(sn)) {
        return { rows: [], rowCount: 0 };
      }
      battery_serials.set(sn, clone(parseJson(params[1])));
      return { rows: [{ serial_no: sn }], rowCount: 1 };
    }
    if (/^DELETE\s+FROM\s+battery_serials$/i.test(trimmed)) {
      const n = battery_serials.size;
      battery_serials.clear();
      return { rows: [], rowCount: n };
    }
    if (/^DELETE\s+FROM\s+battery_serials\s+WHERE\s+serial_no\s*=\s*\$1/i.test(trimmed)) {
      const sn = String(params[0]);
      if (!battery_serials.has(sn)) return { rows: [], rowCount: 0 };
      if (/IS NOT DISTINCT FROM\s+\$2/i.test(trimmed)) {
        if (canonicalJson(battery_serials.get(sn)) !== canonicalJson(parseJson(params[1]))) {
          return { rows: [], rowCount: 0 };
        }
      }
      battery_serials.delete(sn);
      return { rows: [{ serial_no: sn }], rowCount: 1 };
    }

    // battery_metadata
    if (/^SELECT\s+key,\s*data\s+FROM\s+battery_metadata\s+WHERE\s+key\s*=\s*ANY/i.test(trimmed)) {
      const keys = Array.isArray(params[0]) ? params[0].map(String) : [];
      const rows = keys
        .filter((k) => battery_metadata.has(k))
        .map((k) => ({ key: k, data: clone(battery_metadata.get(k)) }));
      return { rows, rowCount: rows.length };
    }
    if (/^SELECT\s+key,\s*data\s+FROM\s+battery_metadata/i.test(trimmed)) {
      const rows = Array.from(battery_metadata.entries()).map(([key, data]) => ({ key, data: clone(data) }));
      return { rows, rowCount: rows.length };
    }
    if (/^SELECT\s+data\s+FROM\s+battery_metadata\s+WHERE\s+key\s*=\s*\$1/i.test(trimmed)) {
      const key = String(params[0]);
      if (!battery_metadata.has(key)) return { rows: [], rowCount: 0 };
      return { rows: [{ data: clone(battery_metadata.get(key)) }], rowCount: 1 };
    }
    if (/^UPDATE\s+battery_metadata\s+SET\s+data\s*=\s*\$2(?:::jsonb)?,\s*updated_at\s*=\s*NOW\(\)\s+WHERE\s+key\s*=\s*\$1/i.test(trimmed)) {
      const key = String(params[0]);
      if (!battery_metadata.has(key)) return { rows: [], rowCount: 0 };
      if (/IS NOT DISTINCT FROM\s+\$3/i.test(trimmed)) {
        if (canonicalJson(battery_metadata.get(key)) !== canonicalJson(parseJson(params[2]))) {
          return { rows: [], rowCount: 0 };
        }
      }
      battery_metadata.set(key, clone(parseJson(params[1])));
      return { rows: [{ key }], rowCount: 1 };
    }
    if (/^INSERT\s+INTO\s+battery_metadata/i.test(trimmed)) {
      const key = String(params[0]);
      if (/DO NOTHING/i.test(trimmed) && battery_metadata.has(key)) {
        return { rows: [], rowCount: 0 };
      }
      battery_metadata.set(key, clone(parseJson(params[1])));
      return { rows: [{ key }], rowCount: 1 };
    }
    if (/^INSERT\s+INTO\s+sync_tombstones/i.test(trimmed)) {
      const row = {
        id: nextTombstoneId++,
        entity_type: params[0],
        entity_id: params[1],
        category: params[2],
        branch_id: params[3],
        deleted_at: new Date().toISOString(),
        inTx,
      };
      sync_tombstones.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (/^INSERT\s+INTO\s+audit_logs/i.test(trimmed)) {
      audit_logs.push({ params: clone(params), inTx });
      return { rows: [{ id: audit_logs.length }], rowCount: 1 };
    }
    if (/^SELECT\s+1/i.test(trimmed)) {
      return { rows: [{ '?column?': 1 }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };

  const handleRpc = async (sql: string, params: any[]) => {
    const m = sql.match(/SELECT\s+public\.(rpc_factory_reset_(?:all|branch|category))\(/i);
    if (!m) return null;
    const rpcName = m[1];
    const payload = parseJson(params[0]);
    const maintLockId = hashLockKeyToBigInt('system:maintenance');
    const rpcClientId = nextClientId++;
    // PostgreSQL RPC acquires exclusive system:maintenance lock inside its own transaction
    await acquireLock(rpcClientId, maintLockId, 'exclusive');
    const snap = takeSnap(rpcClientId);
    try {
      if (options?.onRpcInsideLock) {
        await options.onRpcInsideLock(rpcName, payload);
      }
      if (rpcName === 'rpc_factory_reset_all') {
        const protectedKeys = new Set([
          'admin_credentials',
          'branch_credentials',
          'session_secrets',
          'session_signing_secrets',
          'backup_meta',
          'backup_schedule_meta',
        ]);
        for (const e of payload.metadataEntries || []) {
          if (protectedKeys.has(String(e.key))) {
            throw Object.assign(
              new Error(`Factory reset is not allowed to overwrite protected metadata key: ${e.key}`),
              { code: '22023' }
            );
          }
        }
        stock_records.clear();
        battery_serials.clear();
        for (const r of payload.stockRecords || []) {
          stock_records.set(String(r.date), clone(r.data));
        }
        for (const e of payload.metadataEntries || []) {
          battery_metadata.set(String(e.key), clone(e.data));
        }
        battery_metadata.set('charger_boxes', {});
        battery_metadata.set('charger_box_transactions', []);
      } else if (rpcName === 'rpc_factory_reset_branch') {
        const bId = String(payload.branchId || '');
        for (const [k, v] of Array.from(stock_records.entries())) {
          if (v?.branchId === bId) stock_records.delete(k);
        }
        for (const [k, v] of Array.from(battery_serials.entries())) {
          if (v?.branchId === bId) battery_serials.delete(k);
        }
        for (const e of payload.metadataEntries || []) {
          battery_metadata.set(String(e.key), clone(e.data));
        }
      } else if (rpcName === 'rpc_factory_reset_category') {
        const protectedCatKeys = new Set([
          'admin_credentials',
          'branch_credentials',
          'session_secrets',
          'session_signing_secrets',
          'backup_meta',
          'backup_schedule_meta',
          'branch_transfers',
        ]);
        for (const e of payload.metadataEntries || []) {
          if (protectedCatKeys.has(String(e.key))) {
            throw Object.assign(
              new Error(`Category reset cannot overwrite protected/managed metadata key directly: ${e.key}`),
              { code: '22023' }
            );
          }
        }
        if (payload.category === 'battery') {
          stock_records.clear();
          battery_serials.clear();
          for (const r of payload.freshBatteryRecords || []) {
            stock_records.set(String(r.date), clone(r.data));
          }
        }
        // Filter branch_transfers by category just like SQL RPC
        const curTransfers = Array.isArray(battery_metadata.get('branch_transfers'))
          ? battery_metadata.get('branch_transfers')
          : [];
        battery_metadata.set(
          'branch_transfers',
          curTransfers.filter((t: any) => (t?.category || 'battery') !== payload.category)
        );
        for (const e of payload.metadataEntries || []) {
          battery_metadata.set(String(e.key), clone(e.data));
        }
        if (payload.category === 'charger') {
          battery_metadata.set('charger_boxes', {});
          battery_metadata.set('charger_box_transactions', []);
        }
      }
      return { rows: [{ res: { ok: true } }], rowCount: 1 };
    } catch (err) {
      restoreSnap(snap, rpcClientId);
      throw err;
    } finally {
      releaseAllLocksForClient(rpcClientId);
    }
  };

  return {
    stock_records,
    battery_serials,
    battery_metadata,
    sync_tombstones,
    audit_logs,
    queryLog,
    externalDeleteBatterySerial,
    externalSetBatterySerial,
    get commits() {
      return commits;
    },
    get rollbacks() {
      return rollbacks;
    },
    get checkedOutCount() {
      return checkedOutCount;
    },
    getActiveExclusiveLocks: () => Array.from(exclusiveLocks.entries()),
    getActiveSharedLocks: () =>
      Array.from(sharedLocks.entries()).map(([k, s]) => [k, Array.from(s)] as [string, number[]]),
    getTotalActiveLocks: () => exclusiveLocks.size + sharedLocks.size,
    query: async (sql: string, params: any[] = []) => {
      const trimmed = sql.trim();
      queryLog.push({ clientId: 0, sql: trimmed, params, inTx: false });
      const err = options?.failOnSql?.(trimmed, params, 0);
      if (err) throw err;
      const rpcRes = await handleRpc(trimmed, params);
      if (rpcRes) return rpcRes;
      if (options?.onBeforeQuery) await options.onBeforeQuery(trimmed, params, 0);
      if (/^(INSERT|UPDATE|DELETE)/i.test(trimmed)) {
        await waitForTableWriteLock(-1);
      }
      return execSql(trimmed, params, false);
    },
    connect: async () => {
      const clientId = nextClientId++;
      checkedOutCount++;
      let inTx = false;
      let txSnap: Snap | null = null;
      const savepoints = new Map<string, Snap>();
      let released = false;
      return {
        query: async (sql: string, params: any[] = []) => {
          const trimmed = sql.trim();
          queryLog.push({ clientId, sql: trimmed, params, inTx });
          const err = options?.failOnSql?.(trimmed, params, clientId);
          if (err) throw err;
          const rpcRes = await handleRpc(trimmed, params);
          if (rpcRes) return rpcRes;

          if (trimmed === 'BEGIN') {
            inTx = true;
            txSnap = takeSnap(clientId);
            activeTxSnaps.add(txSnap);
            savepoints.clear();
            return { rows: [], rowCount: 0 };
          }
          if (trimmed === 'COMMIT') {
            inTx = false;
            if (txSnap) activeTxSnaps.delete(txSnap);
            txSnap = null;
            savepoints.clear();
            commits++;
            releaseAllLocksForClient(clientId);
            return { rows: [], rowCount: 0 };
          }
          if (trimmed === 'ROLLBACK') {
            if (txSnap) {
              activeTxSnaps.delete(txSnap);
              restoreSnap(txSnap, clientId);
            }
            inTx = false;
            txSnap = null;
            savepoints.clear();
            rollbacks++;
            releaseAllLocksForClient(clientId);
            return { rows: [], rowCount: 0 };
          }
          const spMatch = trimmed.match(/^SAVEPOINT\s+([a-zA-Z0-9_]+)$/i);
          if (spMatch) {
            savepoints.set(spMatch[1], takeSnap(clientId));
            return { rows: [], rowCount: 0 };
          }
          const rbSpMatch = trimmed.match(/^ROLLBACK TO SAVEPOINT\s+([a-zA-Z0-9_]+)$/i);
          if (rbSpMatch) {
            const snap = savepoints.get(rbSpMatch[1]);
            if (snap) restoreSnap(snap, clientId);
            return { rows: [], rowCount: 0 };
          }
          const relSpMatch = trimmed.match(/^RELEASE SAVEPOINT\s+([a-zA-Z0-9_]+)$/i);
          if (relSpMatch) {
            savepoints.delete(relSpMatch[1]);
            return { rows: [], rowCount: 0 };
          }
          if (/^LOCK\s+TABLE\s+stock_records,\s*battery_serials,\s*battery_metadata\s+IN\s+SHARE\s+ROW\s+EXCLUSIVE\s+MODE$/i.test(trimmed)) {
            await waitForTableWriteLock(clientId);
            tableWriteLockOwner = clientId;
            return { rows: [], rowCount: 0 };
          }
          if (/^SELECT\s+pg_advisory_xact_lock_shared\(/i.test(trimmed)) {
            const lockId = String(params[0]);
            if (inTx) await acquireLock(clientId, lockId, 'shared');
            return { rows: [{ pg_advisory_xact_lock_shared: '' }], rowCount: 1 };
          }
          if (/^SELECT\s+pg_advisory_xact_lock\(/i.test(trimmed)) {
            const lockId = String(params[0]);
            if (inTx) await acquireLock(clientId, lockId, 'exclusive');
            return { rows: [{ pg_advisory_xact_lock: '' }], rowCount: 1 };
          }

          if (options?.onBeforeQuery) await options.onBeforeQuery(trimmed, params, clientId);
          if (/^(INSERT|UPDATE|DELETE)/i.test(trimmed)) {
            await waitForTableWriteLock(clientId);
          }
          return execSql(trimmed, params, inTx);
        },
        release: () => {
          if (released) return;
          released = true;
          if (inTx && txSnap) {
            activeTxSnaps.delete(txSnap);
            restoreSnap(txSnap, clientId);
            inTx = false;
          }
          releaseAllLocksForClient(clientId);
          checkedOutCount--;
        },
      };
    },
  };
}

test('P0-4.3 #46 [SIMULATED PG]: Individual serial writer vs reconciliation deletion rejects stale write with HTTP 409', async () => {
  const ctx = setupIsolatedEnv();
  try {
    let injectedDelete = false;
    const staleSerial = {
      serialNo: 'BAT-SIM-46',
      modelId: 'm1',
      modelName: 'Model 1',
      branchId: 'chandravadni_naka',
      status: 'in_stock' as const,
      inwardDate: '27-12-2026',
      history: [],
    };
    const pool = createHighFidelitySimulatedPgPool({
      onBeforeQuery: async (sql, params) => {
        // Right before conditional UPDATE on battery_serials executes, simulate another instance deleting the serial
        if (
          !injectedDelete &&
          /^UPDATE\s+battery_serials/i.test(sql) &&
          params?.[0] === 'BAT-SIM-46'
        ) {
          injectedDelete = true;
          // Simulate another committed PG instance deleting the serial concurrently
          pool.externalDeleteBatterySerial('BAT-SIM-46');
        }
      },
    });
    pool.stock_records.set('chandravadni_naka::27-12-2026', {
      date: '27-12-2026',
      branchId: 'chandravadni_naka',
      inStock: { m1: 0 },
      outStock: {},
      stock: { m1: 0 },
    });
    pool.battery_serials.set('BAT-SIM-46', clone(staleSerial));

    __setDbAdaptersForTesting({
      pgPool: pool as any,
      isPostgresConnected: true,
      supabaseClient: null,
      isSupabaseReady: false,
    });

    await assert.rejects(
      () =>
        saveSerialWithStatus({
          ...staleSerial,
          status: 'dispatched',
          outwardDate: '27-12-2026',
          outwardCause: 'Stale writer after reconciliation delete',
        }),
      (err: any) => err instanceof ConcurrentWriteConflictError && err.statusCode === 409
    );

    assert.equal(injectedDelete, true);
    assert.equal(pool.battery_serials.has('BAT-SIM-46'), false, 'Reconciliation deletion must not be resurrected by stale writer');
    assert.equal(pool.getTotalActiveLocks(), 0);
    assert.equal(pool.checkedOutCount, 0);
  } finally {
    ctx.cleanup();
  }
});

test('P0-4.3 #47 [SIMULATED PG]: Individual serial writer vs purge deletion rejects stale write with HTTP 409', async () => {
  const ctx = setupIsolatedEnv();
  try {
    let injectedModify = false;
    const pool = createHighFidelitySimulatedPgPool({
      onBeforeQuery: async (sql, params) => {
        // Right before purgeSerialLessStockServer executes conditional DELETE, simulate a competing committed writer modifying the synthetic serial
        if (
          !injectedModify &&
          /^DELETE\s+FROM\s+battery_serials/i.test(sql) &&
          params?.[0] === 'AUTO-RCV-47'
        ) {
          injectedModify = true;
          const cur = pool.battery_serials.get('AUTO-RCV-47');
          pool.externalSetBatterySerial('AUTO-RCV-47', {
            ...cur,
            notes: 'modified_by_competing_serial_writer',
            lastModified: '2026-12-28T00:00:00.000Z',
          });
        }
      },
    });
    pool.stock_records.set('chandravadni_naka::27-12-2026', {
      date: '27-12-2026',
      branchId: 'chandravadni_naka',
      inStock: { m1: 1 },
      outStock: {},
      stock: { m1: 0 },
    });
    pool.battery_serials.set('AUTO-RCV-47', makeSerial({ serialNo: 'AUTO-RCV-47', autoGenerated: true }));

    __setDbAdaptersForTesting({
      pgPool: pool as any,
      isPostgresConnected: true,
      supabaseClient: null,
      isSupabaseReady: false,
    });

    await assert.rejects(
      () =>
        purgeSerialLessStockServer({
          confirmedByAdmin: true,
          allowDestructivePurge: true,
          confirmationText: 'DELETE',
          categories: ['battery'],
          deferEffects: true,
        }),
      (err: any) => err instanceof ConcurrentWriteConflictError && err.statusCode === 409
    );

    assert.equal(injectedModify, true);
    assert.equal(pool.battery_serials.get('AUTO-RCV-47')?.notes, 'modified_by_competing_serial_writer');
    assert.equal(pool.getTotalActiveLocks(), 0);
    assert.equal(pool.checkedOutCount, 0);
  } finally {
    ctx.cleanup();
  }
});

test('P0-4.3 #48 [SIMULATED PG]: Stock writer vs factoryResetAllData blocks behind exclusive system:maintenance lock and rejects with HTTP 409', async () => {
  const ctx = setupIsolatedEnv();
  try {
    let writerErr: any = null;
    const pool = createHighFidelitySimulatedPgPool({
      lockTimeoutMs: 70,
      onRpcInsideLock: async (rpcName) => {
        assert.equal(rpcName, 'rpc_factory_reset_all');
        try {
          await saveRecordWithStatus({
            date: '28-12-2026',
            branchId: 'chandravadni_naka',
            inStock: { m1: 5 },
            outStock: {},
            stock: { m1: 5 },
            lastModified: new Date().toISOString(),
          } as any);
        } catch (err) {
          writerErr = err;
        }
      },
    });
    pool.stock_records.set('chandravadni_naka::27-12-2026', {
      date: '27-12-2026',
      branchId: 'chandravadni_naka',
      inStock: { m1: 2 },
      outStock: {},
      stock: { m1: 2 },
    });

    __setDbAdaptersForTesting({
      pgPool: pool as any,
      isPostgresConnected: true,
      supabaseClient: null,
      isSupabaseReady: false,
    });

    await factoryResetAllData({ confirmed: true, confirmationPhrase: 'RESET ALL' });
    assert.ok(writerErr instanceof ConcurrentWriteConflictError, `Expected ConcurrentWriteConflictError, got ${writerErr}`);
    assert.equal(writerErr.statusCode, 409);
    assert.equal(pool.stock_records.has('chandravadni_naka::28-12-2026'), false);
    assert.equal(pool.getTotalActiveLocks(), 0);
    assert.equal(pool.checkedOutCount, 0);
  } finally {
    ctx.cleanup();
  }
});

test('P0-4.3 #49 [SIMULATED PG]: Metadata writer vs factoryResetBranchData blocks behind exclusive system:maintenance lock and rejects with HTTP 409', async () => {
  const ctx = setupIsolatedEnv();
  try {
    let writerErr: any = null;
    const pool = createHighFidelitySimulatedPgPool({
      lockTimeoutMs: 70,
      onRpcInsideLock: async (rpcName) => {
        assert.equal(rpcName, 'rpc_factory_reset_branch');
        try {
          await saveColumnsWithStatus([
            ...DEFAULT_BATTERY_COLUMNS,
            { id: 'sim_col_49', name: 'Should Block 49' },
          ]);
        } catch (err) {
          writerErr = err;
        }
      },
    });
    pool.battery_metadata.set('columns', clone(DEFAULT_BATTERY_COLUMNS));

    __setDbAdaptersForTesting({
      pgPool: pool as any,
      isPostgresConnected: true,
      supabaseClient: null,
      isSupabaseReady: false,
    });

    await factoryResetBranchData('chandravadni_naka', { confirmed: true, confirmationPhrase: 'RESET BRANCH' });
    assert.ok(writerErr instanceof ConcurrentWriteConflictError, `Expected ConcurrentWriteConflictError, got ${writerErr}`);
    assert.equal(writerErr.statusCode, 409);
    assert.equal(
      pool.battery_metadata.get('columns').some((c: any) => c.id === 'sim_col_49'),
      false
    );
    assert.equal(pool.getTotalActiveLocks(), 0);
    assert.equal(pool.checkedOutCount, 0);
  } finally {
    ctx.cleanup();
  }
});

test('P0-4.3 #50 [SIMULATED PG]: Inventory writers vs factoryResetCategoryData block behind exclusive system:maintenance lock and reject with HTTP 409', async () => {
  const ctx = setupIsolatedEnv();
  try {
    let chgWriterErr: any = null;
    let vehWriterErr: any = null;
    let colWriterErr: any = null;
    const pool = createHighFidelitySimulatedPgPool({
      lockTimeoutMs: 60,
      onRpcInsideLock: async (rpcName) => {
        assert.equal(rpcName, 'rpc_factory_reset_category');
        await saveChargerSerialWithStatus({
          serialNo: 'CHG-SIM-50',
          modelId: 'c1',
          branchId: 'chandravadni_naka',
          status: 'in_stock',
          inwardDate: '28-12-2026',
        } as any).catch((e) => { chgWriterErr = e; });
        await saveVehicleSerialWithStatus({
          serialNo: 'VEH-SIM-50',
          modelId: 'v1',
          branchId: 'chandravadni_naka',
          status: 'in_stock',
          inwardDate: '28-12-2026',
        } as any).catch((e) => { vehWriterErr = e; });
        await saveChargerColumnsWithStatus([
          ...DEFAULT_CHARGER_COLUMNS,
          { id: 'chg_col_50', name: 'Blocked Col' },
        ]).catch((e) => { colWriterErr = e; });
      },
    });
    pool.battery_metadata.set('charger_columns', clone(DEFAULT_CHARGER_COLUMNS));
    pool.battery_metadata.set('vehicle_columns', clone(DEFAULT_VEHICLE_COLUMNS));

    __setDbAdaptersForTesting({
      pgPool: pool as any,
      isPostgresConnected: true,
      supabaseClient: null,
      isSupabaseReady: false,
    });

    await factoryResetCategoryData('battery', { confirmed: true, confirmationPhrase: 'RESET CATEGORY' });
    for (const [label, err] of [
      ['charger serial writer', chgWriterErr],
      ['vehicle serial writer', vehWriterErr],
      ['charger columns metadata writer', colWriterErr],
    ] as const) {
      assert.ok(err instanceof ConcurrentWriteConflictError, `${label} expected 409, got ${err}`);
      assert.equal(err.statusCode, 409);
    }
    assert.equal(pool.getTotalActiveLocks(), 0);
    assert.equal(pool.checkedOutCount, 0);
  } finally {
    ctx.cleanup();
  }
});

test('P0-4.3 #51 [SIMULATED PG]: Ordinary inventory writer vs restoreFullDatabaseSnapshot blocks behind exclusive system:maintenance lock and rejects with HTTP 409', async () => {
  const ctx = setupIsolatedEnv();
  try {
    let writerErr: any = null;
    const pool = createHighFidelitySimulatedPgPool({
      lockTimeoutMs: 70,
    });
    pool.stock_records.set('chandravadni_naka::27-12-2026', {
      date: '27-12-2026',
      branchId: 'chandravadni_naka',
      inStock: { m1: 1 },
      outStock: {},
      stock: { m1: 1 },
    });

    __setDbAdaptersForTesting({
      pgPool: pool as any,
      isPostgresConnected: true,
      supabaseClient: null,
      isSupabaseReady: false,
    });
    __setRestoreAdaptersForTesting({
      beforeCommitHook: async () => {
        // Confirm exclusive system:maintenance lock is held during restore
        const maintLockId = hashLockKeyToBigInt('system:maintenance');
        assert.ok(
          pool.getActiveExclusiveLocks().some(([k]) => k === maintLockId),
          'restoreFullDatabaseSnapshot must hold exclusive system:maintenance lock'
        );
        // Hold exclusive lock long enough for the independent concurrent writer to time out with 55P03
        await new Promise((r) => setTimeout(r, 120));
      },
    });

    const restorePromise = restoreFullDatabaseSnapshot(
      {
        version: 1,
        app: 'battery-stock-register',
        state: {
          records: {
            'chandravadni_naka::27-12-2026': {
              date: '27-12-2026',
              branchId: 'chandravadni_naka',
              inStock: { m1: 10 },
              outStock: {},
              stock: { m1: 10 },
            },
          },
          serials: {},
          columns: DEFAULT_BATTERY_COLUMNS,
        },
      },
      { mode: 'replace' }
    );

    // Launch competing ordinary writer independently (outside restore's AsyncLocalStorage TX context)
    await new Promise((r) => setTimeout(r, 15));
    const writerPromise = saveRecordWithStatus({
      date: '29-12-2026',
      branchId: 'chandravadni_naka',
      inStock: { m1: 4 },
      outStock: {},
      stock: { m1: 4 },
      lastModified: new Date().toISOString(),
    } as any).catch((err) => {
      writerErr = err;
    });

    await Promise.all([restorePromise, writerPromise]);

    assert.ok(writerErr instanceof ConcurrentWriteConflictError, `Expected 409, got ${writerErr}`);
    assert.equal(writerErr.statusCode, 409);
    assert.equal(pool.stock_records.has('chandravadni_naka::29-12-2026'), false);
    assert.equal(pool.stock_records.get('chandravadni_naka::27-12-2026')?.inStock?.m1, 10);
    assert.equal(pool.getTotalActiveLocks(), 0);
    assert.equal(pool.checkedOutCount, 0);
  } finally {
    __setRestoreAdaptersForTesting({});
    ctx.cleanup();
  }
});

test('P0-4.3 #52 [SIMULATED PG]: Shared and exclusive system:maintenance locks release cleanly on ROLLBACK so subsequent operations succeed', async () => {
  const ctx = setupIsolatedEnv();
  try {
    let failWriteOnce = true;
    const pool = createHighFidelitySimulatedPgPool({
      lockTimeoutMs: 120,
      failOnSql: (sql) => {
        if (failWriteOnce && /^INSERT\s+INTO\s+stock_records/i.test(sql)) {
          failWriteOnce = false;
          return new Error('Simulated mid-transaction failure for rollback lock-release test');
        }
        return null;
      },
    });

    __setDbAdaptersForTesting({
      pgPool: pool as any,
      isPostgresConnected: true,
      supabaseClient: null,
      isSupabaseReady: false,
    });

    // 1. Ordinary writer acquires shared system:maintenance lock, fails mid-TX, and rolls back
    const rollbacksBeforeShared = pool.rollbacks;
    await assert.rejects(
      () =>
        saveRecordWithStatus({
          date: '28-12-2026',
          branchId: 'chandravadni_naka',
          inStock: { m1: 3 },
          outStock: {},
          stock: { m1: 3 },
          lastModified: new Date().toISOString(),
        } as any),
      /Simulated mid-transaction failure/
    );
    assert.ok(pool.rollbacks > rollbacksBeforeShared, 'Failed writer must execute ROLLBACK');
    assert.equal(pool.getTotalActiveLocks(), 0, 'Shared system:maintenance lock must be released on ROLLBACK');
    assert.equal(pool.checkedOutCount, 0);

    // 2. Exclusive maintenance operation (factoryResetAllData) acquires exclusive lock immediately after rollback
    await factoryResetAllData({ confirmed: true, confirmationPhrase: 'RESET ALL' });
    assert.equal(pool.getTotalActiveLocks(), 0, 'Exclusive system:maintenance lock must be released after reset');

    // 3. Failed exclusive maintenance operation (restoreFullDatabaseSnapshot rollback) releases exclusive lock
    const rollbacksBeforeEx = pool.rollbacks;
    __setRestoreAdaptersForTesting({
      beforeCommitHook: async () => {
        throw new Error('Simulated restore failure before commit');
      },
    });
    await assert.rejects(
      () =>
        restoreFullDatabaseSnapshot(
          {
            version: 1,
            app: 'battery-stock-register',
            state: { records: {}, serials: {}, columns: DEFAULT_BATTERY_COLUMNS },
          },
          { mode: 'replace' }
        ),
      /Simulated restore failure before commit/
    );
    assert.ok(pool.rollbacks > rollbacksBeforeEx, 'Failed restore must execute ROLLBACK');
    assert.equal(pool.getTotalActiveLocks(), 0, 'Exclusive system:maintenance lock must be released on ROLLBACK');
    assert.equal(pool.checkedOutCount, 0);

    // 4. Subsequent ordinary writer now succeeds cleanly without hanging or 409
    __setRestoreAdaptersForTesting({});
    const saved = await saveRecordWithStatus({
      date: '28-12-2026',
      branchId: 'chandravadni_naka',
      inStock: { m1: 7 },
      outStock: {},
      stock: { m1: 7 },
      lastModified: new Date().toISOString(),
    } as any);
    assert.equal(saved.persistedToRemote, true);
    const persisted52 =
      pool.stock_records.get('28-12-2026') ||
      pool.stock_records.get('chandravadni_naka::28-12-2026');
    assert.equal(persisted52?.inStock?.m1, 7);
    assert.equal(pool.getTotalActiveLocks(), 0);
    assert.equal(pool.checkedOutCount, 0);
  } finally {
    __setRestoreAdaptersForTesting({});
    ctx.cleanup();
  }
});

test('P0-4.3 #53 [SIMULATED PG]: factoryResetAllData clears/resets ALL 23 RESTORE_METADATA_SPECS keys while preserving all protected config keys', async () => {
  const ctx = setupIsolatedEnv();
  try {
    const pool = createHighFidelitySimulatedPgPool({ lockTimeoutMs: 100 });
    // Seed inventory rows
    pool.stock_records.set('27-12-2026', { date: '27-12-2026', branchId: 'chandravadni_naka', inStock: { m1: 3 } });
    pool.battery_serials.set('BAT-OLD-53', { serialNo: 'BAT-OLD-53', modelId: 'm1', branchId: 'chandravadni_naka' });

    // Seed EVERY ONE of the 23 inventory metadata keys from RESTORE_METADATA_SPECS with non-default values
    const seededAll23Meta: Record<string, any> = {
      columns: [{ id: 'custom_bat_col', name: 'Old Battery Col' }],
      team_members: [{ id: 'old_tm_53', name: 'Old Member' }],
      charger_ledgers: { '27-12-2026': { date: '27-12-2026', branchId: 'chandravadni_naka', inStock: { c1: 9 } } },
      charger_columns: [{ id: 'custom_chg_col', name: 'Old Charger Col' }],
      charger_serials: { 'CHG-53': { serialNo: 'CHG-53', modelId: 'c1' } },
      charger_boxes: { box_53: { id: 'box_53', boxCode: 'BX-53', branchId: 'chandravadni_naka', status: 'full', serials: ['CHG-53'] } },
      charger_box_transactions: [{ id: 'btx_53', boxId: 'box_53', type: 'create', createdAt: '2026-12-27T00:00:00.000Z' }],
      vehicle_ledgers: { '27-12-2026': { date: '27-12-2026', branchId: 'chandravadni_naka', inStock: { v1: 5 } } },
      vehicle_columns: [{ id: 'custom_veh_col', name: 'Old Vehicle Col' }],
      vehicle_serials: { 'VEH-53': { serialNo: 'VEH-53', modelId: 'v1' } },
      chassis_ledgers: { 'vehicle_factory::27-12-2026': { date: '27-12-2026', branchId: 'vehicle_factory', inStock: { ch1: 4 } } },
      chassis_columns: [{ id: 'custom_chs_col', name: 'Old Chassis Col' }],
      chassis_serials: { 'CHS-53': { serialNo: 'CHS-53' } },
      motor_ledgers: { 'vehicle_factory::27-12-2026': { date: '27-12-2026', branchId: 'vehicle_factory', inStock: { mt1: 4 } } },
      motor_columns: [{ id: 'custom_mtr_col', name: 'Old Motor Col' }],
      motor_serials: { 'MTR-53': { serialNo: 'MTR-53' } },
      controller_ledgers: { 'vehicle_factory::27-12-2026': { date: '27-12-2026', branchId: 'vehicle_factory', inStock: { ct1: 4 } } },
      controller_columns: [{ id: 'custom_ctl_col', name: 'Old Controller Col' }],
      controller_serials: { 'CTL-53': { serialNo: 'CTL-53' } },
      manufacturing_logs: { mfg_53: { id: 'mfg_53' } },
      charger_records: { 'chandravadni_naka::27-12-2026': { id: 'cr_53' } },
      vehicle_records: { 'chandravadni_naka::27-12-2026': { id: 'vr_53' } },
      branch_transfers: [{ id: 'tr_53', category: 'charger' }, { id: 'tr_53_bat', category: 'battery' }],
    };
    assert.equal(Object.keys(seededAll23Meta).length, 23, 'Must seed all 23 RESTORE_METADATA_SPECS keys');
    for (const [k, v] of Object.entries(seededAll23Meta)) {
      pool.battery_metadata.set(k, clone(v));
    }

    // Seed ALL protected configuration & auth keys (MUST survive untouched)
    const protectedState: Record<string, any> = {
      admin_credentials: { hash: 'admin-secret-hash', updatedAt: '2026-12-01T00:00:00.000Z' },
      branch_credentials: { chandravadni_naka: { hash: 'branch-secret-hash' } },
      session_secrets: { legacy: 'legacy-secret-53' },
      session_signing_secrets: { current: 'signing-secret-53', previous: [] },
      backup_meta: { lastBackupAt: '2026-12-27T00:00:00.000Z', lastStatus: 'ok' },
      backup_schedule_meta: { lastRunMonth: '2026-12' },
    };
    for (const [k, v] of Object.entries(protectedState)) {
      pool.battery_metadata.set(k, clone(v));
    }

    __setDbAdaptersForTesting({
      pgPool: pool as any,
      isPostgresConnected: true,
      supabaseClient: null,
      isSupabaseReady: false,
    });

    const res = await factoryResetAllData({ confirmed: true, confirmationPhrase: 'RESET ALL' });
    assert.equal(res.success, true);

    const rpcCall = pool.queryLog.find((q) => /SELECT\s+public\.rpc_factory_reset_all/i.test(q.sql));
    assert.ok(rpcCall, 'Expected rpc_factory_reset_all to be invoked');
    const rpcPayload = JSON.parse(String(rpcCall.params[0]));
    const payloadMeta = new Map<string, any>((rpcPayload.metadataEntries || []).map((e: any) => [e.key, e.data]));

    // Every one of the 23 inventory metadata keys must be present in the reset payload
    for (const k of Object.keys(seededAll23Meta)) {
      assert.equal(payloadMeta.has(k), true, `Missing inventory metadata key "${k}" in factoryResetAllData payload`);
    }

    // Assert every single stock table & default column/member list was reset properly
    assert.equal(pool.battery_serials.size, 0);
    assert.equal(pool.stock_records.has('27-12-2026'), false);
    assert.ok(pool.stock_records.size > 0, 'Fresh stock records for todayIST must be initialized');
    for (const rec of pool.stock_records.values()) {
      assert.equal(rec.isAutoGenerated, true);
    }

    assert.deepEqual(pool.battery_metadata.get('columns'), DEFAULT_BATTERY_COLUMNS);
    assert.deepEqual(pool.battery_metadata.get('team_members'), DEFAULT_TEAM_MEMBERS);
    assert.deepEqual(pool.battery_metadata.get('charger_columns'), DEFAULT_CHARGER_COLUMNS);
    assert.deepEqual(pool.battery_metadata.get('vehicle_columns'), DEFAULT_VEHICLE_COLUMNS);
    assert.deepEqual(pool.battery_metadata.get('chassis_columns'), DEFAULT_CHASSIS_COLUMNS);
    assert.deepEqual(pool.battery_metadata.get('motor_columns'), DEFAULT_MOTOR_COLUMNS);
    assert.deepEqual(pool.battery_metadata.get('controller_columns'), DEFAULT_CONTROLLER_COLUMNS);

    // Assert every ledger map was replaced with fresh auto-generated zeroed ledger(s) (old 27-12-2026 gone)
    for (const ledgerKey of ['charger_ledgers', 'vehicle_ledgers', 'chassis_ledgers', 'motor_ledgers', 'controller_ledgers'] as const) {
      const ledgerMap = pool.battery_metadata.get(ledgerKey);
      assert.ok(ledgerMap && typeof ledgerMap === 'object', `${ledgerKey} must be a fresh map`);
      assert.equal('27-12-2026' in ledgerMap, false, `${ledgerKey} must clear old 27-12-2026 entry`);
      assert.equal('vehicle_factory::27-12-2026' in ledgerMap, false, `${ledgerKey} must clear old factory entry`);
      const vals = Object.values<any>(ledgerMap);
      assert.ok(vals.length > 0 && vals.every((v) => v.isAutoGenerated === true), `${ledgerKey} must contain fresh auto-generated records`);
    }

    // Assert every serial/record/box/log/transfer collection is empty
    for (const emptyObjKey of [
      'charger_serials',
      'charger_boxes',
      'charger_records',
      'vehicle_serials',
      'vehicle_records',
      'chassis_serials',
      'motor_serials',
      'controller_serials',
      'manufacturing_logs',
    ] as const) {
      assert.deepEqual(pool.battery_metadata.get(emptyObjKey), {}, `${emptyObjKey} must be cleared to {}`);
    }
    assert.deepEqual(pool.battery_metadata.get('charger_box_transactions'), []);
    assert.deepEqual(pool.battery_metadata.get('branch_transfers'), []);
    assert.equal(pool.battery_metadata.get('system_meta')?.resetDateIST, res.todayIST);
    assert.equal(pool.battery_metadata.get('system_meta')?.resetEpoch, res.resetEpoch);

    // Verify NO protected key was sent in payload and ALL survived verbatim
    for (const [k, v] of Object.entries(protectedState)) {
      assert.equal(payloadMeta.has(k), false, `Protected key ${k} must NOT be sent in reset payload`);
      assert.deepEqual(pool.battery_metadata.get(k), v, `Protected key ${k} must survive factoryResetAllData`);
    }

    assert.equal(pool.getTotalActiveLocks(), 0);
    assert.equal(pool.checkedOutCount, 0);
  } finally {
    ctx.cleanup();
  }
});

test('P0-4.3 #54 [SIMULATED PG]: factoryResetCategoryData(charger) resets every charger-specific key while preserving all unrelated categories and protected keys', async () => {
  const ctx = setupIsolatedEnv();
  try {
    const pool = createHighFidelitySimulatedPgPool({ lockTimeoutMs: 100 });
    // Charger-specific keys (MUST all be reset)
    pool.battery_metadata.set('charger_ledgers', { '27-12-2026': { date: '27-12-2026', branchId: 'chandravadni_naka', inStock: { c1: 8 } } });
    pool.battery_metadata.set('charger_columns', [{ id: 'custom_chg_54', name: 'Old Charger Col' }]);
    pool.battery_metadata.set('charger_serials', { 'CHG-54': { serialNo: 'CHG-54', modelId: 'c1' } });
    pool.battery_metadata.set('charger_boxes', {
      box_54: { id: 'box_54', boxCode: 'BX-54', branchId: 'chandravadni_naka', status: 'full', serials: ['CHG-54'] },
    });
    pool.battery_metadata.set('charger_box_transactions', [
      { id: 'btx_54', boxId: 'box_54', type: 'create', createdAt: '2026-12-27T00:00:00.000Z' },
    ]);
    pool.battery_metadata.set('charger_records', { 'chandravadni_naka::27-12-2026': { id: 'cr_54' } });

    // Unrelated categories (MUST remain untouched)
    const untouchedMeta: Record<string, any> = {
      columns: [{ id: 'keep_bat_col', name: 'Keep Battery Col' }],
      team_members: [{ id: 'keep_tm_54', name: 'Keep Member' }],
      vehicle_ledgers: { '27-12-2026': { date: '27-12-2026', branchId: 'chandravadni_naka', inStock: { v1: 2 } } },
      vehicle_columns: [{ id: 'keep_veh_col', name: 'Keep Vehicle Col' }],
      vehicle_serials: { 'VEH-54': { serialNo: 'VEH-54', modelId: 'v1' } },
      vehicle_records: { 'chandravadni_naka::27-12-2026': { id: 'vr_54' } },
      chassis_ledgers: { 'vehicle_factory::27-12-2026': { date: '27-12-2026', branchId: 'vehicle_factory' } },
      chassis_columns: [{ id: 'keep_chs_col', name: 'Keep Chassis Col' }],
      chassis_serials: { 'CHS-54': { serialNo: 'CHS-54' } },
      motor_ledgers: { 'vehicle_factory::27-12-2026': { date: '27-12-2026', branchId: 'vehicle_factory' } },
      motor_columns: [{ id: 'keep_mtr_col', name: 'Keep Motor Col' }],
      motor_serials: { 'MTR-54': { serialNo: 'MTR-54' } },
      controller_ledgers: { 'vehicle_factory::27-12-2026': { date: '27-12-2026', branchId: 'vehicle_factory' } },
      controller_columns: [{ id: 'keep_ctl_col', name: 'Keep Controller Col' }],
      controller_serials: { 'CTL-54': { serialNo: 'CTL-54' } },
      manufacturing_logs: { mfg_54: { id: 'mfg_54' } },
    };
    for (const [k, v] of Object.entries(untouchedMeta)) {
      pool.battery_metadata.set(k, clone(v));
    }
    pool.battery_metadata.set('branch_transfers', [
      { id: 'tr_chg_54', category: 'charger' },
      { id: 'tr_bat_54', category: 'battery' },
      { id: 'tr_veh_54', category: 'vehicle' },
    ]);
    pool.stock_records.set('27-12-2026', { date: '27-12-2026', branchId: 'chandravadni_naka', inStock: { m1: 4 } });
    pool.battery_serials.set('BAT-KEEP-54', { serialNo: 'BAT-KEEP-54', modelId: 'm1', branchId: 'chandravadni_naka' });

    const protectedMeta: Record<string, any> = {
      admin_credentials: { hash: 'keep-admin-54' },
      branch_credentials: { chandravadni_naka: { hash: 'keep-branch-54' } },
      session_secrets: { legacy: 'keep-legacy-54' },
      session_signing_secrets: { current: 'keep-signing-54' },
      backup_meta: { lastBackupAt: '2026-12-27T00:00:00.000Z' },
      backup_schedule_meta: { lastRunMonth: '2026-12' },
    };
    for (const [k, v] of Object.entries(protectedMeta)) {
      pool.battery_metadata.set(k, clone(v));
    }

    __setDbAdaptersForTesting({
      pgPool: pool as any,
      isPostgresConnected: true,
      supabaseClient: null,
      isSupabaseReady: false,
    });

    const res = await factoryResetCategoryData('charger', { confirmed: true, confirmationPhrase: 'RESET CATEGORY' });
    assert.equal(res.success, true);

    // Every charger-specific key must be reset
    const freshChgLedgers = pool.battery_metadata.get('charger_ledgers');
    assert.equal('27-12-2026' in freshChgLedgers, false, 'Old charger ledger must be cleared');
    assert.ok(Object.values<any>(freshChgLedgers).every((v) => v.isAutoGenerated === true));
    assert.deepEqual(pool.battery_metadata.get('charger_columns'), DEFAULT_CHARGER_COLUMNS);
    assert.deepEqual(pool.battery_metadata.get('charger_serials'), {});
    assert.deepEqual(pool.battery_metadata.get('charger_boxes'), {});
    assert.deepEqual(pool.battery_metadata.get('charger_box_transactions'), []);
    assert.deepEqual(pool.battery_metadata.get('charger_records'), {});

    // Only charger transfers removed; battery and vehicle transfers preserved
    assert.deepEqual(
      pool.battery_metadata.get('branch_transfers').map((t: any) => t.id),
      ['tr_bat_54', 'tr_veh_54']
    );

    // Every unrelated category key and battery stock/serial table untouched
    for (const [k, v] of Object.entries(untouchedMeta)) {
      assert.deepEqual(pool.battery_metadata.get(k), v, `Unrelated key ${k} must remain untouched`);
    }
    assert.equal(pool.stock_records.get('27-12-2026')?.inStock?.m1, 4);
    assert.equal(pool.battery_serials.get('BAT-KEEP-54')?.serialNo, 'BAT-KEEP-54');

    // Protected keys untouched
    for (const [k, v] of Object.entries(protectedMeta)) {
      assert.deepEqual(pool.battery_metadata.get(k), v, `Protected key ${k} must remain untouched`);
    }
    assert.equal(pool.getTotalActiveLocks(), 0);
    assert.equal(pool.checkedOutCount, 0);
  } finally {
    ctx.cleanup();
  }
});

test('P0-4.3 #55 [SIMULATED PG + LOCAL JSON]: backup_meta and all protected metadata survive both replace and merge restore attempts', async () => {
  // 1. Simulated PostgreSQL replace & merge restore
  const ctxPg = setupIsolatedEnv();
  try {
    const pool = createHighFidelitySimulatedPgPool({ lockTimeoutMs: 100 });
    const protectedPg: Record<string, any> = {
      admin_credentials: { hash: 'live-admin-55' },
      branch_credentials: { chandravadni_naka: { hash: 'live-branch-55' } },
      session_secrets: { legacy: 'live-legacy-55' },
      session_signing_secrets: { current: 'live-signing-55' },
      backup_meta: { lastBackupAt: '2026-12-27T12:00:00.000Z', cloudKey: 'live-backup-55' },
      backup_schedule_meta: { lastRunMonth: '2026-12' },
      reset_epoch: { epoch: '2026-12-01T00:00:00.000Z' },
      reset_date_ist: { date: '01-12-2026' },
    };
    for (const [k, v] of Object.entries(protectedPg)) {
      pool.battery_metadata.set(k, clone(v));
    }
    pool.stock_records.set('27-12-2026', { date: '27-12-2026', branchId: 'chandravadni_naka', inStock: { m1: 2 } });

    __setDbAdaptersForTesting({
      pgPool: pool as any,
      isPostgresConnected: true,
      supabaseClient: null,
      isSupabaseReady: false,
    });

    const poisonedSnapshot = {
      version: 1,
      app: 'battery-stock-register',
      state: {
        records: { '28-12-2026': { date: '28-12-2026', branchId: 'chandravadni_naka', inStock: { m1: 9 } } },
        serials: {},
        columns: DEFAULT_BATTERY_COLUMNS,
        // Attempt to smuggle protected keys inside snapshot state
        backupMeta: { lastBackupAt: '1999-01-01T00:00:00.000Z', cloudKey: 'evil' },
        backup_meta: { lastBackupAt: '1999-01-01T00:00:00.000Z', cloudKey: 'evil' },
        backup_schedule_meta: { lastRunMonth: '1999-01' },
        adminCredentials: { hash: 'evil-admin' },
        branchCredentials: { chandravadni_naka: { hash: 'evil-branch' } },
        sessionSecrets: { legacy: 'evil-legacy' },
        sessionSigningSecrets: { current: 'evil-signing' },
        resetEpoch: '1999-01-01T00:00:00.000Z',
        resetDateIST: '01-01-1999',
      },
    };

    for (const mode of ['replace', 'merge'] as const) {
      const r = await restoreFullDatabaseSnapshot(poisonedSnapshot, { mode });
      assert.equal(r.success, true, `PG ${mode} restore should succeed while ignoring protected keys`);
      for (const [k, v] of Object.entries(protectedPg)) {
        assert.deepEqual(pool.battery_metadata.get(k), v, `PG ${mode} restore must preserve ${k}`);
      }
      // Verify NO query ever wrote any protected key into battery_metadata
      const badWrite = pool.queryLog.find(
        (q) =>
          /(?:INSERT INTO|UPDATE)\s+battery_metadata/i.test(q.sql) &&
          Object.prototype.hasOwnProperty.call(protectedPg, String(q.params?.[0] ?? ''))
      );
      assert.equal(badWrite, undefined, `PG ${mode} restore must never write protected key ${badWrite?.params?.[0]}`);
    }
    assert.equal(pool.getTotalActiveLocks(), 0);
    assert.equal(pool.checkedOutCount, 0);
  } finally {
    ctxPg.cleanup();
  }

  // 2. Local JSON replace & merge restore
  const ctxLocal = setupIsolatedEnv();
  try {
    const dbPath = ctxLocal.dbFile;
    const initialLocal = {
      records: { '27-12-2026': { date: '27-12-2026', branchId: 'chandravadni_naka', inStock: { m1: 1 } } },
      serials: {},
      columns: DEFAULT_BATTERY_COLUMNS,
      adminCredentials: { hash: 'local-admin-55' },
      branchCredentials: { chandravadni_naka: { hash: 'local-branch-55' } },
      sessionSecrets: { legacy: 'local-legacy-55' },
      sessionSigningSecrets: { current: 'local-signing-55' },
      // Actual storage key used by readBackupScheduleMeta() in local JSON mode is backupMeta
      backupMeta: { lastBackupAt: '2026-12-27T18:00:00.000Z', cloudKey: 'local-backup-55' },
      backupScheduleMeta: { lastRunMonth: '2026-12', lastStatus: 'ok' },
      resetEpoch: '2026-12-01T00:00:00.000Z',
      resetDateIST: '01-12-2026',
    };
    fs.writeFileSync(dbPath, JSON.stringify(initialLocal, null, 2));
    __setDbAdaptersForTesting({
      pgPool: null,
      isPostgresConnected: false,
      supabaseClient: null,
      isSupabaseReady: false,
    });
    __setLocalDataFileForTesting(dbPath);

    const poisonedLocalSnap = {
      version: 1,
      app: 'battery-stock-register',
      state: {
        records: { '28-12-2026': { date: '28-12-2026', branchId: 'chandravadni_naka', inStock: { m1: 6 } } },
        serials: {},
        columns: DEFAULT_BATTERY_COLUMNS,
        adminCredentials: { hash: 'evil' },
        branchCredentials: { chandravadni_naka: { hash: 'evil' } },
        sessionSecrets: { legacy: 'evil' },
        sessionSigningSecrets: { current: 'evil' },
        backupMeta: { lastBackupAt: '1999-01-01T00:00:00.000Z', cloudKey: 'evil' },
        backupScheduleMeta: { lastRunMonth: '1999-01', lastStatus: 'evil' },
        backup_schedule_meta: { lastRunMonth: '1999-01', lastStatus: 'evil' },
        resetEpoch: '1999-01-01T00:00:00.000Z',
        resetDateIST: '01-01-1999',
      },
    };

    for (const mode of ['replace', 'merge'] as const) {
      const r = await restoreFullDatabaseSnapshot(poisonedLocalSnap, { mode });
      assert.equal(r.success, true, `Local ${mode} restore should succeed while ignoring protected keys`);
      const after = JSON.parse(fs.readFileSync(dbPath, 'utf-8'));
      assert.deepEqual(after.backupMeta, initialLocal.backupMeta, `Local ${mode} restore must preserve backupMeta`);
      assert.deepEqual(
        after.backupScheduleMeta,
        initialLocal.backupScheduleMeta,
        `Local ${mode} restore must preserve backupScheduleMeta`
      );
      assert.equal(
        after.backup_schedule_meta,
        undefined,
        `Local ${mode} restore must not inject backup_schedule_meta`
      );
      assert.deepEqual(after.adminCredentials, initialLocal.adminCredentials);
      assert.deepEqual(after.branchCredentials, initialLocal.branchCredentials);
      assert.deepEqual(after.sessionSecrets, initialLocal.sessionSecrets);
      assert.deepEqual(after.sessionSigningSecrets, initialLocal.sessionSigningSecrets);
      assert.equal(after.resetEpoch, initialLocal.resetEpoch);
      assert.equal(after.resetDateIST, initialLocal.resetDateIST);
    }
  } finally {
    ctxLocal.cleanup();
  }
});

test('P0-6 [PURGE SERIAL-LESS REGRESSION]: removes unbacked opening stock even with historical dispatched serials, syncs duplicate latest dates, emits synthetic tombstones, and reconciles vehicle colourLedger', async () => {
  const ctx = setupIsolatedEnv();
  const dispatchedHist = makeSerial({
    serialNo: 'BAT-HIST-DISP-1',
    branchId: 'chandravadni_naka',
    modelId: '60x24_flat',
    status: 'dispatched',
    inwardDate: '10-12-2026',
    outwardDate: '12-12-2026',
    history: [
      { id: 'h1', type: 'in', date: '10-12-2026', branchId: 'chandravadni_naka', timestamp: '2026-12-10T10:00:00.000Z' },
      { id: 'h2', type: 'out', date: '12-12-2026', branchId: 'chandravadni_naka', timestamp: '2026-12-12T10:00:00.000Z' },
    ],
  });
  const activeReal = makeSerial({
    serialNo: 'BAT-REAL-ACTIVE-1',
    branchId: 'chandravadni_naka',
    modelId: '60x24_flat',
    status: 'in_stock',
    inwardDate: '10-12-2026',
    history: [
      { id: 'h3', type: 'in', date: '10-12-2026', branchId: 'chandravadni_naka', timestamp: '2026-12-10T10:05:00.000Z' },
    ],
  });
  const synthBat = makeSerial({
    serialNo: 'AUTO-OUT-777',
    branchId: 'chandravadni_naka',
    modelId: '60x24_flat',
    status: 'in_stock',
    autoGenerated: true,
  });
  const histRec = makeBatteryDayRecord({
    date: '10-12-2026',
    branchId: 'chandravadni_naka',
    stock: { '60x24_flat': 0 },
    inStock: { '60x24_flat': 2 },
  });
  const latestRec = makeBatteryDayRecord({
    date: '30-12-2026',
    branchId: 'chandravadni_naka',
    stock: { '60x24_flat': 11, '60x30_flat': 4 },
    inStock: { '60x24_flat': 0, '60x30_flat': 0 },
    outStock: { '60x24_flat': 0, '60x30_flat': 0 },
    isAutoGenerated: true,
  });
  const dupLatestRec = makeBatteryDayRecord({
    date: '30-12-2026',
    branchId: 'chandravadni_naka',
    stock: { '60x24_flat': 11, '60x30_flat': 4 },
    inStock: { '60x24_flat': 0, '60x30_flat': 0 },
    outStock: { '60x24_flat': 0, '60x30_flat': 0 },
    isAutoGenerated: false,
  });
  const otherBranchRec = makeBatteryDayRecord({
    date: '30-12-2026',
    branchId: 'morar',
    stock: { '60x24_flat': 5 },
    inStock: { '60x24_flat': 0 },
    outStock: { '60x24_flat': 0 },
  });

  const vehicleSerial = makeSerial({
    serialNo: 'VEPL-CLR-1',
    branchId: 'chandravadni_naka',
    modelId: 'vepl_max',
    batchNo: 'Black',
    status: 'in_stock',
  });
  const vehicleLedger = {
    '30-12-2026': makeBatteryDayRecord({
      date: '30-12-2026',
      branchId: 'chandravadni_naka',
      stock: { vepl_max: 1 },
      inStock: { vepl_max: 0 },
      outStock: { vepl_max: 0 },
      colourLedger: {
        vepl_max: {
          Black: { opening: 0, in: 0, out: 0 },
          Red: { opening: 1, in: 0, out: 0 },
        },
      },
    }),
  };

  const sb = createSimulatedSupabaseWithAtomicRpc({
    initialBatterySerials: {
      'BAT-HIST-DISP-1': dispatchedHist,
      'BAT-REAL-ACTIVE-1': activeReal,
      'AUTO-OUT-777': synthBat,
    },
    initialStockRecords: {
      '10-12-2026': histRec,
      '30-12-2026': latestRec,
      'chandravadni_naka::30-12-2026': dupLatestRec,
      'morar::30-12-2026': otherBranchRec,
    },
    initialMetadata: {
      vehicle_serials: { 'VEPL-CLR-1': vehicleSerial },
      vehicle_ledgers: vehicleLedger,
    },
  });

  try {
    __setDbAdaptersForTesting({
      pgPool: null,
      isPostgresConnected: false,
      supabaseClient: sb.client,
      isSupabaseReady: true,
    });

    const rep = await generateReconciliationReport({
      categories: ['battery', 'vehicle'],
      branchId: 'chandravadni_naka',
    });

    const res = await applyReconciliationWithReport({
      confirmedByAdmin: true,
      categories: ['battery', 'vehicle'],
      branchId: 'chandravadni_naka',
      purgeSerialLess: true,
      allowDestructivePurge: true,
      confirmationText: 'DELETE',
      reportId: rep.reportId,
      expectedSnapshotVersion: rep.snapshotVersion,
      requireSnapshotMatch: true,
      adminUserId: 'admin',
      reason: 'Regression test for full serial-less stock deletion',
    });

    // Historical inward record must remain untouched
    assert.equal(sb.stockStore.get('10-12-2026').inStock['60x24_flat'], 2);

    // Both latest-date rows must be purged to exact active serial counts and locked against auto-sync resurrection
    for (const k of ['30-12-2026', 'chandravadni_naka::30-12-2026']) {
      const rec = sb.stockStore.get(k);
      assert.equal(rec.stock['60x24_flat'], 1, `${k} 60x24_flat must match 1 real active serial`);
      assert.equal(rec.stock['60x30_flat'], 0, `${k} 60x30_flat must be purged to 0`);
      assert.equal(rec.hasManualOpeningOverride, true, `${k} must set hasManualOpeningOverride=true`);
      assert.equal(rec.isAutoGenerated, false, `${k} must set isAutoGenerated=false`);
    }

    // Other branch must be untouched due to branchId filter
    assert.equal(sb.stockStore.get('morar::30-12-2026').stock['60x24_flat'], 5);

    // Synthetic serial deleted & tombstoned inside the atomic RPC payload
    assert.equal(sb.serialStore.has('AUTO-OUT-777'), false);
    assert.ok(
      sb.tombstoneStore.some((t) => t.entityKey === 'AUTO-OUT-777' && t.category === 'battery'),
      'Deleted synthetic serial must receive a sync tombstone'
    );

    // Vehicle colourLedger must match active serial colour even though model total was already 1
    const vRec = sb.metaStore.get('vehicle_ledgers')['30-12-2026'];
    assert.equal(vRec.colourLedger.vepl_max.Black.opening, 1);
    assert.equal(vRec.colourLedger.vepl_max.Red.opening, 0);
    assert.ok((res.purged?.purgedStockEntries.length || 0) >= 3);
  } finally {
    ctx.cleanup();
  }
});
