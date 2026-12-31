import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import {
  __setDbAdaptersForTesting,
  __setLocalDataFileForTesting,
  __setReconciliationAdaptersForTesting,
  adminDeleteBranchTransferWithUndo,
  applyReconciliationWithReport,
  approveAndApplyReconciliationCorrection,
  createBranchTransfer,
  executeVehicleManufacturing,
  factoryResetAllData,
  factoryResetBranchData,
  factoryResetCategoryData,
  generateReconciliationReport,
  getAllChargerSerials,
  getAllManufacturingLogs,
  getAllRecords,
  getAllSerials,
  getBranchTransfers,
  previewFactoryResetCounts,
  purgeSerialLessStockServer,
  reconcileZeroStockAndExcessSerialsServer,
  saveRecordWithStatus,
  saveSerialWithStatus,
} from '../server/db.ts';
import { reconcileBranchCategorySerials } from '../src/utils/storage.ts';
import type { BatterySerialItem, DayRecord, StockCategoryId } from '../src/types/stock.ts';

const MIGRATIONS_DIR = path.resolve('supabase/migrations');

const ALL_PRIOR_MIGRATIONS = [
  '20261122000000_init_stock_register.sql',
  '20261223000000_optimization_indexes_and_tombstones.sql',
  '20261223010000_second_stage_tombstones_and_indexes.sql',
  '20261223020000_keyset_sync_rpc_and_audit.sql',
  '20261224000000_charger_box_inventory.sql',
  '20261227000000_reconciliation_correction_audit.sql',
  '20261227010000_reconciliation_bulk_rpc.sql',
  '20261227020000_conditional_rest_writers_rpc.sql',
  '20261227030000_atomic_maintenance_and_individual_reconciliation_rpc.sql',
  '20261228000000_factory_reset_charger_boxes_and_protected_keys.sql',
  '20261228010000_p0_5_admin_security_hardening.sql',
  '20261228020000_p0_5_password_change_maintenance_lock.sql',
  '20261230000000_strict_serial_enforcement_and_partner_search.sql',
  '20261230010000_complete_serial_less_stock_cleanup.sql',
  '20261230020000_fix_reconciliation_rpc_42p10.sql',
];

const PROTECTION_MIGRATION = '20261231000000_permanent_inventory_data_protection.sql';

const ALL_SIX_CATEGORIES: StockCategoryId[] = [
  'battery',
  'charger',
  'vehicle',
  'chassis',
  'motor',
  'controller',
];

function makeIsolatedLocalEnv(initialDb: Record<string, any> = {}) {
  const prevCache = process.env.LOCAL_DB_CACHE_PATH;
  const prevDbUrl = process.env.DATABASE_URL;
  const prevSupaUrl = process.env.SUPABASE_URL;
  const prevSupaKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inv-protect-'));
  const dbPath = path.join(tmpDir, 'db.json');

  const seed = {
    records: {},
    serials: {},
    columns: [
      { id: '60x24_flat', name: '60x24 Flat', isDefault: true },
      { id: '60x30_flat', name: '60x30 Flat', isDefault: false },
    ],
    chargerLedgers: {},
    chargerSerials: {},
    chargerColumns: [{ id: 'chg_60v', name: '60V Charger', isDefault: true }],
    chargerBoxes: [],
    vehicleLedgers: {},
    vehicleSerials: {},
    vehicleColumns: [{ id: 'veh_pro', name: 'Volmo Pro', isDefault: true }],
    chassisLedgers: {},
    chassisSerials: {},
    chassisColumns: [{ id: 'chs_std', name: 'Std Chassis', isDefault: true }],
    motorLedgers: {},
    motorSerials: {},
    motorColumns: [{ id: 'mtr_1200', name: '1200W Motor', isDefault: true }],
    controllerLedgers: {},
    controllerSerials: {},
    controllerColumns: [{ id: 'ctl_60v', name: '60V Controller', isDefault: true }],
    branchTransfers: [],
    manufacturingLogs: {},
    reconciliationCorrectionAudits: [],
    logs: [],
    ...initialDb,
  };
  fs.writeFileSync(dbPath, JSON.stringify(seed, null, 2), 'utf8');

  process.env.LOCAL_DB_CACHE_PATH = dbPath;
  __setLocalDataFileForTesting(dbPath);
  delete process.env.DATABASE_URL;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  __setDbAdaptersForTesting({
    pgPool: null,
    isPostgresConnected: false,
    supabaseClient: null,
    isSupabaseReady: false,
  });
  __setReconciliationAdaptersForTesting({}, { clearReportCache: true });

  return {
    dbPath,
    tmpDir,
    readRaw: () => JSON.parse(fs.readFileSync(dbPath, 'utf8')),
    cleanup: () => {
      __setReconciliationAdaptersForTesting({}, { clearReportCache: true });
      __setLocalDataFileForTesting(null);
      __setDbAdaptersForTesting({
        pgPool: null,
        isPostgresConnected: false,
        supabaseClient: null,
        isSupabaseReady: false,
      });
      if (prevCache !== undefined) process.env.LOCAL_DB_CACHE_PATH = prevCache;
      else delete process.env.LOCAL_DB_CACHE_PATH;
      if (prevDbUrl !== undefined) process.env.DATABASE_URL = prevDbUrl;
      else delete process.env.DATABASE_URL;
      if (prevSupaUrl !== undefined) process.env.SUPABASE_URL = prevSupaUrl;
      else delete process.env.SUPABASE_URL;
      if (prevSupaKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevSupaKey;
      else delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    },
  };
}

function makeSerial(overrides: Partial<BatterySerialItem> & { serialNo: string }): BatterySerialItem {
  const { modelName, ...rest } = overrides;
  return {
    modelId: '60x24_flat',
    modelName: modelName ?? '',
    branchId: 'chandravadni_naka',
    status: 'in_stock',
    inwardDate: '2026-12-20',
    inwardCause: 'Factory Inward',
    history: [
      {
        id: `h_${overrides.serialNo}`,
        timestamp: '2026-12-20T09:00:00.000Z',
        date: '20-12-2026',
        type: 'in',
        cause: 'Factory Inward',
        branchId: overrides.branchId || 'chandravadni_naka',
      },
    ],
    ...rest,
  };
}

function makeZeroDay(branchId: string, modelId: string, date = '2026-12-21'): DayRecord {
  return {
    branchId,
    date,
    inStock: { [modelId]: 0 },
    outStock: { [modelId]: 0 },
    stock: { [modelId]: 0 },
    inCause: {},
    outCause: {},
  };
}

async function createProtectedPgliteDb(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
    END
    $$;
  `);

  for (const file of ALL_PRIOR_MIGRATIONS) {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    await db.exec(sql);
  }

  const protectionSql = fs.readFileSync(path.join(MIGRATIONS_DIR, PROTECTION_MIGRATION), 'utf8');
  await db.exec(protectionSql);
  // Idempotency check: applying forward migration twice must succeed cleanly
  await db.exec(protectionSql);

  return db;
}

// =========================================================================
// FINAL ACCEPTANCE CRITERION + SCENARIOS 1 & 2 (ALL 6 CATEGORIES)
// 100 active battery serials (plus 25 each for charger, vehicle, chassis,
// motor, controller) with ledger closing = 0 MUST NEVER be deleted.
// =========================================================================
test('PROTECTION ACCEPTANCE #1-#2: 100 active battery serials & 25 per other category with ledger closing = 0 are NEVER deleted', async () => {
  const batSerials: Record<string, BatterySerialItem> = {};
  for (let i = 1; i <= 100; i++) {
    const sn = `BAT-PROT-${String(i).padStart(3, '0')}`;
    batSerials[sn] = makeSerial({ serialNo: sn, branchId: 'chandravadni_naka', modelId: '60x24_flat' });
  }

  const mkCatSerials = (prefix: string, modelId: string, branchId: string, count: number) => {
    const map: Record<string, BatterySerialItem> = {};
    for (let i = 1; i <= count; i++) {
      const sn = `${prefix}-PROT-${String(i).padStart(3, '0')}`;
      map[sn] = makeSerial({ serialNo: sn, branchId, modelId });
    }
    return map;
  };

  const env = makeIsolatedLocalEnv({
    records: { 'chandravadni_naka::2026-12-21': makeZeroDay('chandravadni_naka', '60x24_flat') },
    serials: batSerials,
    chargerLedgers: { 'chandravadni_naka::2026-12-21': makeZeroDay('chandravadni_naka', 'chg_60v') },
    chargerSerials: mkCatSerials('CHG', 'chg_60v', 'chandravadni_naka', 25),
    vehicleLedgers: { 'chandravadni_naka::2026-12-21': makeZeroDay('chandravadni_naka', 'veh_pro') },
    vehicleSerials: mkCatSerials('VEH', 'veh_pro', 'chandravadni_naka', 25),
    chassisLedgers: { 'vehicle_factory::2026-12-21': makeZeroDay('vehicle_factory', 'chs_std') },
    chassisSerials: mkCatSerials('CHS', 'chs_std', 'vehicle_factory', 25),
    motorLedgers: { 'vehicle_factory::2026-12-21': makeZeroDay('vehicle_factory', 'mtr_1200') },
    motorSerials: mkCatSerials('MTR', 'mtr_1200', 'vehicle_factory', 25),
    controllerLedgers: { 'vehicle_factory::2026-12-21': makeZeroDay('vehicle_factory', 'ctl_60v') },
    controllerSerials: mkCatSerials('CTL', 'ctl_60v', 'vehicle_factory', 25),
  });

  try {
    // Stage 1: Dry Run report must flag all 6 categories without deleting anything
    const report = await generateReconciliationReport({ categories: ALL_SIX_CATEGORIES });
    assert.equal(report.dryRun, true);
    assert.equal(report.safetyPolicy?.autoSerialDeletionDisabled, true);
    assert.ok((report.summary.preservedActiveSerialsCount ?? 0) >= 225);

    const orphanItems = report.discrepancies.filter((d) => d.discrepancyType === 'orphan_serial');
    assert.equal(orphanItems.length, 6, 'All 6 categories should have orphan_serial flagged for investigation');
    for (const item of orphanItems) {
      assert.equal(item.actionability, 'investigation_only');
      assert.equal(item.isPotentiallyDestructive, false);
      assert.ok(Array.isArray(item.affectedSerials) && item.affectedSerials.length >= 25);
    }
    const batItem = orphanItems.find((d) => d.category === 'battery')!;
    assert.equal(batItem.affectedSerials!.length, 100);
    assert.equal(batItem.closingQty, 0);
    assert.equal(batItem.activeSerialCount, 100);

    // Direct server reconciliation MUST NOT delete any active serial
    const recRes = await reconcileZeroStockAndExcessSerialsServer({
      confirmedByAdmin: true,
      categories: ALL_SIX_CATEGORIES,
    });
    assert.equal(recRes.removedCount, 0);
    assert.equal(recRes.removed.length, 0);
    assert.ok((recRes.flaggedCount ?? 0) >= 6);

    // Stage 2: Bulk apply reconciliation MUST preserve all 225 active serials
    const applyRes = await applyReconciliationWithReport({
      confirmedByAdmin: true,
      categories: ALL_SIX_CATEGORIES,
      reportId: report.reportId,
      expectedSnapshotVersion: report.snapshotVersion,
      purgeSerialLess: false,
      adminUserId: 'admin_test',
    });
    assert.equal(applyRes.reconciled.removedCount, 0);

    const rawAfter = env.readRaw();
    assert.equal(Object.keys(rawAfter.serials).length, 100, 'All 100 active battery serials MUST remain');
    assert.equal(Object.keys(rawAfter.chargerSerials).length, 25);
    assert.equal(Object.keys(rawAfter.vehicleSerials).length, 25);
    assert.equal(Object.keys(rawAfter.chassisSerials).length, 25);
    assert.equal(Object.keys(rawAfter.motorSerials).length, 25);
    assert.equal(Object.keys(rawAfter.controllerSerials).length, 25);

    // Client-side helper MUST ALSO preserve all 100 active serials
    const clientRes = reconcileBranchCategorySerials({
      category: 'battery',
      recordsMap: env.readRaw().records,
      serialsMap: env.readRaw().serials,
      columns: env.readRaw().columns,
      branchId: 'chandravadni_naka',
    });
    assert.equal(clientRes.removedSerialNos.length, 0);
    assert.equal(Object.keys(clientRes.reconciledSerials).length, 100);
    assert.equal((clientRes.flaggedExcessSerialNos || []).length, 100);
  } finally {
    env.cleanup();
  }
});

// =========================================================================
// SCENARIOS 3, 4, 5: Missing model ref, Missing ledger record, Branch mismatch
// =========================================================================
test('PROTECTION SCENARIOS #3-#5: Missing model ref, missing ledger record, and branch mismatch are preserved & flagged', async () => {
  const env = makeIsolatedLocalEnv({
    records: {}, // Intentionally NO ledger record at all (Scenario 4)
    serials: {
      'BAT-MISSING-MODEL': makeSerial({
        serialNo: 'BAT-MISSING-MODEL',
        modelId: 'nonexistent_retired_model_xyz',
        branchId: 'chandravadni_naka',
      }),
      'BAT-NO-LEDGER-1': makeSerial({
        serialNo: 'BAT-NO-LEDGER-1',
        modelId: '60x24_flat',
        branchId: 'chandravadni_naka',
      }),
      'BAT-BRANCH-MISMATCH': makeSerial({
        serialNo: 'BAT-BRANCH-MISMATCH',
        modelId: '60x24_flat',
        branchId: 'morar',
        history: [
          {
            id: 'h_bm_1',
            timestamp: '2026-12-20T09:00:00.000Z',
            date: '20-12-2026',
            type: 'in',
            cause: 'Factory Inward',
            branchId: 'chandravadni_naka',
          },
        ],
      }),
    },
  });

  try {
    const report = await generateReconciliationReport({ categories: ['battery'] });

    const missingLedgerItems = report.discrepancies.filter((d) => d.missingLedger === true);
    assert.ok(missingLedgerItems.length >= 1, 'Missing ledger record must be flagged distinctly');
    assert.ok(
      report.slotSummary.some((s) => s.status === 'missing_ledger'),
      'slotSummary must distinguish missing_ledger from closing=0'
    );

    const missingModelItems = report.discrepancies.filter((d) => d.missingModelRef === true);
    assert.ok(missingModelItems.length >= 1, 'Missing model/master ref must be flagged distinctly');

    const locMismatch = report.discrepancies.filter(
      (d) => d.serialNo === 'BAT-BRANCH-MISMATCH' && d.discrepancyType === 'location_mismatch'
    );
    assert.ok(locMismatch.length >= 1 || report.discrepancies.some((d) => d.affectedSerials?.includes('BAT-BRANCH-MISMATCH')));

    // Running reconciliation must preserve ALL 3 serials
    const recRes = await reconcileZeroStockAndExcessSerialsServer({
      confirmedByAdmin: true,
      categories: ['battery'],
    });
    assert.equal(recRes.removedCount, 0);
    const remaining = Object.keys(env.readRaw().serials);
    assert.deepEqual(remaining.sort(), ['BAT-BRANCH-MISMATCH', 'BAT-MISSING-MODEL', 'BAT-NO-LEDGER-1']);
  } finally {
    env.cleanup();
  }
});

// =========================================================================
// SCENARIOS 6, 7, 8, 9, 10, 11, 14: Multi-branch isolation, concurrency,
// stale snapshot, duplicate replay, audit/serial failure rollback, &
// authorized individual correction + separate individual delete auth
// =========================================================================
test('PROTECTION SCENARIOS #6-#9 & #14: Multi-branch isolation, stale/duplicate protection, and explicit individual delete auth', async () => {
  const env = makeIsolatedLocalEnv({
    records: {
      'chandravadni_naka::2026-12-21': makeZeroDay('chandravadni_naka', '60x24_flat'),
      'morar::2026-12-21': {
        branchId: 'morar',
        date: '2026-12-21',
        inStock: { '60x24_flat': 1 },
        outStock: { '60x24_flat': 0 },
        stock: { '60x24_flat': 1 },
      },
    },
    serials: {
      'BAT-CN-ORPHAN': makeSerial({ serialNo: 'BAT-CN-ORPHAN', branchId: 'chandravadni_naka' }),
      'BAT-CN-DRIFT': makeSerial({
        serialNo: 'BAT-CN-DRIFT',
        branchId: 'chandravadni_naka',
        status: 'in_stock',
        history: [
          {
            id: 'hd1',
            timestamp: '2026-12-20T09:00:00.000Z',
            date: '20-12-2026',
            type: 'in',
            cause: 'Factory Inward',
            branchId: 'chandravadni_naka',
          },
          {
            id: 'hd2',
            timestamp: '2026-12-21T11:00:00.000Z',
            date: '21-12-2026',
            type: 'out',
            cause: 'Sale',
            branchId: 'chandravadni_naka',
          },
        ],
      }),
      'BAT-MORAR-SAFE': makeSerial({ serialNo: 'BAT-MORAR-SAFE', branchId: 'morar' }),
    },
  });

  try {
    // Multi-branch isolation: branch-scoped report for chandravadni_naka must not include morar
    const cnReport = await generateReconciliationReport({
      categories: ['battery'],
      branchId: 'chandravadni_naka',
    });
    assert.ok(!cnReport.discrepancies.some((d) => d.serialNo === 'BAT-MORAR-SAFE'));

    // Authorized individual status-drift correction succeeds (Scenario 14)
    const driftItem = cnReport.discrepancies.find(
      (d) => d.serialNo === 'BAT-CN-DRIFT' && d.discrepancyType === 'status_mismatch'
    );
    assert.ok(driftItem && driftItem.actionability === 'correctable');

    const corr1 = await approveAndApplyReconciliationCorrection({
      reportId: cnReport.reportId!,
      discrepancyId: driftItem!.id,
      action: driftItem!.proposedCorrection!.action,
      expectedRecordVersion: driftItem!.recordVersion!,
      expectedSnapshotVersion: cnReport.snapshotVersion,
      confirmedByAdmin: true,
      adminUserId: 'admin_qa',
      reason: 'Confirmed dispatched status drift',
    });
    assert.ok(corr1.correctionAudit.correctionId);
    assert.equal(corr1.correctionAudit.reportId, cnReport.reportId);
    assert.equal(corr1.correctionAudit.serialNo, 'BAT-CN-DRIFT');
    assert.equal(env.readRaw().serials['BAT-CN-DRIFT'].status, 'dispatched');
    assert.equal(env.readRaw().serials['BAT-CN-ORPHAN'].status, 'in_stock');
    assert.equal(env.readRaw().serials['BAT-MORAR-SAFE'].status, 'in_stock');

    // Duplicate reconciliation correction request rejected (Scenario 9)
    await assert.rejects(
      () =>
        approveAndApplyReconciliationCorrection({
          reportId: cnReport.reportId!,
          discrepancyId: driftItem!.id,
          action: driftItem!.proposedCorrection!.action,
          expectedRecordVersion: driftItem!.recordVersion!,
          expectedSnapshotVersion: cnReport.snapshotVersion,
          confirmedByAdmin: true,
          adminUserId: 'admin_qa',
        }),
      (err: any) => err.statusCode === 409
    );

    // Stale snapshot rejected (Scenario 8)
    await assert.rejects(
      () =>
        applyReconciliationWithReport({
          confirmedByAdmin: true,
          categories: ['battery'],
          branchId: 'chandravadni_naka',
          reportId: cnReport.reportId,
          expectedSnapshotVersion: 'stale_snapshot_hash_000',
          adminUserId: 'admin_qa',
        }),
      (err: any) => err.statusCode === 409
    );

    // Concurrent reconciliation requests against same report: never corrupts or deletes orphan
    const freshReport = await generateReconciliationReport({
      categories: ['battery'],
      branchId: 'chandravadni_naka',
    });
    const [r1, r2] = await Promise.allSettled([
      applyReconciliationWithReport({
        confirmedByAdmin: true,
        categories: ['battery'],
        branchId: 'chandravadni_naka',
        reportId: freshReport.reportId,
        expectedSnapshotVersion: freshReport.snapshotVersion,
        adminUserId: 'admin_1',
      }),
      applyReconciliationWithReport({
        confirmedByAdmin: true,
        categories: ['battery'],
        branchId: 'chandravadni_naka',
        reportId: freshReport.reportId,
        expectedSnapshotVersion: freshReport.snapshotVersion,
        adminUserId: 'admin_2',
      }),
    ]);
    assert.ok(r1.status === 'fulfilled' || r2.status === 'fulfilled');
    assert.ok(env.readRaw().serials['BAT-CN-ORPHAN'], 'Concurrent run MUST NOT delete orphan serial');
    assert.ok(env.readRaw().serials['BAT-MORAR-SAFE'], 'Concurrent run MUST NOT touch morar branch');
  } finally {
    env.cleanup();
  }
});

// =========================================================================
// SCENARIOS 15, 16, 17, 18: Legitimate inward/outward, FIFO, branch transfer
// (+ undo safety!), and vehicle manufacturing component tracking
// =========================================================================
test('PROTECTION SCENARIOS #15-#18: Inward/outward, FIFO, branch transfer undo safety, and vehicle factory tracking remain intact', async () => {
  const env = makeIsolatedLocalEnv({
    records: {},
    serials: {
      // Unrelated excess serial at MORAR — transfer undo at chandravadni_naka MUST NOT delete this!
      'BAT-MORAR-UNRELATED': makeSerial({ serialNo: 'BAT-MORAR-UNRELATED', branchId: 'morar' }),
    },
    chassisLedgers: {
      'vehicle_factory::21-12-2026': {
        branchId: 'vehicle_factory',
        date: '21-12-2026',
        inStock: { chs_std: 1 },
        outStock: { chs_std: 0 },
        stock: { chs_std: 1 },
      },
    },
    chassisSerials: {
      'CHS-001': makeSerial({ serialNo: 'CHS-001', branchId: 'vehicle_factory', modelId: 'chs_std' }),
    },
    motorLedgers: {
      'vehicle_factory::21-12-2026': {
        branchId: 'vehicle_factory',
        date: '21-12-2026',
        inStock: { mtr_1200: 1 },
        outStock: { mtr_1200: 0 },
        stock: { mtr_1200: 1 },
      },
    },
    motorSerials: {
      'MTR-001': makeSerial({ serialNo: 'MTR-001', branchId: 'vehicle_factory', modelId: 'mtr_1200' }),
    },
    controllerLedgers: {
      'vehicle_factory::21-12-2026': {
        branchId: 'vehicle_factory',
        date: '21-12-2026',
        inStock: { ctl_60v: 1 },
        outStock: { ctl_60v: 0 },
        stock: { ctl_60v: 1 },
      },
    },
    controllerSerials: {
      'CTL-001': makeSerial({ serialNo: 'CTL-001', branchId: 'vehicle_factory', modelId: 'ctl_60v' }),
    },
    vehicleLedgers: {
      'vehicle_factory::21-12-2026': { ...makeZeroDay('vehicle_factory', 'veh_pro'), date: '21-12-2026' },
    },
  });

  try {
    // 15. Normal inward of two batteries (older first for FIFO test #16)
    await saveRecordWithStatus({
      branchId: 'chandravadni_naka',
      date: '2026-12-20',
      inStock: { '60x24_flat': 2 },
      outStock: { '60x24_flat': 0 },
      stock: { '60x24_flat': 2 },
      inCause: {},
      outCause: {},
    });
    await saveSerialWithStatus(
      makeSerial({
        serialNo: 'BAT-FIFO-OLD',
        branchId: 'chandravadni_naka',
        inwardDate: '2026-12-19',
      })
    );
    await saveSerialWithStatus(
      makeSerial({
        serialNo: 'BAT-FIFO-NEW',
        branchId: 'chandravadni_naka',
        inwardDate: '2026-12-20',
      })
    );

    // 16. FIFO selection picks oldest in_stock serial
    const allSer = await getAllSerials();
    const candidates = Object.values(allSer)
      .filter((s) => s.branchId === 'chandravadni_naka' && s.status === 'in_stock')
      .sort((a, b) => (a.inwardDate || '').localeCompare(b.inwardDate || ''));
    assert.equal(candidates[0].serialNo, 'BAT-FIFO-OLD');

    // 17. Branch transfer from chandravadni_naka -> jayendra_ganj, then undo safely
    const trRes = await createBranchTransfer({
      category: 'battery',
      fromBranchId: 'chandravadni_naka',
      toBranchId: 'jayendra_ganj',
      date: '2026-12-21',
      items: [
        {
          modelId: '60x24_flat',
          modelName: '60x24 Flat',
          quantity: 1,
          serialNos: ['BAT-FIFO-OLD'],
        },
      ],
      notes: 'QA transfer test',
    });
    assert.ok(trRes.created?.id);
    const transfers = await getBranchTransfers();
    assert.ok(transfers.some((t) => t.id === trRes.created.id));

    await adminDeleteBranchTransferWithUndo(trRes.created.id, 'admin_qa');
    const afterUndoSerials = await getAllSerials();
    assert.ok(
      afterUndoSerials['BAT-MORAR-UNRELATED'],
      'Transfer undo MUST NEVER trigger cross-branch excess serial deletion'
    );
    assert.ok(afterUndoSerials['BAT-FIFO-OLD']);

    // 18. Vehicle manufacturing tracks chassis, motor, and controller atomically
    await executeVehicleManufacturing(
      {
        modelId: 'veh_pro',
        modelName: 'Volmo Pro',
        colour: 'Red',
        date: '21-12-2026',
        chassisNo: 'CHS-001',
        motorNo: 'MTR-001',
        controllerNo: 'CTL-001',
      },
      'admin_qa'
    );
    const mfgLogs = await getAllManufacturingLogs();
    assert.ok(Object.keys(mfgLogs).length >= 1, 'Manufacturing log should be persisted');
    const raw = env.readRaw();
    assert.ok(Object.keys(raw.vehicleSerials).length >= 1, 'Manufactured vehicle serial should exist');
    assert.equal(raw.chassisSerials['CHS-001'].status, 'dispatched');
    assert.equal(raw.motorSerials['MTR-001'].status, 'dispatched');
    assert.equal(raw.controllerSerials['CTL-001'].status, 'dispatched');
  } finally {
    env.cleanup();
  }
});

// =========================================================================
// DESTRUCTIVE OPERATION SAFEGUARDS (PURGE + FACTORY RESET PREVIEW/BACKUP)
// =========================================================================
test('PROTECTION DESTRUCTIVE OPS: Purge and factory resets require explicit confirmation phrases and expose accurate preview counts', async () => {
  const env = makeIsolatedLocalEnv({
    records: {
      'chandravadni_naka::2026-12-21': {
        branchId: 'chandravadni_naka',
        date: '2026-12-21',
        inStock: { '60x24_flat': 5 },
        outStock: { '60x24_flat': 0 },
        stock: { '60x24_flat': 5 },
      },
    },
    serials: {
      'BAT-KEEP-1': makeSerial({ serialNo: 'BAT-KEEP-1', branchId: 'chandravadni_naka' }),
    },
    chargerSerials: {
      'CHG-KEEP-1': makeSerial({ serialNo: 'CHG-KEEP-1', modelId: 'chg_60v', branchId: 'morar' }),
    },
  });

  try {
    // Purge without explicit confirmation MUST fail closed
    const purgeBlocked1 = await purgeSerialLessStockServer({
      confirmedByAdmin: true,
      categories: ['battery'],
    });
    assert.equal(purgeBlocked1.skippedReason, 'requires_explicit_destructive_confirmation');
    assert.equal(purgeBlocked1.purgedStockEntries.length, 0);

    const purgeBlocked2 = await purgeSerialLessStockServer({
      confirmedByAdmin: true,
      allowDestructivePurge: true,
      confirmationText: 'WRONG',
      categories: ['battery'],
    });
    assert.equal(purgeBlocked2.skippedReason, 'requires_explicit_destructive_confirmation');
    assert.equal(purgeBlocked2.purgedStockEntries.length, 0);

    // Preview counts across all 6 categories
    const previewAll = await previewFactoryResetCounts({ scope: 'all' });
    assert.equal(previewAll.confirmationPhrase, 'RESET ALL');
    assert.equal(previewAll.serialsByCategory.battery, 1);
    assert.equal(previewAll.serialsByCategory.charger, 1);
    assert.equal(previewAll.totalSerials, 2);

    const previewBranch = await previewFactoryResetCounts({
      scope: 'branch',
      branchId: 'chandravadni_naka',
    });
    assert.equal(previewBranch.confirmationPhrase, 'RESET BRANCH');
    assert.equal(previewBranch.serialsByCategory.battery, 1);
    assert.equal(previewBranch.serialsByCategory.charger, 0);

    const previewCat = await previewFactoryResetCounts({ scope: 'category', category: 'charger' });
    assert.equal(previewCat.confirmationPhrase, 'RESET CATEGORY');
    assert.equal(previewCat.totalSerials, 1);

    // Factory reset functions MUST fail without exact confirmation phrases
    await assert.rejects(() => factoryResetAllData(), /RESET ALL/);
    await assert.rejects(() => factoryResetBranchData('chandravadni_naka'), /RESET BRANCH/);
    await assert.rejects(() => factoryResetCategoryData('battery'), /RESET CATEGORY/);
    await assert.rejects(
      () => factoryResetAllData({ confirmed: true, confirmationPhrase: 'RESET' }),
      /RESET ALL/
    );

    // Verify zero records were harmed by rejected calls
    const recs = await getAllRecords();
    assert.ok(Object.keys(recs).length === 1);
    assert.ok(env.readRaw().serials['BAT-KEEP-1']);
    assert.ok(env.readRaw().chargerSerials['CHG-KEEP-1']);
  } finally {
    env.cleanup();
  }
});

// =========================================================================
// REAL POSTGRESQL (PGlite) DATABASE-LEVEL SAFEGUARDS — SCENARIOS 10–13
// Executes ALL 15 prior migrations + 20261231000000_permanent_inventory_data_protection.sql
// =========================================================================
test('PROTECTION PG (PGlite) #10-#13: Database rejects unapproved bulk/individual deletes, enforces locks, preserves audit_logs, and rolls back atomically', async () => {
  const db = await createProtectedPgliteDb();
  try {
    // Seed inventory across all 6 categories + pre-existing audit history
    await db.query(
      `INSERT INTO public.battery_serials (serial_no, data) VALUES
        ('BAT-PG-001', '{"serialNo":"BAT-PG-001","branchId":"chandravadni_naka","modelId":"60x24_flat","status":"in_stock"}'::jsonb),
        ('BAT-PG-002', '{"serialNo":"BAT-PG-002","branchId":"chandravadni_naka","modelId":"60x24_flat","status":"in_stock"}'::jsonb)`
    );
    await db.query(
      `INSERT INTO public.battery_metadata (key, data) VALUES
        ('charger_serials', '{"CHG-PG-001":{"serialNo":"CHG-PG-001","branchId":"chandravadni_naka","status":"in_stock"}}'::jsonb),
        ('vehicle_serials', '{"VEH-PG-001":{"serialNo":"VEH-PG-001","branchId":"chandravadni_naka","status":"in_stock"}}'::jsonb),
        ('chassis_serials', '{"CHS-PG-001":{"serialNo":"CHS-PG-001","branchId":"vehicle_factory","status":"in_stock"}}'::jsonb),
        ('motor_serials', '{"MTR-PG-001":{"serialNo":"MTR-PG-001","branchId":"vehicle_factory","status":"in_stock"}}'::jsonb),
        ('controller_serials', '{"CTL-PG-001":{"serialNo":"CTL-PG-001","branchId":"vehicle_factory","status":"in_stock"}}'::jsonb)`
    );
    await db.query(
      `INSERT INTO public.audit_logs (action, details) VALUES ('INITIAL_HISTORY', '{"note":"Must survive factory reset"}'::jsonb)`
    );

    // 1. fn_count_inventory_records reports accurate counts across all 6 categories
    const countRes = await db.query(`SELECT public.fn_count_inventory_records() AS counts`);
    const counts = (countRes.rows[0] as any).counts;
    assert.equal(counts.batterySerials, 2);
    assert.equal(counts.chargerSerials, 1);
    assert.equal(counts.vehicleSerials, 1);
    assert.equal(counts.chassisSerials, 1);
    assert.equal(counts.motorSerials, 1);
    assert.equal(counts.controllerSerials, 1);

    // 2. Unapproved bulk battery serial delete rejected with SQLSTATE 42501 (Scenario 12)
    await assert.rejects(
      () =>
        db.query(`SELECT public.rpc_apply_reconciliation_bulk($1::jsonb)`, [
          JSON.stringify({
            allowBulkSerialDeletion: false,
            batterySerialDeletes: [
              {
                serialNo: 'BAT-PG-001',
                expectedData: { serialNo: 'BAT-PG-001', branchId: 'chandravadni_naka', modelId: '60x24_flat', status: 'in_stock' },
              },
            ],
            auditRecord: {
              correctionId: 'aud_blocked_1',
              reportId: 'rpt_blk_1',
              discrepancyId: 'disc_blk_1',
              category: 'battery',
              branchId: 'chandravadni_naka',
              action: 'bulk_excess_serial_cleanup',
              adminUserId: 'admin',
            },
          }),
        ]),
      (err: any) => err?.code === '42501' && /Unapproved bulk battery serial deletion blocked/i.test(String(err?.message))
    );

    // Verify BAT-PG-001 untouched and zero audit rows created (atomic rollback)
    const afterBlockedBat = await db.query(`SELECT COUNT(*)::int AS c FROM public.battery_serials`);
    assert.equal((afterBlockedBat.rows[0] as any).c, 2);
    const afterBlockedAudit = await db.query(`SELECT COUNT(*)::int AS c FROM public.reconciliation_correction_audits`);
    assert.equal((afterBlockedAudit.rows[0] as any).c, 0);

    // 3. Unapproved key deletion from ALL 5 other categories' JSONB metadata maps rejected (42501)
    const metaExpectedMap: Record<string, Record<string, any>> = {
      charger_serials: { 'CHG-PG-001': { serialNo: 'CHG-PG-001', branchId: 'chandravadni_naka', status: 'in_stock' } },
      vehicle_serials: { 'VEH-PG-001': { serialNo: 'VEH-PG-001', branchId: 'chandravadni_naka', status: 'in_stock' } },
      chassis_serials: { 'CHS-PG-001': { serialNo: 'CHS-PG-001', branchId: 'vehicle_factory', status: 'in_stock' } },
      motor_serials: { 'MTR-PG-001': { serialNo: 'MTR-PG-001', branchId: 'vehicle_factory', status: 'in_stock' } },
      controller_serials: { 'CTL-PG-001': { serialNo: 'CTL-PG-001', branchId: 'vehicle_factory', status: 'in_stock' } },
    };
    for (const [key, expectedData] of Object.entries(metaExpectedMap)) {
      await assert.rejects(
        () =>
          db.query(`SELECT public.rpc_apply_reconciliation_bulk($1::jsonb)`, [
            JSON.stringify({
              allowBulkSerialDeletion: false,
              metadataUpserts: [
                {
                  key,
                  expectedExists: true,
                  expectedData,
                  data: {},
                },
              ],
              auditRecord: {
                correctionId: `aud_blk_${key}`,
                reportId: `rpt_blk_${key}`,
                discrepancyId: `disc_blk_${key}`,
                category: 'battery',
                branchId: 'chandravadni_naka',
                action: 'bulk_excess_serial_cleanup',
                adminUserId: 'admin',
              },
            }),
          ]),
        (err: any) => err?.code === '42501' && /Unapproved removal of 1 serial record\(s\)/i.test(String(err?.message))
      );
    }

    // 4. Bulk delete cap (>50) or missing deletionReason rejected with 42501
    await assert.rejects(
      () =>
        db.query(`SELECT public.rpc_apply_reconciliation_bulk($1::jsonb)`, [
          JSON.stringify({
            allowBulkSerialDeletion: true,
            maxApprovedDeletes: 100,
            deletionReason: 'Attempt to exceed hard PostgreSQL safety cap',
            batterySerialDeletes: [
              {
                serialNo: 'BAT-PG-001',
                expectedData: { serialNo: 'BAT-PG-001', branchId: 'chandravadni_naka', modelId: '60x24_flat', status: 'in_stock' },
              },
            ],
            auditRecord: {
              correctionId: 'aud_cap_1',
              reportId: 'rpt_cap_1',
              discrepancyId: 'disc_cap_1',
              category: 'battery',
              branchId: 'chandravadni_naka',
              action: 'bulk_excess_serial_cleanup',
              adminUserId: 'admin',
            },
          }),
        ]),
      (err: any) => err?.code === '42501'
    );

    // 5. Individual serial deletion without separate authorization rejected with 42501
    await assert.rejects(
      () =>
        db.query(`SELECT public.rpc_apply_individual_reconciliation_correction($1::jsonb)`, [
          JSON.stringify({
            category: 'battery',
            operation: 'delete',
            targetKey: 'BAT-PG-001',
            expectedBranchId: 'chandravadni_naka',
            expectedData: { serialNo: 'BAT-PG-001', branchId: 'chandravadni_naka', modelId: '60x24_flat', status: 'in_stock' },
            individualDeleteAuthorized: false,
            auditRecord: {
              correctionId: 'aud_ind_blk',
              reportId: 'rpt_ind_blk',
              discrepancyId: 'disc_ind_blk',
              category: 'battery',
              branchId: 'chandravadni_naka',
              action: 'remove_zero_stock_orphan_serial',
              adminUserId: 'admin',
            },
          }),
        ]),
      (err: any) => err?.code === '42501' && /individualDeleteAuthorized=true/i.test(String(err?.message))
    );

    // 5b. Non-battery individual correction attempting to delete >1 key rejected with 42501
    await db.query(
      `UPDATE public.battery_metadata
       SET data = jsonb_set(data, '{CHG-PG-002}', '{"serialNo":"CHG-PG-002","branchId":"chandravadni_naka","status":"in_stock"}'::jsonb)
       WHERE key = 'charger_serials'`
    );
    await assert.rejects(
      () =>
        db.query(`SELECT public.rpc_apply_individual_reconciliation_correction($1::jsonb)`, [
          JSON.stringify({
            category: 'charger',
            operation: 'delete',
            metaKey: 'charger_serials',
            targetKey: 'CHG-PG-001',
            expectedBranchId: 'chandravadni_naka',
            individualDeleteAuthorized: true,
            expectedData: {
              'CHG-PG-001': { serialNo: 'CHG-PG-001', branchId: 'chandravadni_naka', status: 'in_stock' },
              'CHG-PG-002': { serialNo: 'CHG-PG-002', branchId: 'chandravadni_naka', status: 'in_stock' },
            },
            newData: {},
            auditRecord: {
              correctionId: 'aud_ind_multi_blk',
              reportId: 'rpt_ind_multi_blk',
              discrepancyId: 'disc_ind_multi_blk',
              category: 'charger',
              branchId: 'chandravadni_naka',
              action: 'remove_zero_stock_orphan_serial',
              adminUserId: 'admin',
              reason: 'Attempted multi-key delete in single correction',
            },
          }),
        ]),
      (err: any) => err?.code === '42501'
    );

    // 6. Branch ownership mismatch rejected with 42501
    await assert.rejects(
      () =>
        db.query(`SELECT public.rpc_apply_individual_reconciliation_correction($1::jsonb)`, [
          JSON.stringify({
            category: 'battery',
            operation: 'update',
            targetKey: 'BAT-PG-001',
            expectedBranchId: 'morar',
            expectedData: { serialNo: 'BAT-PG-001', branchId: 'chandravadni_naka', modelId: '60x24_flat', status: 'in_stock' },
            newData: { serialNo: 'BAT-PG-001', branchId: 'chandravadni_naka', modelId: '60x24_flat', status: 'dispatched' },
            auditRecord: {
              correctionId: 'aud_bm_1',
              reportId: 'rpt_bm_1',
              discrepancyId: 'disc_bm_1',
              category: 'battery',
              branchId: 'chandravadni_naka',
              action: 'align_serial_status',
              adminUserId: 'admin',
            },
          }),
        ]),
      (err: any) => err?.code === '42501' && /branch|ownership|BRANCH_OWNERSHIP/i.test(String(err?.message))
    );

    // 7. Individual authorized status-drift correction succeeds, stale expectedData fails with 40001, duplicate replay fails with 23505
    const validCorrPayload = JSON.stringify({
      category: 'battery',
      operation: 'update',
      targetKey: 'BAT-PG-002',
      expectedBranchId: 'chandravadni_naka',
      expectedData: { serialNo: 'BAT-PG-002', branchId: 'chandravadni_naka', modelId: '60x24_flat', status: 'in_stock' },
      newData: { serialNo: 'BAT-PG-002', branchId: 'chandravadni_naka', modelId: '60x24_flat', status: 'dispatched' },
      auditRecord: {
        correctionId: 'aud_ok_1',
        reportId: 'rpt_ok_1',
        discrepancyId: 'disc_ok_1',
        category: 'battery',
        branchId: 'chandravadni_naka',
        action: 'align_serial_status',
        adminUserId: 'admin',
      },
    });
    await db.query(`SELECT public.rpc_apply_individual_reconciliation_correction($1::jsonb)`, [validCorrPayload]);
    const updatedBat2 = await db.query(`SELECT data->>'status' AS status FROM public.battery_serials WHERE serial_no = 'BAT-PG-002'`);
    assert.equal((updatedBat2.rows[0] as any).status, 'dispatched');

    // Duplicate (report_id, discrepancy_id) rejected with 23505
    await assert.rejects(
      () => db.query(`SELECT public.rpc_apply_individual_reconciliation_correction($1::jsonb)`, [validCorrPayload]),
      (err: any) => err?.code === '23505'
    );

    // Stale expectedData on different report/discrepancy rejected with 40001
    await assert.rejects(
      () =>
        db.query(`SELECT public.rpc_apply_individual_reconciliation_correction($1::jsonb)`, [
          JSON.stringify({
            category: 'battery',
            operation: 'update',
            targetKey: 'BAT-PG-002',
            expectedBranchId: 'chandravadni_naka',
            expectedData: { serialNo: 'BAT-PG-002', branchId: 'chandravadni_naka', modelId: '60x24_flat', status: 'in_stock' },
            newData: { serialNo: 'BAT-PG-002', branchId: 'chandravadni_naka', modelId: '60x24_flat', status: 'in_stock' },
            auditRecord: {
              correctionId: 'aud_stale_1',
              reportId: 'rpt_stale_1',
              discrepancyId: 'disc_stale_1',
              category: 'battery',
              branchId: 'chandravadni_naka',
              action: 'align_serial_status',
              adminUserId: 'admin',
            },
          }),
        ]),
      (err: any) => err?.code === '40001'
    );

    // 8. Destructive RPCs reject missing/wrong confirmation phrase inside PostgreSQL
    await assert.rejects(
      () => db.query(`SELECT public.rpc_factory_reset_all($1::jsonb)`, [JSON.stringify({ confirmed: false })]),
      (err: any) => err?.code === '42501'
    );
    await assert.rejects(
      () =>
        db.query(`SELECT public.rpc_factory_reset_branch($1::jsonb)`, [
          JSON.stringify({ branchId: 'chandravadni_naka', confirmed: true, confirmationPhrase: 'RESET' }),
        ]),
      (err: any) => err?.code === '42501'
    );
    await assert.rejects(
      () =>
        db.query(`SELECT public.rpc_factory_reset_category($1::jsonb)`, [
          JSON.stringify({ category: 'battery', confirmed: true, confirmationPhrase: 'WRONG' }),
        ]),
      (err: any) => err?.code === '42501'
    );
    await assert.rejects(
      () =>
        db.query(`SELECT public.rpc_restore_full_snapshot($1::jsonb)`, [
          JSON.stringify({ mode: 'replace', confirmed: false }),
        ]),
      (err: any) => err?.code === '42501'
    );

    // 8b. Non-battery branch ownership, required expectedBranchId, short reason, metaKey mismatch, and targetKey mismatch checks
    // (Executed before rpc_factory_reset_all clears seeded test rows)
    await assert.rejects(
      () =>
        db.query(`SELECT public.rpc_apply_individual_reconciliation_correction($1::jsonb)`, [
          JSON.stringify({
            category: 'battery',
            operation: 'delete',
            targetKey: 'BAT-PG-001',
            individualDeleteAuthorized: true,
            expectedData: { serialNo: 'BAT-PG-001', branchId: 'chandravadni_naka', modelId: '60x24_flat', status: 'in_stock' },
            auditRecord: {
              correctionId: 'aud_no_br_bat',
              reportId: 'rpt_no_br_bat',
              discrepancyId: 'disc_no_br_bat',
              category: 'battery',
              branchId: 'chandravadni_naka',
              action: 'remove_zero_stock_orphan_serial',
              adminUserId: 'admin',
              reason: 'Valid length reason missing branch ownership',
            },
          }),
        ]),
      (err: any) => err?.code === '42501' && /expectedBranchId is required/i.test(String(err?.message))
    );

    await assert.rejects(
      () =>
        db.query(`SELECT public.rpc_apply_individual_reconciliation_correction($1::jsonb)`, [
          JSON.stringify({
            category: 'battery',
            operation: 'delete',
            targetKey: 'BAT-PG-001',
            expectedBranchId: 'chandravadni_naka',
            individualDeleteAuthorized: true,
            expectedData: { serialNo: 'BAT-PG-001', branchId: 'chandravadni_naka', modelId: '60x24_flat', status: 'in_stock' },
            auditRecord: {
              correctionId: 'aud_short_rsn',
              reportId: 'rpt_short_rsn',
              discrepancyId: 'disc_short_rsn',
              category: 'battery',
              branchId: 'chandravadni_naka',
              action: 'remove_zero_stock_orphan_serial',
              adminUserId: 'admin',
              reason: '   short  ',
            },
          }),
        ]),
      (err: any) => err?.code === '42501' && /reason/i.test(String(err?.message))
    );

    await assert.rejects(
      () =>
        db.query(`SELECT public.rpc_apply_individual_reconciliation_correction($1::jsonb)`, [
          JSON.stringify({
            category: 'charger',
            operation: 'delete',
            metaKey: 'vehicle_serials',
            targetKey: 'CHG-PG-001',
            expectedBranchId: 'chandravadni_naka',
            individualDeleteAuthorized: true,
            expectedData: {},
            newData: {},
            auditRecord: {
              correctionId: 'aud_metakey_mm',
              reportId: 'rpt_metakey_mm',
              discrepancyId: 'disc_metakey_mm',
              category: 'charger',
              branchId: 'chandravadni_naka',
              action: 'remove_zero_stock_orphan_serial',
              adminUserId: 'admin',
              reason: 'Attempted wrong category and metaKey pair',
            },
          }),
        ]),
      (err: any) => err?.code === '22023' && /category\/metaKey/i.test(String(err?.message))
    );

    await assert.rejects(
      () =>
        db.query(`SELECT public.rpc_apply_individual_reconciliation_correction($1::jsonb)`, [
          JSON.stringify({
            category: 'charger',
            operation: 'delete',
            metaKey: 'charger_serials',
            targetKey: 'CHG-PG-001',
            expectedBranchId: 'morar',
            individualDeleteAuthorized: true,
            expectedData: {
              'CHG-PG-001': { serialNo: 'CHG-PG-001', branchId: 'chandravadni_naka', status: 'in_stock' },
              'CHG-PG-002': { serialNo: 'CHG-PG-002', branchId: 'chandravadni_naka', status: 'in_stock' },
            },
            newData: {
              'CHG-PG-002': { serialNo: 'CHG-PG-002', branchId: 'chandravadni_naka', status: 'in_stock' },
            },
            auditRecord: {
              correctionId: 'aud_chg_br_mm',
              reportId: 'rpt_chg_br_mm',
              discrepancyId: 'disc_chg_br_mm',
              category: 'charger',
              branchId: 'morar',
              action: 'remove_zero_stock_orphan_serial',
              adminUserId: 'admin',
              reason: 'Attempted cross-branch charger serial delete',
            },
          }),
        ]),
      (err: any) => err?.code === '42501' && /branch ownership/i.test(String(err?.message))
    );

    await assert.rejects(
      () =>
        db.query(`SELECT public.rpc_apply_individual_reconciliation_correction($1::jsonb)`, [
          JSON.stringify({
            category: 'charger',
            operation: 'delete',
            metaKey: 'charger_serials',
            targetKey: 'CHG-PG-001',
            expectedBranchId: 'chandravadni_naka',
            individualDeleteAuthorized: true,
            expectedData: {
              'CHG-PG-001': { serialNo: 'CHG-PG-001', branchId: 'chandravadni_naka', status: 'in_stock' },
              'CHG-PG-002': { serialNo: 'CHG-PG-002', branchId: 'chandravadni_naka', status: 'in_stock' },
            },
            newData: {
              'CHG-PG-001': { serialNo: 'CHG-PG-001', branchId: 'chandravadni_naka', status: 'in_stock' },
            },
            auditRecord: {
              correctionId: 'aud_chg_key_mm',
              reportId: 'rpt_chg_key_mm',
              discrepancyId: 'disc_chg_key_mm',
              category: 'charger',
              branchId: 'chandravadni_naka',
              action: 'remove_zero_stock_orphan_serial',
              adminUserId: 'admin',
              reason: 'Attempted mismatched targetKey removal test',
            },
          }),
        ]),
      (err: any) => err?.code === '42501' && /targetKey/i.test(String(err?.message))
    );

    await assert.rejects(
      () =>
        db.query(`SELECT public.rpc_apply_reconciliation_bulk($1::jsonb)`, [
          JSON.stringify({
            expectedBranchId: 'morar',
            allowBulkSerialDeletion: false,
            metadataUpserts: [
              {
                key: 'charger_serials',
                expectedExists: true,
                expectedData: {
                  'CHG-PG-001': { serialNo: 'CHG-PG-001', branchId: 'chandravadni_naka', status: 'in_stock' },
                  'CHG-PG-002': { serialNo: 'CHG-PG-002', branchId: 'chandravadni_naka', status: 'in_stock' },
                },
                data: {
                  'CHG-PG-001': { serialNo: 'CHG-PG-001', branchId: 'chandravadni_naka', status: 'dispatched' },
                  'CHG-PG-002': { serialNo: 'CHG-PG-002', branchId: 'chandravadni_naka', status: 'in_stock' },
                },
              },
            ],
            auditRecord: {
              correctionId: 'aud_bulk_chg_br',
              reportId: 'rpt_bulk_chg_br',
              discrepancyId: 'disc_bulk_chg_br',
              category: 'charger',
              branchId: 'morar',
              action: 'bulk_excess_serial_cleanup',
              adminUserId: 'admin',
            },
          }),
        ]),
      (err: any) => err?.code === '42501' && /branch ownership/i.test(String(err?.message))
    );

    // 9. Authorized rpc_factory_reset_all preserves audit_logs!
    await db.query(`SELECT public.rpc_factory_reset_all($1::jsonb)`, [
      JSON.stringify({
        confirmed: true,
        confirmationPhrase: 'RESET ALL',
        resetEpoch: new Date().toISOString(),
        todayIST: '31-12-2026',
        stockRecords: [],
        metadataEntries: [],
      }),
    ]);
    const preservedAudits = await db.query(
      `SELECT COUNT(*)::int AS c FROM public.audit_logs WHERE action = 'INITIAL_HISTORY'`
    );
    assert.equal((preservedAudits.rows[0] as any).c, 1, 'Factory reset MUST preserve audit_logs history');

    // 10. Non-service_role (anon) is blocked from calling protected RPCs
    await db.exec(`SET ROLE anon;`);
    await assert.rejects(
      () => db.query(`SELECT public.fn_count_inventory_records()`),
      (err: any) => err?.code === '42501'
    );
    await db.exec(`RESET ROLE;`);
  } finally {
    await db.close();
  }
});

test('PROTECTION SEPARATION: Normal status-drift healing & discrepancy reporting run without confirmedByAdmin while protecting all serials and isolating branches', async () => {
  const ctx = makeIsolatedLocalEnv({
    records: {
      'chandravadni_naka::2026-12-21': makeZeroDay('chandravadni_naka', '60x24_flat'),
    },
    serials: {
      'BAT-DRIFT-CN': makeSerial({
        serialNo: 'BAT-DRIFT-CN',
        branchId: 'chandravadni_naka',
        modelId: '60x24_flat',
        status: 'in_stock',
        history: [
          { id: 'h1', timestamp: '2026-12-20T09:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'Factory Inward', branchId: 'chandravadni_naka' },
          { id: 'h2', timestamp: '2026-12-21T10:00:00.000Z', date: '21-12-2026', type: 'out', cause: 'Sale', branchId: 'chandravadni_naka' },
        ],
      }),
      'BAT-DRIFT-MORAR': makeSerial({
        serialNo: 'BAT-DRIFT-MORAR',
        branchId: 'morar',
        modelId: '60x24_flat',
        status: 'in_stock',
        history: [
          { id: 'h3', timestamp: '2026-12-20T09:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'Factory Inward', branchId: 'morar' },
          { id: 'h4', timestamp: '2026-12-21T10:00:00.000Z', date: '21-12-2026', type: 'out', cause: 'Sale', branchId: 'morar' },
        ],
      }),
      'BAT-PROTECT-ZERO': makeSerial({
        serialNo: 'BAT-PROTECT-ZERO',
        branchId: 'chandravadni_naka',
        modelId: '60x24_flat',
        status: 'in_stock',
      }),
      'BAT-PROTECT-NOMODEL': makeSerial({
        serialNo: 'BAT-PROTECT-NOMODEL',
        branchId: 'chandravadni_naka',
        modelId: 'deleted_legacy_model_xyz',
        modelName: '',
        status: 'in_stock',
      }),
      'BAT-PROTECT-NOLEDGER': makeSerial({
        serialNo: 'BAT-PROTECT-NOLEDGER',
        branchId: 'gwalior_branch',
        modelId: '60x24_flat',
        status: 'in_stock',
      }),
    },
    chargerLedgers: {
      'chandravadni_naka::2026-12-21': makeZeroDay('chandravadni_naka', 'chg_60v'),
    },
    chargerSerials: {
      'CHG-DRIFT-CN': makeSerial({
        serialNo: 'CHG-DRIFT-CN',
        branchId: 'chandravadni_naka',
        modelId: 'chg_60v',
        modelName: '60V Charger',
        status: 'in_stock',
        history: [
          { id: 'ch1', timestamp: '2026-12-20T09:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'Factory Inward', branchId: 'chandravadni_naka' },
          { id: 'ch2', timestamp: '2026-12-21T10:00:00.000Z', date: '21-12-2026', type: 'out', cause: 'Sale', branchId: 'chandravadni_naka' },
        ],
      }),
      'CHG-PROTECT-ZERO': makeSerial({
        serialNo: 'CHG-PROTECT-ZERO',
        branchId: 'chandravadni_naka',
        modelId: 'chg_60v',
        modelName: '60V Charger',
        status: 'in_stock',
      }),
    },
  });

  try {
    // 1. Read-only scan (dryRun: true, NO confirmedByAdmin) reports ALL protected discrepancies and writes nothing
    const dryRes = await reconcileZeroStockAndExcessSerialsServer({
      categories: ['battery', 'charger'],
      dryRun: true,
    });
    assert.equal(dryRes.removedCount, 0);
    assert.equal(dryRes.healedCount, 0);
    assert.equal(dryRes.deletionPolicy, 'permanently_disabled');
    assert.equal(dryRes.statusHealingAllowed, false);
    assert.equal(dryRes.skippedReason, 'dry_run');
    assert.ok((dryRes.flaggedCount ?? 0) >= 4);
    assert.ok(dryRes.flaggedDiscrepancies?.some((d) => d.missingModelRef === true && d.affectedSerials.includes('BAT-PROTECT-NOMODEL')));
    assert.ok(dryRes.flaggedDiscrepancies?.some((d) => d.missingLedger === true && d.affectedSerials.includes('BAT-PROTECT-NOLEDGER')));
    assert.ok(dryRes.flaggedDiscrepancies?.some((d) => d.closingQty === 0 && d.affectedSerials.includes('BAT-PROTECT-ZERO')));
    assert.ok(dryRes.flaggedDiscrepancies?.some((d) => d.category === 'charger' && d.affectedSerials.includes('CHG-PROTECT-ZERO')));
    assert.equal((await getAllSerials())['BAT-DRIFT-CN'].status, 'in_stock', 'dryRun must not mutate status');

    // 2. Normal scoped call WITHOUT confirmedByAdmin heals ONLY chandravadni_naka drift & preserves morar + all protected serials
    const scopedRes = await reconcileZeroStockAndExcessSerialsServer({
      categories: ['battery', 'charger'],
      branchId: 'chandravadni_naka',
    });
    assert.equal(scopedRes.removedCount, 0);
    assert.equal(scopedRes.healedCount, 2);
    assert.equal(scopedRes.statusHealingAllowed, true);
    assert.equal(scopedRes.deletionPolicy, 'permanently_disabled');
    assert.ok((scopedRes.flaggedCount ?? 0) >= 3);

    const batAfter = await getAllSerials();
    assert.equal(batAfter['BAT-DRIFT-CN'].status, 'dispatched', 'Scoped battery drift must heal without confirmedByAdmin');
    assert.equal(batAfter['BAT-DRIFT-MORAR'].status, 'in_stock', 'Other branch drift must NOT be touched by scoped call');
    assert.ok(batAfter['BAT-PROTECT-ZERO'], 'Zero-stock active battery serial must be preserved');
    assert.ok(batAfter['BAT-PROTECT-NOMODEL'], 'Missing-model active battery serial must be preserved');
    assert.ok(batAfter['BAT-PROTECT-NOLEDGER'], 'Missing-ledger active battery serial must be preserved');

    const chgAfter = await getAllChargerSerials();
    assert.equal(chgAfter['CHG-DRIFT-CN'].status, 'dispatched', 'Scoped charger drift must heal without confirmedByAdmin');
    assert.ok(chgAfter['CHG-PROTECT-ZERO'], 'Zero-stock active charger serial must be preserved');

    // 3. Explicit allowStatusDriftHealing: false leaves remaining morar drift untouched while still reporting discrepancies
    const reportOnly = await reconcileZeroStockAndExcessSerialsServer({
      categories: ['battery'],
      branchId: 'morar',
      allowStatusDriftHealing: false,
    });
    assert.equal(reportOnly.removedCount, 0);
    assert.equal(reportOnly.healedCount, 0);
    assert.equal(reportOnly.statusHealingAllowed, false);
    assert.ok(reportOnly.flaggedDiscrepancies?.some((d) => d.branchId === 'morar' && d.affectedSerials.includes('BAT-DRIFT-MORAR')));
    assert.equal((await getAllSerials())['BAT-DRIFT-MORAR'].status, 'in_stock');
  } finally {
    ctx.cleanup();
  }
});
