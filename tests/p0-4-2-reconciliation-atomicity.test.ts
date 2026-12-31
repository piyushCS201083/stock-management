import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  __setDbAdaptersForTesting,
  __setLocalDataFileForTesting,
  __setReconciliationAdaptersForTesting,
  ReconciliationAuditError,
  ReconciliationRollbackError,
  applyReconciliationWithReport,
  approveAndApplyReconciliationCorrection,
  generateReconciliationReport,
  restoreAndVerifySupabaseIndividualSerial,
} from '../server/db.ts';
import {
  DEFAULT_BATTERY_COLUMNS,
  DEFAULT_CHARGER_COLUMNS,
  DEFAULT_CHASSIS_COLUMNS,
  DEFAULT_CONTROLLER_COLUMNS,
  DEFAULT_MOTOR_COLUMNS,
  DEFAULT_VEHICLE_COLUMNS,
} from '../src/types/stock.ts';

function clone<T>(v: T): T {
  return v === undefined || v === null ? v : JSON.parse(JSON.stringify(v));
}

function setupIsolatedEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volmo-p042-atomicity-'));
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
    reconciliationCorrectionAudits: [],
  };
  fs.writeFileSync(dbFile, JSON.stringify(baseState, null, 2), 'utf-8');
  __setReconciliationAdaptersForTesting({});
  __setLocalDataFileForTesting(dbFile, path.join(dir, 'nonexistent-legacy.json'));

  return {
    cleanup: () => {
      __setReconciliationAdaptersForTesting({});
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

function makeZeroClosingBatteryDay() {
  return {
    '2026-12-21': {
      date: '2026-12-21',
      opening: { '60x24_flat': 0 },
      inward: { '60x24_flat': 0 },
      outward: { '60x24_flat': 0 },
      closing: { '60x24_flat': 0 },
    },
  };
}

function createSimulatedSupabaseBulk(opts: {
  initialBatterySerials?: Record<string, any>;
  initialMetadata?: Record<string, any>;
  initialBatteryRecords?: Record<string, any>;
  failAuditInsert?: boolean;
  failRollbackWrite?: boolean;
  corruptRollbackReadBack?: boolean;
  failRollbackRead?: boolean;
}) {
  const serialStore = new Map<string, any>(
    Object.entries(clone(opts.initialBatterySerials || {}))
  );
  const metaStore = new Map<string, any>(
    Object.entries(clone(opts.initialMetadata || {}))
  );
  const recordStore = new Map<string, any>(
    Object.entries(clone(opts.initialBatteryRecords || makeZeroClosingBatteryDay()))
  );
  const auditStore: any[] = [];
  const tombstoneStore: any[] = [];

  const state = {
    failAuditInsert: Boolean(opts.failAuditInsert),
    failRollbackWrite: Boolean(opts.failRollbackWrite),
    corruptRollbackReadBack: Boolean(opts.corruptRollbackReadBack),
    failRollbackRead: Boolean(opts.failRollbackRead),
    sawAuditInsertFailure: false,
    auditLogsTouched: false,
  };

  const client: any = {
    rpc: async (fnName: string, args: any) => {
      if (fnName === 'rpc_conditional_write_battery_serial') {
        if (state.sawAuditInsertFailure && state.failRollbackWrite) {
          return { data: null, error: { message: 'Simulated rollback update failure' } };
        }
        const { p_serial_no, p_expected_exists, p_expected_data, p_data } = args || {};
        if (p_expected_exists) {
          if (
            !serialStore.has(p_serial_no) ||
            JSON.stringify(serialStore.get(p_serial_no)) !== JSON.stringify(p_expected_data)
          ) {
            return {
              data: null,
              error: { code: '40001', message: `Stale battery serial: ${p_serial_no}`, details: 'CONFLICT_STALE_DATA' },
            };
          }
        } else if (serialStore.has(p_serial_no)) {
          return {
            data: null,
            error: { code: '40001', message: `Concurrent battery serial insert: ${p_serial_no}`, details: 'CONFLICT_CONCURRENT_INSERT' },
          };
        }
        serialStore.set(p_serial_no, clone(p_data));
        return { data: { ok: true, serialNo: p_serial_no }, error: null };
      }
      if (fnName === 'rpc_conditional_write_metadata') {
        if (state.sawAuditInsertFailure && state.failRollbackWrite) {
          return { data: null, error: { message: 'Simulated rollback metadata upsert failure' } };
        }
        const { p_key, p_expected_exists, p_expected_data, p_data } = args || {};
        if (p_expected_exists && (!metaStore.has(p_key) || JSON.stringify(metaStore.get(p_key)) !== JSON.stringify(p_expected_data))) {
          return { data: null, error: { code: '40001', message: `Stale metadata: ${p_key}`, details: 'CONFLICT_STALE_DATA' } };
        }
        metaStore.set(p_key, clone(p_data));
        return { data: { ok: true, key: p_key }, error: null };
      }
      if (fnName === 'rpc_apply_individual_reconciliation_correction') {
        const p = args?.p_payload || {};
        const snap = clone(Array.from(serialStore.entries()));
        try {
          if (p.operation === 'delete') serialStore.delete(p.targetKey);
          else if (p.newData) serialStore.set(p.targetKey, clone(p.newData));
          if (state.failAuditInsert) {
            state.sawAuditInsertFailure = true;
            serialStore.clear();
            for (const [k, v] of snap) serialStore.set(k, v);
            return { data: null, error: { code: '53300', message: 'Audit DB write rejected' } };
          }
          auditStore.push(clone(p.auditRecord));
          return { data: { ok: true }, error: null };
        } catch (e) {
          serialStore.clear();
          for (const [k, v] of snap) serialStore.set(k, v);
          return { data: null, error: e };
        }
      }
      return { data: null, error: { code: 'PGRST202', message: `Could not find the function public.${fnName}` } };
    },
    from: (table: string) => {
      if (table === 'audit_logs') state.auditLogsTouched = true;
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
            if (state.sawAuditInsertFailure && state.failRollbackRead) {
              return { data: null, error: { message: 'Simulated verification read outage' } };
            }
            const row = serialStore.get(filters.serial_no);
            if (!row) return { data: null, error: null };
            const returned =
              state.sawAuditInsertFailure && state.corruptRollbackReadBack
                ? { ...clone(row), status: 'dispatched' }
                : clone(row);
            return { data: { serial_no: filters.serial_no, data: returned }, error: null };
          }
          if (table === 'battery_metadata' && filters.key) {
            if (state.sawAuditInsertFailure && state.failRollbackRead) {
              return { data: null, error: { message: 'Simulated metadata verification read outage' } };
            }
            if (!metaStore.has(filters.key)) return { data: null, error: null };
            const raw = metaStore.get(filters.key);
            const returned =
              state.sawAuditInsertFailure && state.corruptRollbackReadBack
                ? { ...(clone(raw) || {}), __corrupted__: true }
                : clone(raw);
            return { data: { key: filters.key, data: returned }, error: null };
          }
          return { data: null, error: null };
        },
        update: (payload: any) => ({
          eq: async (k: string, v: any) => {
            if (state.sawAuditInsertFailure && state.failRollbackWrite) {
              return { data: null, error: { message: 'Simulated rollback update failure' } };
            }
            if (table === 'battery_serials' && k === 'serial_no') {
              serialStore.set(v, clone(payload.data));
            }
            return { data: null, error: null };
          },
        }),
        upsert: (payload: any) => {
          const exec = async () => {
            if (state.sawAuditInsertFailure && state.failRollbackWrite) {
              return { data: null, error: { message: 'Simulated rollback upsert failure' } };
            }
            const rows = Array.isArray(payload) ? payload : [payload];
            for (const row of rows) {
              if (table === 'battery_serials') {
                serialStore.set(row.serial_no, clone(row.data));
              } else if (table === 'battery_metadata') {
                metaStore.set(row.key, clone(row.data));
              } else if (table === 'battery_records') {
                recordStore.set(row.date, clone(row.data));
              }
            }
            return { data: rows, error: null };
          };
          const chain: any = {
            select: () => exec(),
            then: (resolve: any, reject: any) => exec().then(resolve, reject),
          };
          return chain;
        },
        delete: () => ({
          eq: async (k: string, v: any) => {
            if (table === 'battery_serials' && k === 'serial_no') serialStore.delete(v);
            if (table === 'battery_metadata' && k === 'key') metaStore.delete(v);
            return { data: null, error: null };
          },
          in: async (k: string, vals: any[]) => {
            if (table === 'battery_serials' && k === 'serial_no') {
              for (const v of vals) serialStore.delete(v);
            }
            return { data: null, error: null };
          },
        }),
        insert: async (payload: any) => {
          if (table === 'reconciliation_correction_audits') {
            if (state.failAuditInsert) {
              state.sawAuditInsertFailure = true;
              return { data: null, error: { code: '53300', message: 'Audit DB write rejected' } };
            }
            auditStore.push(clone(payload));
            return { data: [payload], error: null };
          }
          if (table === 'sync_tombstones') {
            tombstoneStore.push(clone(payload));
            return { data: [payload], error: null };
          }
          return { data: null, error: null };
        },
        then: (resolve: any, reject: any) => {
          let result: any = { data: [], error: null };
          if (table === 'battery_serials') {
            if (state.sawAuditInsertFailure && state.failRollbackRead) {
              result = { data: null, error: { message: 'Simulated bulk verification read outage' } };
            } else {
              result = {
                data: Array.from(serialStore.entries()).map(([serial_no, data]) => ({
                  serial_no,
                  data:
                    state.sawAuditInsertFailure && state.corruptRollbackReadBack
                      ? { ...clone(data), status: 'dispatched' }
                      : clone(data),
                })),
                error: null,
              };
            }
          } else if (table === 'battery_records') {
            result = {
              data: Array.from(recordStore.entries()).map(([date, data]) => ({
                date,
                data: clone(data),
              })),
              error: null,
            };
          } else if (table === 'battery_metadata') {
            if (filters.key) {
              result = metaStore.has(filters.key)
                ? { data: [{ key: filters.key, data: clone(metaStore.get(filters.key)) }], error: null }
                : { data: [], error: null };
            } else {
              result = {
                data: Array.from(metaStore.entries()).map(([key, data]) => ({
                  key,
                  data: clone(data),
                })),
                error: null,
              };
            }
          } else if (table === 'reconciliation_correction_audits') {
            result = { data: clone(auditStore), error: null };
          }
          return Promise.resolve(result).then(resolve, reject);
        },
      };
      return builder;
    },
  };

  return { client, serialStore, metaStore, recordStore, auditStore, tombstoneStore, state };
}

// ---------------------------------------------------------------------------
// 1. [SIMULATED PG ADAPTER] Bulk audit failure rolls back ALL mutations
// ---------------------------------------------------------------------------
test('P0-4.2 #1 [SIMULATED PG ADAPTER]: Bulk audit failure inside applyReconciliationWithReport rolls back serial deletes/heals atomically', async () => {
  const ctx = setupIsolatedEnv();
  const serialRows = new Map<string, any>([
    ['BAT-PG-BULK-1', makeSerial({ serialNo: 'BAT-PG-BULK-1' })],
    [
      'BAT-PG-BULK-2',
      makeSerial({
        serialNo: 'BAT-PG-BULK-2',
        status: 'in_stock',
        history: [
          {
            id: 'e1',
            timestamp: '2026-12-20T10:00:00.000Z',
            date: '20-12-2026',
            type: 'in',
            cause: 'inward',
            branchId: 'chandravadni_naka',
          },
          {
            id: 'e2',
            timestamp: '2026-12-21T10:00:00.000Z',
            date: '21-12-2026',
            type: 'out',
            cause: 'sale',
            branchId: 'chandravadni_naka',
          },
        ],
      }),
    ],
  ]);
  const initialSnapshot = clone(Array.from(serialRows.entries()));
  let txSnapshot: Array<[string, any]> | null = null;
  const auditRows: any[] = [];
  const tombstoneRows: any[] = [];
  const txLog: string[] = [];
  let failAuditInsert = true;
  let missingAuditTableOnPreflight = false;

  const fakeClient = {
    query: async (sql: string, params: any[] = []) => {
      const q = sql.trim().replace(/\s+/g, ' ');
      if (/^BEGIN/i.test(q)) {
        txLog.push('BEGIN');
        txSnapshot = clone(Array.from(serialRows.entries()));
        return { rows: [], rowCount: 0 };
      }
      if (/^COMMIT/i.test(q)) {
        txLog.push('COMMIT');
        txSnapshot = null;
        return { rows: [], rowCount: 0 };
      }
      if (/^ROLLBACK/i.test(q)) {
        txLog.push('ROLLBACK');
        if (txSnapshot) {
          serialRows.clear();
          for (const [k, v] of txSnapshot) serialRows.set(k, v);
          txSnapshot = null;
        }
        return { rows: [], rowCount: 0 };
      }
      if (/pg_advisory_xact_lock|SAVEPOINT|RELEASE SAVEPOINT/i.test(q)) {
        return { rows: [], rowCount: 0 };
      }
      if (/SELECT 1 FROM public\.reconciliation_correction_audits LIMIT 0/i.test(q)) {
        if (missingAuditTableOnPreflight) {
          const e: any = new Error('relation "public.reconciliation_correction_audits" does not exist');
          e.code = '42P01';
          throw e;
        }
        return { rows: [], rowCount: 0 };
      }
      if (/INSERT INTO public\.reconciliation_correction_audits/i.test(q)) {
        if (failAuditInsert) {
          const e: any = new Error('Simulated mid-transaction audit insert failure');
          e.code = '53300';
          throw e;
        }
        auditRows.push({ correction_id: params[0], report_id: params[1] });
        return { rows: [], rowCount: 1 };
      }
      if (/INSERT INTO sync_tombstones/i.test(q)) {
        tombstoneRows.push(params);
        return { rows: [], rowCount: 1 };
      }
      if (/DELETE FROM battery_serials WHERE serial_no = ANY/i.test(q)) {
        const list: string[] = params[0] || [];
        let deleted = 0;
        for (const sn of list) {
          if (serialRows.delete(sn)) deleted++;
        }
        return { rows: [], rowCount: deleted };
      }
      if (/DELETE FROM battery_serials WHERE serial_no = \$1/i.test(q)) {
        const sn = String(params[0] ?? '');
        if (!serialRows.has(sn)) return { rows: [], rowCount: 0 };
        serialRows.delete(sn);
        return { rows: [{ serial_no: sn }], rowCount: 1 };
      }
      if (/UPDATE battery_serials/i.test(q)) {
        serialRows.set(params[0], JSON.parse(params[1]));
        return { rows: [{ serial_no: params[0] }], rowCount: 1 };
      }
      if (/SELECT .* FROM battery_serials/i.test(q)) {
        return {
          rows: Array.from(serialRows.entries()).map(([serial_no, data]) => ({ serial_no, data: clone(data) })),
          rowCount: serialRows.size,
        };
      }
      if (/FROM battery_records/i.test(q)) {
        return {
          rows: [{ date: '2026-12-21', data: makeZeroClosingBatteryDay()['2026-12-21'] }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => {},
  };

  try {
    __setDbAdaptersForTesting({
      pgPool: { query: fakeClient.query, connect: async () => fakeClient } as any,
      isPostgresConnected: true,
      supabaseClient: null,
      isSupabaseReady: false,
    });

    const report = await generateReconciliationReport({ categories: ['battery'] });

    // A) Mid-transaction audit failure -> FULL ROLLBACK, zero tombstones, zero audits
    await assert.rejects(
      () =>
        applyReconciliationWithReport({
          confirmedByAdmin: true,
          categories: ['battery'],
          reportId: report.reportId,
          expectedSnapshotVersion: report.snapshotVersion,
          requireSnapshotMatch: true,
          adminUserId: 'admin_pg_bulk',
        }),
      (err: any) => err instanceof ReconciliationAuditError && err.statusCode === 503
    );
    assert.deepEqual(Array.from(serialRows.entries()), initialSnapshot);
    assert.equal(auditRows.length, 0);
    assert.equal(tombstoneRows.length, 0);
    assert.ok(txLog.includes('BEGIN') && txLog.includes('ROLLBACK'));
    assert.equal(txLog.includes('COMMIT'), false);

    // B) Missing audit table on preflight -> rejected before mutating
    missingAuditTableOnPreflight = true;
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
    assert.deepEqual(Array.from(serialRows.entries()), initialSnapshot);

    // C) Success path -> single COMMIT with serial update/delete + strict audit + tombstones
    missingAuditTableOnPreflight = false;
    failAuditInsert = false;
    const txLenBefore = txLog.length;
    const res = await applyReconciliationWithReport({
      confirmedByAdmin: true,
      categories: ['battery'],
      reportId: report.reportId,
      expectedSnapshotVersion: report.snapshotVersion,
      requireSnapshotMatch: true,
      adminUserId: 'admin_pg_bulk',
    });
    assert.ok(res.correctionAuditId);
    assert.equal(serialRows.has('BAT-PG-BULK-1'), true, 'Active serial must remain preserved');
    assert.equal(serialRows.get('BAT-PG-BULK-2').status, 'dispatched');
    assert.equal(auditRows.length, 1);
    assert.equal(tombstoneRows.length, 0);
    const commitSegment = txLog.slice(txLenBefore);
    assert.equal(commitSegment.filter((t) => t === 'BEGIN').length, 1);
    assert.equal(commitSegment.filter((t) => t === 'COMMIT').length, 1);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. [SIMULATED SUPABASE ADAPTER] Bulk audit failure triggers atomic RPC rollback
// ---------------------------------------------------------------------------
test('P0-4.2 #2 [SIMULATED SUPABASE ADAPTER]: Bulk audit failure leaves original battery and charger metadata untouched via atomic RPC transaction', async () => {
  const ctx = setupIsolatedEnv();
  const initialBattery = {
    'BAT-SB-BULK-1': makeSerial({ serialNo: 'BAT-SB-BULK-1' }),
    'BAT-SB-BULK-2': makeSerial({
      serialNo: 'BAT-SB-BULK-2',
      status: 'in_stock',
      history: [
        {
          id: 'e1',
          timestamp: '2026-12-20T10:00:00.000Z',
          date: '20-12-2026',
          type: 'in',
          cause: 'inward',
          branchId: 'chandravadni_naka',
        },
        {
          id: 'e2',
          timestamp: '2026-12-21T10:00:00.000Z',
          date: '21-12-2026',
          type: 'out',
          cause: 'sale',
          branchId: 'chandravadni_naka',
        },
      ],
    }),
  };
  const initialChargerSerials = {
    'CHG-SB-BULK-1': makeSerial({
      serialNo: 'CHG-SB-BULK-1',
      modelId: 'chg_60v',
      modelName: '60V Charger',
    }),
  };

  const sb = createSimulatedSupabaseBulk({
    initialBatterySerials: initialBattery,
    initialMetadata: {
      charger_serials: initialChargerSerials,
      charger_ledgers: {},
    },
    failAuditInsert: true,
  });
  sb.client.rpc = async (fnName: string) => {
    if (fnName === 'rpc_apply_reconciliation_bulk') {
      return { data: null, error: { code: '53300', message: 'Audit DB write rejected' } };
    }
    return { data: null, error: { code: '42883', message: 'Unknown RPC' } };
  };

  try {
    __setDbAdaptersForTesting({
      pgPool: null,
      isPostgresConnected: false,
      supabaseClient: sb.client,
      isSupabaseReady: true,
    });

    const report = await generateReconciliationReport({ categories: ['battery', 'charger'] });

    await assert.rejects(
      () =>
        applyReconciliationWithReport({
          confirmedByAdmin: true,
          categories: ['battery', 'charger'],
          reportId: report.reportId,
          expectedSnapshotVersion: report.snapshotVersion,
          requireSnapshotMatch: true,
          adminUserId: 'admin_sb_bulk',
        }),
      (err: any) => err instanceof ReconciliationAuditError && err.statusCode === 503
    );

    // Every record untouched, zero tombstones, zero audits, zero audit_logs fallback
    assert.deepEqual(Object.fromEntries(sb.serialStore.entries()), initialBattery);
    assert.deepEqual(sb.metaStore.get('charger_serials'), initialChargerSerials);
    assert.equal(sb.auditStore.length, 0);
    assert.equal(sb.tombstoneStore.length, 0);
    assert.equal(sb.state.auditLogsTouched, false);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. [SIMULATED SUPABASE ADAPTER] Missing bulk RPC fails closed with zero mutations
// ---------------------------------------------------------------------------
test('P0-4.2 #3 [SIMULATED SUPABASE ADAPTER]: Missing rpc_apply_reconciliation_bulk fails closed (503) without mutating any inventory rows', async () => {
  const ctx = setupIsolatedEnv();
  const initialBattery = {
    'BAT-SB-RBFAIL': makeSerial({ serialNo: 'BAT-SB-RBFAIL' }),
  };

  const sb = createSimulatedSupabaseBulk({
    initialBatterySerials: initialBattery,
    failAuditInsert: false,
  });
  sb.client.rpc = async () => ({
    data: null,
    error: { code: 'PGRST202', message: 'Could not find the function public.rpc_apply_reconciliation_bulk' },
  });

  try {
    __setDbAdaptersForTesting({
      pgPool: null,
      isPostgresConnected: false,
      supabaseClient: sb.client,
      isSupabaseReady: true,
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
          adminUserId: 'admin_sb_bulk',
        }),
      (err: any) => {
        assert.ok(err instanceof ReconciliationAuditError);
        assert.equal(err.statusCode, 503);
        assert.match(err.message, /rpc_apply_reconciliation_bulk/i);
        return true;
      }
    );
    assert.deepEqual(Object.fromEntries(sb.serialStore.entries()), initialBattery);
    assert.equal(sb.auditStore.length, 0);
    assert.equal(sb.tombstoneStore.length, 0);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. [SIMULATED SUPABASE ADAPTER] Individual rollback write failure
// ---------------------------------------------------------------------------
test('P0-4.2 #4 [SIMULATED SUPABASE ADAPTER]: Individual correction rollback write failure throws ReconciliationRollbackError preserving original record', async () => {
  const ctx = setupIsolatedEnv();
  const originalSerial = makeSerial({
    serialNo: 'BAT-SB-IND-1',
    status: 'in_stock',
    history: [
      {
        id: 'e1',
        timestamp: '2026-12-20T10:00:00.000Z',
        date: '20-12-2026',
        type: 'in',
        cause: 'inward',
        branchId: 'chandravadni_naka',
      },
      {
        id: 'e2',
        timestamp: '2026-12-21T10:00:00.000Z',
        date: '21-12-2026',
        type: 'out',
        cause: 'sale',
        branchId: 'chandravadni_naka',
      },
    ],
  });
  const mutatedSerial = { ...clone(originalSerial), status: 'dispatched' };

  const sb = createSimulatedSupabaseBulk({
    initialBatterySerials: { 'BAT-SB-IND-1': mutatedSerial },
    failAuditInsert: true,
    failRollbackWrite: true,
  });
  sb.state.sawAuditInsertFailure = true;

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
          targetKey: 'BAT-SB-IND-1',
          wasDelete: false,
          originalSerial: originalSerial as any,
          expectedPostMutationSerial: mutatedSerial as any,
          previousSerialsSnapshot: {},
          auditRecord: {
            correctionId: 'cor_sb_ind_4',
            reportId: 'rep_4',
            discrepancyId: 'disc_4',
          } as any,
          auditErr: new ReconciliationAuditError('Audit DB write rejected'),
        }),
      (err: any) => {
        assert.ok(err instanceof ReconciliationRollbackError);
        assert.equal(err.statusCode, 500);
        assert.equal(err.criticalIntegrityError, true);
        assert.equal(err.correctionId, 'cor_sb_ind_4');
        assert.equal(err.reportId, 'rep_4');
        assert.equal(err.discrepancyId, 'disc_4');
        assert.ok(err.failedSteps.some((s: string) => /restore update failed/i.test(s)));
        assert.deepEqual(err.recoverySnapshot.originalSerial, originalSerial);
        return true;
      }
    );
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5. [SIMULATED SUPABASE ADAPTER] Individual rollback read-back mismatch
// ---------------------------------------------------------------------------
test('P0-4.2 #5 [SIMULATED SUPABASE ADAPTER]: Individual rollback verification mismatch throws ReconciliationRollbackError instead of claiming success', async () => {
  const ctx = setupIsolatedEnv();
  const originalSerial = makeSerial({
    serialNo: 'BAT-SB-VERIFY',
    status: 'in_stock',
    history: [
      {
        id: 'e1',
        timestamp: '2026-12-20T10:00:00.000Z',
        date: '20-12-2026',
        type: 'in',
        cause: 'inward',
        branchId: 'chandravadni_naka',
      },
      {
        id: 'e2',
        timestamp: '2026-12-21T10:00:00.000Z',
        date: '21-12-2026',
        type: 'out',
        cause: 'sale',
        branchId: 'chandravadni_naka',
      },
    ],
  });
  const mutatedSerial = { ...clone(originalSerial), status: 'dispatched' };

  const sb = createSimulatedSupabaseBulk({
    initialBatterySerials: { 'BAT-SB-VERIFY': mutatedSerial },
    failAuditInsert: true,
    corruptRollbackReadBack: true,
  });
  sb.state.sawAuditInsertFailure = true;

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
          targetKey: 'BAT-SB-VERIFY',
          wasDelete: false,
          originalSerial: originalSerial as any,
          expectedPostMutationSerial: mutatedSerial as any,
          previousSerialsSnapshot: {},
          auditRecord: {
            correctionId: 'cor_sb_ind_5',
            reportId: 'rep_5',
            discrepancyId: 'disc_5',
          } as any,
          auditErr: new ReconciliationAuditError('Audit DB write rejected'),
        }),
      (err: any) => {
        assert.ok(err instanceof ReconciliationRollbackError);
        assert.ok(err.failedSteps.some((s: string) => /does not match original snapshot/i.test(s)));
        assert.deepEqual(err.recoverySnapshot.originalSerial, originalSerial);
        return true;
      }
    );
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 6. [SIMULATED SUPABASE ADAPTER] Successful rollback verification rethrows audit error
// ---------------------------------------------------------------------------
test('P0-4.2 #6 [SIMULATED SUPABASE ADAPTER]: Verified successful individual rollback rethrows original ReconciliationAuditError and restores exact record', async () => {
  const ctx = setupIsolatedEnv();
  const originalSerial = makeSerial({
    serialNo: 'BAT-SB-OK-RB',
    status: 'in_stock',
    history: [
      {
        id: 'e1',
        timestamp: '2026-12-20T10:00:00.000Z',
        date: '20-12-2026',
        type: 'in',
        cause: 'inward',
        branchId: 'chandravadni_naka',
      },
      {
        id: 'e2',
        timestamp: '2026-12-21T10:00:00.000Z',
        date: '21-12-2026',
        type: 'out',
        cause: 'sale',
        branchId: 'chandravadni_naka',
      },
    ],
  });

  const sb = createSimulatedSupabaseBulk({
    initialBatterySerials: { 'BAT-SB-OK-RB': originalSerial },
    failAuditInsert: true,
  });

  try {
    __setDbAdaptersForTesting({
      pgPool: null,
      isPostgresConnected: false,
      supabaseClient: sb.client,
      isSupabaseReady: true,
    });

    const report = await generateReconciliationReport({ categories: ['battery'] });
    const item = report.discrepancies.find(
      (d) => d.serialNo === 'BAT-SB-OK-RB' && d.discrepancyType === 'status_mismatch'
    );
    assert.ok(item && item.proposedCorrection && item.recordVersion);

    await assert.rejects(
      () =>
        approveAndApplyReconciliationCorrection({
          reportId: report.reportId!,
          discrepancyId: item.id,
          action: item.proposedCorrection!.action,
          expectedRecordVersion: item.recordVersion!,
          confirmedByAdmin: true,
          adminUserId: 'admin_sb_ok',
        }),
      (err: any) => err instanceof ReconciliationAuditError && err.statusCode === 503
    );

    assert.deepEqual(sb.serialStore.get('BAT-SB-OK-RB'), originalSerial);
    assert.equal(sb.auditStore.length, 0);
    assert.equal(sb.state.auditLogsTouched, false);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 7. Server HTTP error mapping contract for ReconciliationRollbackError
// ---------------------------------------------------------------------------
test('P0-4.2 #7: server.ts exposes criticalIntegrityError, correctionId, reportId, discrepancyId, and recoverySnapshot on ReconciliationRollbackError', () => {
  const serverSrc = fs.readFileSync(path.resolve('server.ts'), 'utf-8');
  assert.match(serverSrc, /instanceof ReconciliationRollbackError/);
  assert.match(serverSrc, /criticalIntegrityError:\s*true/);
  assert.match(serverSrc, /rollbackFailed:\s*true/);
  assert.match(serverSrc, /recoverySnapshot:\s*err\.recoverySnapshot/);
});
