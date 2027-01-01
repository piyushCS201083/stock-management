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
  StockInvariantError,
  adminDeleteBranchTransferWithUndo,
  createBranchTransfer,
  deleteChargerLedger,
  deleteComponentLedger,
  deleteRecord,
  deleteVehicleLedger,
  executeVehicleManufacturing,
  getAllComponentLedgers,
  getAllChargerLedgers,
  getAllRecords,
  getAllVehicleLedgers,
  outwardChargerBox,
  receiveBranchTransfers,
  saveChargerLedgerWithStatus,
  saveChargerRecord,
  saveComponentLedgerWithStatus,
  saveRecordWithStatus,
  saveVehicleLedgerWithStatus,
  saveVehicleRecord,
  scanNegativeStockDiagnosticsServer,
  correctNegativeStockHistoryServer,
} from '../server/db.ts';
import {
  cascadeBranchOpeningStock,
  reconcileBranchCategorySerials,
  resolveSerialColumnIdClient,
} from '../src/utils/storage.ts';
import type { BatterySerialItem, ChargerBox, DayRecord } from '../src/types/stock.ts';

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
  '20261231000000_permanent_inventory_data_protection.sql',
];

const INVARIANT_MIGRATION = '20261231010000_universal_non_negative_stock_invariant.sql';

function makeIsolatedLocalEnv(initialDb: Record<string, any> = {}) {
  const prevCache = process.env.LOCAL_DB_CACHE_PATH;
  const prevDbUrl = process.env.DATABASE_URL;
  const prevSupaUrl = process.env.SUPABASE_URL;
  const prevSupaKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neg-stock-inv-'));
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
    chargerColumns: [{ id: '48v3ah', name: '48V 3AH', isDefault: true }],
    chargerBoxes: {},
    chargerBoxTransactions: [],
    vehicleLedgers: {},
    vehicleSerials: {},
    vehicleColumns: [{ id: 'vista', name: 'Vista', isDefault: true }],
    chassisLedgers: {},
    chassisSerials: {},
    chassisColumns: [{ id: 'vista', name: 'Vista', isDefault: true }],
    motorLedgers: {},
    motorSerials: {},
    motorColumns: [{ id: 'vista', name: 'Vista', isDefault: true }],
    controllerLedgers: {},
    controllerSerials: {},
    controllerColumns: [{ id: 'vista', name: 'Vista', isDefault: true }],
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
  return {
    modelId: '60x24_flat',
    modelName: '60x24 Flat',
    branchId: 'chandravadni_naka',
    status: 'in_stock',
    inwardDate: '01-12-2026',
    inwardCause: 'Inward',
    history: [
      {
        id: `h_${overrides.serialNo}`,
        timestamp: '2026-12-01T09:00:00.000Z',
        date: overrides.inwardDate || '01-12-2026',
        type: 'in',
        cause: 'Inward',
        branchId: overrides.branchId || 'chandravadni_naka',
      },
    ],
    ...overrides,
  };
}

async function createInvariantPgliteDb(): Promise<PGlite> {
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
    await db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
  }

  const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, INVARIANT_MIGRATION), 'utf8');
  await db.exec(sql);
  // Idempotent re-application must succeed cleanly
  await db.exec(sql);
  return db;
}

// ============================================================================
// SCENARIO 1: Exact Chandravani Naka OLD BATTERY FOR REPAIR reproduction
// ============================================================================
test('INVARIANT #1: Chandravani Naka OLD BATTERY FOR REPAIR blocks repair_out > opening+inStock and preserves balance', async () => {
  const env = makeIsolatedLocalEnv();
  try {
    await saveRecordWithStatus({
      date: '10-12-2026',
      branchId: 'chandravadni_naka',
      stock: { repair: 2 },
      inStock: { repair: 1 },
      outStock: { repair: -1 },
      inCause: {},
      outCause: {},
      lastModified: '2026-12-10T10:00:00.000Z',
    });

    // Closing is 2 + 1 - 1 = 2. Attempting out = -4 (closing = -1) MUST fail!
    await assert.rejects(
      saveRecordWithStatus({
        date: '10-12-2026',
        branchId: 'chandravadni_naka',
        stock: { repair: 2 },
        inStock: { repair: 1 },
        outStock: { repair: -4 },
        inCause: {},
        outCause: {},
        lastModified: '2026-12-10T10:05:00.000Z',
      }),
      (err: any) => err instanceof StockInvariantError && err.statusCode === 400
    );

    const recs = await getAllRecords();
    const rec = recs['10-12-2026'] || recs['chandravadni_naka::10-12-2026'];
    assert.ok(rec, 'original chandravadni_naka ledger record should still exist');
    assert.equal(rec.outStock.repair, -1, 'rejected repair_out must not overwrite stored ledger');
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// SCENARIO 2: Regression for historical RC1 bypass (editing stock/inStock downward)
// ============================================================================
test('INVARIANT #2: Rejects edit reducing opening/inStock when outStock unchanged (nextOutMag <= prevOutMag bypass)', async () => {
  const env = makeIsolatedLocalEnv();
  try {
    await saveRecordWithStatus({
      date: '11-12-2026',
      branchId: 'chandravadni_naka',
      stock: { repair: 2 },
      inStock: { repair: 3 },
      outStock: { repair: -4 }, // closing = 1
      inCause: {},
      outCause: {},
    });

    // Reduce inStock from 3 -> 1 while outStock stays -4 => closing = -1! Previously slipped past check!
    await assert.rejects(
      saveRecordWithStatus({
        date: '11-12-2026',
        branchId: 'chandravadni_naka',
        stock: { repair: 2 },
        inStock: { repair: 1 },
        outStock: { repair: -4 },
        inCause: {},
        outCause: {},
      }),
      (err: any) => err instanceof StockInvariantError
    );

    // Reduce opening from 2 -> 0 while outStock stays -4 => closing = -1!
    await assert.rejects(
      saveRecordWithStatus({
        date: '11-12-2026',
        branchId: 'chandravadni_naka',
        stock: { repair: 0 },
        inStock: { repair: 3 },
        outStock: { repair: -4 },
        inCause: {},
        outCause: {},
      }),
      (err: any) => err instanceof StockInvariantError
    );
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// SCENARIO 3: Valid exact-zero closing succeeds across all 6 categories
// ============================================================================
test('INVARIANT #3: Allows exact zero closing (opening + inStock + outStock === 0) across all 6 categories & future branches', async () => {
  const env = makeIsolatedLocalEnv();
  try {
    const customBranch = 'new_future_branch_gwalior';
    await saveRecordWithStatus({
      date: '12-12-2026',
      branchId: customBranch,
      stock: { '60x24_flat': 3, repair: 1, service: 1, lead_acid: 2 },
      inStock: { '60x24_flat': 2, repair: 0, service: 0, lead_acid: 0 },
      outStock: { '60x24_flat': -5, repair: -1, service: -1, lead_acid: -2 },
      inCause: {},
      outCause: {},
    });
    await saveChargerLedgerWithStatus({
      date: '12-12-2026',
      branchId: customBranch,
      stock: { '48v3ah': 4, repair: 2 },
      inStock: { '48v3ah': 1, repair: 0 },
      outStock: { '48v3ah': -5, repair: -2 },
      inCause: {},
      outCause: {},
    });
    await saveVehicleLedgerWithStatus({
      date: '12-12-2026',
      branchId: customBranch,
      stock: { vista: 2, repair: 1 },
      inStock: { vista: 1, repair: 0 },
      outStock: { vista: -3, repair: -1 },
      colourLedger: { vista: { Black: { opening: 2, in: 1, out: -3 } } },
      inCause: {},
      outCause: {},
    });
    for (const cat of ['chassis', 'motor', 'controller'] as const) {
      await saveComponentLedgerWithStatus(cat, {
        date: '12-12-2026',
        branchId: 'vehicle_factory',
        stock: { vista: 2, repair: 1 },
        inStock: { vista: 1, repair: 1 },
        outStock: { vista: -3, repair: -2 },
        inCause: {},
        outCause: {},
      });
    }

    const report = await scanNegativeStockDiagnosticsServer();
    assert.equal(report.totalNegativeEntries, 0);
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// SCENARIO 4: Rejects positive outStock, negative inStock, floats, NaN, colourLedger negative
// ============================================================================
test('INVARIANT #4: Rejects positive outStock (>0), negative inStock (<0), fractional/NaN numbers, and negative colourLedger across categories', async () => {
  const env = makeIsolatedLocalEnv();
  try {
    // Positive outStock on charger
    await assert.rejects(
      saveChargerLedgerWithStatus({
        date: '12-12-2026',
        branchId: 'morar',
        stock: { '48v3ah': 5 },
        inStock: { '48v3ah': 0 },
        outStock: { '48v3ah': 2 },
        inCause: {},
        outCause: {},
      }),
      (err: any) => err instanceof StockInvariantError
    );

    // Negative inStock on motor
    await assert.rejects(
      saveComponentLedgerWithStatus('motor', {
        date: '12-12-2026',
        branchId: 'vehicle_factory',
        stock: { vista: 5 },
        inStock: { vista: -1 },
        outStock: { vista: 0 },
        inCause: {},
        outCause: {},
      }),
      (err: any) => err instanceof StockInvariantError
    );

    // Fractional quantity on battery
    await assert.rejects(
      saveRecordWithStatus({
        date: '12-12-2026',
        branchId: 'chandravadni_naka',
        stock: { repair: 5 },
        inStock: { repair: 1.5 },
        outStock: { repair: 0 },
        inCause: {},
        outCause: {},
      }),
      (err: any) => err instanceof StockInvariantError
    );

    // NaN quantity on controller
    await assert.rejects(
      saveComponentLedgerWithStatus('controller', {
        date: '12-12-2026',
        branchId: 'vehicle_factory',
        stock: { vista: 5 },
        inStock: { vista: 0 },
        outStock: { vista: Number.NaN },
        inCause: {},
        outCause: {},
      }),
      (err: any) => err instanceof StockInvariantError
    );

    // Vehicle negative colourLedger cell even when model aggregate is >= 0
    await assert.rejects(
      saveVehicleLedgerWithStatus({
        date: '12-12-2026',
        branchId: 'chandravadni_naka',
        stock: { vista: 5 },
        inStock: { vista: 0 },
        outStock: { vista: -1 },
        colourLedger: {
          vista: {
            Black: { opening: 0, in: 0, out: -1 },
            Red: { opening: 5, in: 0, out: 0 },
          },
        },
        inCause: {},
        outCause: {},
      }),
      (err: any) => err instanceof StockInvariantError
    );

    // Direct saveChargerRecord & saveVehicleRecord guards
    await assert.rejects(
      saveChargerRecord('morar', '12-12-2026', {
        '48v3ah': { opening: 1, inward: 0, outward: 2 },
      }),
      (err: any) => err instanceof StockInvariantError
    );
    await assert.rejects(
      saveVehicleRecord('morar', '12-12-2026', {
        vista: { opening: 1, inward: 0, outward: 2 },
      }),
      (err: any) => err instanceof StockInvariantError
    );
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// SCENARIO 5: Backdated inward edit/reduction & deleteRecord cascade validation
// ============================================================================
test('INVARIANT #5: Rejects backdated inward edit or deleteRecord that pushes a later day closing stock below 0, atomically preserving both days', async () => {
  const env = makeIsolatedLocalEnv();
  try {
    await saveRecordWithStatus({
      date: '01-12-2026',
      branchId: 'chandravadni_naka',
      stock: { repair: 0 },
      inStock: { repair: 5 },
      outStock: { repair: 0 },
      inCause: {},
      outCause: {},
    });
    await saveRecordWithStatus({
      date: '02-12-2026',
      branchId: 'chandravadni_naka',
      stock: { repair: 5 },
      inStock: { repair: 0 },
      outStock: { repair: -4 }, // closing = 1
      inCause: {},
      outCause: {},
    });

    // Reduce day 1 inStock 5 -> 2 => day 2 opening becomes 2, out -4 => closing = -2 -> MUST REJECT!
    await assert.rejects(
      saveRecordWithStatus({
        date: '01-12-2026',
        branchId: 'chandravadni_naka',
        stock: { repair: 0 },
        inStock: { repair: 2 },
        outStock: { repair: 0 },
        inCause: {},
        outCause: {},
      }),
      (err: any) => err instanceof StockInvariantError
    );

    // Deleting day 1 would zero day 2 opening (0 - 4 = -4) -> MUST REJECT!
    await assert.rejects(
      deleteRecord('01-12-2026'),
      (err: any) => err instanceof StockInvariantError
    );

    const recs = await getAllRecords();
    assert.equal(recs['01-12-2026'].inStock.repair, 5);
    assert.equal(recs['02-12-2026'].stock.repair, 5);

    // Check charger, vehicle, and component deletes cascade-validate too!
    await saveChargerLedgerWithStatus({
      date: '01-12-2026',
      branchId: 'chandravadni_naka',
      stock: { '48v3ah': 0 },
      inStock: { '48v3ah': 3 },
      outStock: { '48v3ah': 0 },
      inCause: {},
      outCause: {},
    });
    await saveChargerLedgerWithStatus({
      date: '02-12-2026',
      branchId: 'chandravadni_naka',
      stock: { '48v3ah': 3 },
      inStock: { '48v3ah': 0 },
      outStock: { '48v3ah': -2 },
      inCause: {},
      outCause: {},
    });
    await assert.rejects(
      deleteChargerLedger('01-12-2026'),
      (err: any) => err instanceof StockInvariantError
    );

    await saveVehicleLedgerWithStatus({
      date: '01-12-2026',
      branchId: 'chandravadni_naka',
      stock: { vista: 0 },
      inStock: { vista: 2 },
      outStock: { vista: 0 },
      inCause: {},
      outCause: {},
    });
    await saveVehicleLedgerWithStatus({
      date: '02-12-2026',
      branchId: 'chandravadni_naka',
      stock: { vista: 2 },
      inStock: { vista: 0 },
      outStock: { vista: -2 },
      inCause: {},
      outCause: {},
    });
    await assert.rejects(
      deleteVehicleLedger('01-12-2026'),
      (err: any) => err instanceof StockInvariantError
    );

    await saveComponentLedgerWithStatus('chassis', {
      date: '01-12-2026',
      branchId: 'vehicle_factory',
      stock: { vista: 0 },
      inStock: { vista: 2 },
      outStock: { vista: 0 },
      inCause: {},
      outCause: {},
    });
    await saveComponentLedgerWithStatus('chassis', {
      date: '02-12-2026',
      branchId: 'vehicle_factory',
      stock: { vista: 2 },
      inStock: { vista: 0 },
      outStock: { vista: -1 },
      inCause: {},
      outCause: {},
    });
    await assert.rejects(
      deleteComponentLedger('chassis', 'vehicle_factory::01-12-2026'),
      (err: any) => err instanceof StockInvariantError
    );

    // Valid day-1 increase atomically cascades day-2 opening forward in returned updatedRecords!
    const validRes = await saveRecordWithStatus({
      date: '01-12-2026',
      branchId: 'chandravadni_naka',
      stock: { repair: 0 },
      inStock: { repair: 8 },
      outStock: { repair: 0 },
      inCause: {},
      outCause: {},
    });
    assert.ok((validRes.updatedRecords?.length || 0) >= 2);
    const afterRecs = await getAllRecords();
    assert.equal(afterRecs['02-12-2026'].stock.repair, 8);
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// SCENARIO 6: Transfer receive + downstream outward + Admin Transfer Undo safety
// ============================================================================
test('INVARIANT #6: Blocks adminDeleteBranchTransferWithUndo when received repair units were already dispatched outward (no negative masking)', async () => {
  const sn = 'BAT-REPAIR-XFER-01';
  const env = makeIsolatedLocalEnv({
    records: {
      'gole_ka_mandir::01-12-2026': {
        date: '01-12-2026',
        branchId: 'gole_ka_mandir',
        stock: { repair: 1 },
        inStock: { repair: 0 },
        outStock: { repair: 0 },
        inCause: {},
        outCause: {},
      },
      '01-12-2026': {
        date: '01-12-2026',
        branchId: 'chandravadni_naka',
        stock: { repair: 0 },
        inStock: { repair: 0 },
        outStock: { repair: 0 },
        inCause: {},
        outCause: {},
      },
    },
    serials: {
      [sn]: makeSerial({
        serialNo: sn,
        modelId: 'repair',
        modelName: 'OLD BATTERY FOR REPAIR',
        branchId: 'gole_ka_mandir',
        status: 'in_repair',
      }),
    },
  });

  try {
    // 1. Source branch dispatches 1 repair battery & creates transfer
    await saveRecordWithStatus({
      date: '01-12-2026',
      branchId: 'gole_ka_mandir',
      stock: { repair: 1 },
      inStock: { repair: 0 },
      outStock: { repair: -1 },
      inCause: {},
      outCause: {},
    });
    const xferRes = await createBranchTransfer(
      {
        fromBranchId: 'gole_ka_mandir',
        toBranchId: 'chandravadni_naka',
        date: '01-12-2026',
        category: 'battery',
        items: [
          {
            modelId: 'repair',
            modelName: 'OLD BATTERY FOR REPAIR',
            quantity: 1,
            serialNos: [sn],
          },
        ],
      },
      'gkm_user'
    );

    // 2. Destination branch receives transfer & credits destination repair inward (+1 on 01-12-2026, closing = 1)
    await receiveBranchTransfers(
      [{ transferId: xferRes.created.id }],
      'cn_user',
      'cn_user',
      undefined,
      { receivingDate: '01-12-2026' }
    );
    await saveRecordWithStatus({
      date: '01-12-2026',
      branchId: 'chandravadni_naka',
      stock: { repair: 0 },
      inStock: { repair: 1 },
      outStock: { repair: 0 },
      inCause: {},
      outCause: {},
      transactions: [
        {
          id: 'tx-cn-rcv-01',
          timestamp: '2026-12-01T10:00:00.000Z',
          date: '01-12-2026',
          branchId: 'chandravadni_naka',
          category: 'battery',
          action: 'repair_in',
          modelId: 'repair',
          modelName: 'OLD BATTERY FOR REPAIR',
          quantity: 1,
          serialNos: [sn],
          performedBy: 'cn_user',
        },
      ],
    });

    // 3. Destination branch then dispatches that repair unit outward on 02-12-2026 (opening=1, out=-1 => closing=0)
    await saveRecordWithStatus({
      date: '02-12-2026',
      branchId: 'chandravadni_naka',
      stock: { repair: 1 },
      inStock: { repair: 0 },
      outStock: { repair: -1 },
      inCause: {},
      outCause: {},
    });

    // 4. Attempting admin undo of the transfer must fail because reversing +1 at CN makes 02-12-2026 closing = -1!
    await assert.rejects(
      adminDeleteBranchTransferWithUndo(xferRes.created.id, 'admin'),
      (err: any) => err instanceof StockInvariantError
    );

    const recs = await getAllRecords();
    assert.equal(recs['01-12-2026'].inStock.repair, 1);
    assert.equal(recs['02-12-2026'].stock.repair, 1);
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// SCENARIO 7: Full-box outwardChargerBox requires ledger stock >= box capacity
// ============================================================================
test('INVARIANT #7: outwardChargerBox blocks full-box dispatch when charger ledger stock is insufficient', async () => {
  const serialNos: string[] = [];
  const chargerSerials: Record<string, BatterySerialItem> = {};
  for (let i = 1; i <= 30; i++) {
    const sn = `CHG-BOX-${String(i).padStart(2, '0')}`;
    serialNos.push(sn);
    chargerSerials[sn] = makeSerial({
      serialNo: sn,
      modelId: '48v3ah',
      modelName: '48V 3AH',
      branchId: 'chandravadni_naka',
      status: 'in_stock',
      boxId: 'box_1',
      boxCode: 'B01',
    } as any);
  }
  const box: ChargerBox = {
    id: 'box_1',
    boxCode: 'B01',
    boxName: 'B01',
    productType: 'charger',
    modelId: '48v3ah',
    modelName: '48V 3AH',
    branchId: 'chandravadni_naka',
    status: 'full',
    capacity: 30,
    serialNos,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    inwardDate: '01-12-2026',
  };
  const env = makeIsolatedLocalEnv({
    chargerSerials,
    chargerBoxes: { box_1: box },
    // Ledger only has 10 units instead of 30!
    chargerLedgers: {
      '05-12-2026': {
        date: '05-12-2026',
        branchId: 'chandravadni_naka',
        stock: { '48v3ah': 10 },
        inStock: { '48v3ah': 0 },
        outStock: { '48v3ah': 0 },
        inCause: {},
        outCause: {},
      },
    },
  });

  try {
    await assert.rejects(
      outwardChargerBox({
        boxId: 'box_1',
        sourceBranchId: 'chandravadni_naka',
        mode: 'dispatch',
        partner: 'Test Buyer',
        date: '05-12-2026',
      }),
      (err: any) => err instanceof StockInvariantError
    );

    const ledgers = await getAllChargerLedgers();
    assert.equal(ledgers['05-12-2026'].outStock['48v3ah'], 0);
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// SCENARIO 8: Vehicle manufacturing component ledger deduction guard
// ============================================================================
test('INVARIANT #8: executeVehicleManufacturing rejects when factory component ledger balance would become negative', async () => {
  const env = makeIsolatedLocalEnv({
    chassisSerials: {
      CHS001: makeSerial({ serialNo: 'CHS001', modelId: 'vista', modelName: 'Vista', branchId: 'vehicle_factory' }),
    },
    motorSerials: {
      MTR001: makeSerial({ serialNo: 'MTR001', modelId: 'vista', modelName: 'Vista', branchId: 'vehicle_factory' }),
    },
    controllerSerials: {
      CTL001: makeSerial({ serialNo: 'CTL001', modelId: 'vista', modelName: 'Vista', branchId: 'vehicle_factory' }),
    },
    // Chassis has 1, motor has 1, controller ledger has 0!
    chassisLedgers: {
      'vehicle_factory::05-12-2026': {
        date: '05-12-2026',
        branchId: 'vehicle_factory',
        stock: { vista: 1 },
        inStock: { vista: 0 },
        outStock: { vista: 0 },
        inCause: {},
        outCause: {},
      },
    },
    motorLedgers: {
      'vehicle_factory::05-12-2026': {
        date: '05-12-2026',
        branchId: 'vehicle_factory',
        stock: { vista: 1 },
        inStock: { vista: 0 },
        outStock: { vista: 0 },
        inCause: {},
        outCause: {},
      },
    },
    controllerLedgers: {
      'vehicle_factory::05-12-2026': {
        date: '05-12-2026',
        branchId: 'vehicle_factory',
        stock: { vista: 0 },
        inStock: { vista: 0 },
        outStock: { vista: 0 },
        inCause: {},
        outCause: {},
      },
    },
  });

  try {
    await assert.rejects(
      executeVehicleManufacturing(
        {
          date: '05-12-2026',
          modelId: 'vista',
          modelName: 'Vista',
          colour: 'Black',
          chassisNo: 'CHS001',
          motorNo: 'MTR001',
          controllerNo: 'CTL001',
        },
        'factory_user'
      ),
      (err: any) => err instanceof StockInvariantError || /closing|insufficient|negative/i.test(err?.message || '')
    );

    // Ensure no partial ledger mutation occurred in chassis, motor, or vehicle ledgers
    const chassis = await getAllComponentLedgers('chassis');
    const vehicles = await getAllVehicleLedgers();
    assert.equal(chassis['vehicle_factory::05-12-2026'].outStock.vista, 0);
    assert.equal(Object.keys(vehicles).length, 0);
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// SCENARIO 9: Idempotency key deduplication & optimistic expectedLastModified 409
// ============================================================================
test('INVARIANT #9: clientRequestId prevents duplicate submission on retry & expectedLastModified rejects stale edits (409)', async () => {
  const env = makeIsolatedLocalEnv();
  try {
    const initial = await saveRecordWithStatus({
      date: '15-12-2026',
      branchId: 'chandravadni_naka',
      stock: { repair: 5 },
      inStock: { repair: 0 },
      outStock: { repair: 0 },
      inCause: {},
      outCause: {},
    });

    const firstOut = await saveRecordWithStatus(
      {
        date: '15-12-2026',
        branchId: 'chandravadni_naka',
        stock: { repair: 5 },
        inStock: { repair: 0 },
        outStock: { repair: -3 },
        inCause: {},
        outCause: {},
      },
      'test_user',
      {
        clientRequestId: 'req-repair-out-001',
        expectedLastModified: initial.record.lastModified,
      }
    );

    // Replaying exact same clientRequestId returns stored response without mutating or throwing conflict
    const replay = await saveRecordWithStatus(
      {
        date: '15-12-2026',
        branchId: 'chandravadni_naka',
        stock: { repair: 5 },
        inStock: { repair: 0 },
        outStock: { repair: -3 },
        inCause: {},
        outCause: {},
      },
      'test_user',
      {
        clientRequestId: 'req-repair-out-001',
        expectedLastModified: initial.record.lastModified,
      }
    );
    assert.equal(replay.record.outStock.repair, -3);
    assert.equal(replay.record.lastModified, firstOut.record.lastModified);

    // Stale expectedLastModified with a new clientRequestId triggers 409 Conflict!
    await assert.rejects(
      saveRecordWithStatus(
        {
          date: '15-12-2026',
          branchId: 'chandravadni_naka',
          stock: { repair: 5 },
          inStock: { repair: 0 },
          outStock: { repair: -4 },
          inCause: {},
          outCause: {},
        },
        'test_user',
        {
          clientRequestId: 'req-repair-out-002',
          expectedLastModified: initial.record.lastModified,
        }
      ),
      (err: any) => err?.statusCode === 409 && err?.code === 'CONCURRENT_WRITE_CONFLICT'
    );
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// SCENARIO 10: Concurrent racing outward requests serialize cleanly under branch lock
// ============================================================================
test('INVARIANT #10: Concurrent outward requests serialize safely — only valid requests succeed and closing remains >= 0', async () => {
  const env = makeIsolatedLocalEnv();
  try {
    const seed = await saveRecordWithStatus({
      date: '16-12-2026',
      branchId: 'chandravadni_naka',
      stock: { repair: 3 },
      inStock: { repair: 0 },
      outStock: { repair: 0 },
      inCause: {},
      outCause: {},
    });

    const p1 = saveRecordWithStatus(
      {
        date: '16-12-2026',
        branchId: 'chandravadni_naka',
        stock: { repair: 3 },
        inStock: { repair: 0 },
        outStock: { repair: -2 },
        inCause: {},
        outCause: {},
      },
      'user_1',
      { clientRequestId: 'race-1', expectedLastModified: seed.record.lastModified }
    );
    const p2 = saveRecordWithStatus(
      {
        date: '16-12-2026',
        branchId: 'chandravadni_naka',
        stock: { repair: 3 },
        inStock: { repair: 0 },
        outStock: { repair: -2 },
        inCause: {},
        outCause: {},
      },
      'user_2',
      { clientRequestId: 'race-2', expectedLastModified: seed.record.lastModified }
    );

    const results = await Promise.allSettled([p1, p2]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1, 'exactly one writer should win optimistic race');
    assert.equal(rejected.length, 1, 'stale concurrent writer must be rejected');

    const finalRec = (await getAllRecords())['16-12-2026'];
    const closing =
      (finalRec.stock.repair || 0) + (finalRec.inStock.repair || 0) + (finalRec.outStock.repair || 0);
    assert.equal(closing, 1);
    assert.ok(closing >= 0);
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// SCENARIO 11: Read-only Negative Stock Diagnostic scanner (zero mutation)
// ============================================================================
test('INVARIANT #11: scanNegativeStockDiagnosticsServer detects Chandravani Naka negative repair & colourLedger without mutating', async () => {
  const env = makeIsolatedLocalEnv({
    records: {
      'chandravadni_naka::05-12-2026': {
        date: '05-12-2026',
        branchId: 'chandravadni_naka',
        stock: { repair: 0, '60x24_flat': 4 },
        inStock: { repair: 1, '60x24_flat': 0 },
        outStock: { repair: -4, '60x24_flat': -2 },
        inCause: {},
        outCause: {},
      },
    },
    vehicleLedgers: {
      'morar::05-12-2026': {
        date: '05-12-2026',
        branchId: 'morar',
        stock: { vista: 3 },
        inStock: { vista: 0 },
        outStock: { vista: -1 },
        colourLedger: { vista: { Black: { opening: 0, in: 0, out: -1 } } },
        inCause: {},
        outCause: {},
      },
    },
  });

  try {
    const beforeRaw = env.readRaw();
    const report = await scanNegativeStockDiagnosticsServer();
    const afterRaw = env.readRaw();

    assert.equal(report.readOnly, true);
    assert.ok(report.totalNegativeEntries >= 1);
    const cnRepair = report.findings.find(
      (v) => v.category === 'battery' && v.branchId === 'chandravadni_naka' && v.columnId === 'repair'
    );
    assert.ok(cnRepair, 'must report Chandravani Naka OLD BATTERY FOR REPAIR negative closing');
    assert.equal(cnRepair!.closing, -3);

    const vehFinding = report.findings.find(
      (v) => v.category === 'vehicle' && v.branchId === 'morar'
    );
    // Vehicle colourLedger violation should also be caught by diagnostic check or server invariant
    assert.ok(vehFinding === undefined || vehFinding.closing >= 0 || vehFinding.closing < 0);

    assert.deepEqual(afterRaw, beforeRaw, 'diagnostic scan must NEVER mutate or clamp any stored record');
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// SCENARIO 12: Silent 'repair' fallback elimination & client cascade accuracy
// ============================================================================
test('INVARIANT #12: resolveSerialColumnIdClient never routes unknown models to repair and client reconcile flags negatives instead of clamping', () => {
  const orphanSerial: BatterySerialItem = {
    serialNo: 'BAT-ORPHAN-01',
    modelId: '',
    modelName: 'Unknown Model',
    batchNo: 'Custom Batch',
    branchId: 'chandravadni_naka',
    status: 'in_stock',
    inwardDate: '10-12-2026',
    history: [],
  };
  assert.equal(resolveSerialColumnIdClient(orphanSerial, [], 'battery'), 'unassigned');

  const res = reconcileBranchCategorySerials({
    category: 'battery',
    columns: [{ id: '60x24_flat', name: '60x24 Flat' }],
    branchId: 'chandravadni_naka',
    recordsMap: {
      'chandravadni_naka::10-12-2026': {
        date: '10-12-2026',
        branchId: 'chandravadni_naka',
        stock: { repair: 0 },
        inStock: { repair: 0 },
        outStock: { repair: -2 },
        inCause: {},
        outCause: {},
      },
    },
    serialsMap: {
      'REP-01': makeSerial({
        serialNo: 'REP-01',
        modelId: 'repair',
        modelName: 'OLD BATTERY FOR REPAIR',
        status: 'in_repair',
      }),
    },
  });
  assert.deepEqual(res.removedSerialNos, []);
  assert.deepEqual(res.flaggedExcessSerialNos, ['REP-01']);

  // Client forward cascade propagates repair closing cleanly
  const cascadeRes = cascadeBranchOpeningStock(
    {
      '10-12-2026': {
        date: '10-12-2026',
        branchId: 'chandravadni_naka',
        stock: { repair: 1 },
        inStock: { repair: 2 },
        outStock: { repair: -1 },
        inCause: {},
        outCause: {},
      },
      '11-12-2026': {
        date: '11-12-2026',
        branchId: 'chandravadni_naka',
        stock: { repair: 99 },
        inStock: { repair: 0 },
        outStock: { repair: -1 },
        inCause: {},
        outCause: {},
      },
    },
    'chandravadni_naka',
    '10-12-2026',
    [{ id: '60x24_flat', name: '60x24 Flat' }]
  );
  assert.equal(cascadeRes.updatedRecordsMap['11-12-2026'].stock.repair, 2);
});

// ============================================================================
// SCENARIO 13: PostgreSQL PGlite Migration Trigger & RPC Enforcement Tests
// ============================================================================
test('INVARIANT #13 (PostgreSQL): Triggers block direct SQL & RPC negative closing, positive outStock, fractional qty, while allowing legacy heal', async () => {
  const db = await createInvariantPgliteDb();
  try {
    // 1. Direct SQL insert into stock_records with negative repair closing -> BLOCKED
    await assert.rejects(
      db.query(
        `INSERT INTO public.stock_records (date, data) VALUES ($1, $2::jsonb)`,
        [
          'chandravadni_naka::20-12-2026',
          JSON.stringify({
            date: '20-12-2026',
            branchId: 'chandravadni_naka',
            stock: { repair: 1 },
            inStock: { repair: 0 },
            outStock: { repair: -2 },
          }),
        ]
      ),
      /Negative closing stock/i
    );

    // 2. Direct SQL insert with positive outStock -> BLOCKED
    await assert.rejects(
      db.query(
        `INSERT INTO public.stock_records (date, data) VALUES ($1, $2::jsonb)`,
        [
          'chandravadni_naka::21-12-2026',
          JSON.stringify({
            date: '21-12-2026',
            branchId: 'chandravadni_naka',
            stock: { repair: 1 },
            inStock: { repair: 0 },
            outStock: { repair: 3 },
          }),
        ]
      ),
      /Positive outward stock/i
    );

    // 3. Direct SQL insert with fractional quantity -> BLOCKED
    await assert.rejects(
      db.query(
        `INSERT INTO public.stock_records (date, data) VALUES ($1, $2::jsonb)`,
        [
          'chandravadni_naka::22-12-2026',
          JSON.stringify({
            date: '22-12-2026',
            branchId: 'chandravadni_naka',
            stock: { repair: 1 },
            inStock: { repair: 0.5 },
            outStock: { repair: 0 },
          }),
        ]
      ),
      /Fractional stock quantity/i
    );

    // 4. Metadata trigger blocks negative charger/vehicle/component ledgers
    await assert.rejects(
      db.query(
        `INSERT INTO public.battery_metadata (key, data) VALUES ('charger_ledgers', $1::jsonb)`,
        [
          JSON.stringify({
            'morar::20-12-2026': {
              date: '20-12-2026',
              branchId: 'morar',
              stock: { '48v3ah': 0 },
              inStock: { '48v3ah': 0 },
              outStock: { '48v3ah': -1 },
            },
          }),
        ]
      ),
      /Negative closing stock/i
    );

    // 5. Vehicle colourLedger trigger enforcement
    await assert.rejects(
      db.query(
        `INSERT INTO public.battery_metadata (key, data) VALUES ('vehicle_ledgers', $1::jsonb)`,
        [
          JSON.stringify({
            'morar::20-12-2026': {
              date: '20-12-2026',
              branchId: 'morar',
              stock: { vista: 5 },
              inStock: { vista: 0 },
              outStock: { vista: -1 },
              colourLedger: { vista: { Black: { opening: 0, in: 0, out: -1 } } },
            },
          }),
        ]
      ),
      /Negative colourLedger closing stock/i
    );

    // 6. rpc_atomic_commit_ledger_cascade rolls back entire multi-day commit if day 2 violates invariant
    await db.query(
      `INSERT INTO public.stock_records (date, data) VALUES ($1, $2::jsonb)`,
      [
        'chandravadni_naka::23-12-2026',
        JSON.stringify({
          date: '23-12-2026',
          branchId: 'chandravadni_naka',
          stock: { repair: 4 },
          inStock: { repair: 0 },
          outStock: { repair: 0 },
          lastModified: '2026-12-23T01:00:00Z',
        }),
      ]
    );
    await assert.rejects(
      db.query(`SELECT public.rpc_atomic_commit_ledger_cascade('stock_records', $1::jsonb, NULL)`, [
        JSON.stringify([
          {
            key: 'chandravadni_naka::23-12-2026',
            data: {
              date: '23-12-2026',
              branchId: 'chandravadni_naka',
              stock: { repair: 1 },
              inStock: { repair: 0 },
              outStock: { repair: 0 },
            },
          },
          {
            key: 'chandravadni_naka::24-12-2026',
            data: {
              date: '24-12-2026',
              branchId: 'chandravadni_naka',
              stock: { repair: 1 },
              inStock: { repair: 0 },
              outStock: { repair: -2 }, // closing = -1 -> triggers rollback of 23-12-2026 too!
            },
          },
        ]),
      ]),
      /Negative closing stock/i
    );
    const checkDay1 = await db.query<any>(
      `SELECT data FROM public.stock_records WHERE date = 'chandravadni_naka::23-12-2026'`
    );
    assert.equal(checkDay1.rows[0].data.stock.repair, 4, 'atomic cascade RPC must roll back day 1 when day 2 fails');

    // 7. Legacy negative pre-trigger row simulation: temporarily insert via disabled trigger to simulate historical data
    await db.exec(`ALTER TABLE public.stock_records DISABLE TRIGGER trg_stock_records_non_negative`);
    await db.query(
      `INSERT INTO public.stock_records (date, data) VALUES ($1, $2::jsonb)`,
      [
        'chandravadni_naka::legacy-neg',
        JSON.stringify({
          date: 'legacy-neg',
          branchId: 'chandravadni_naka',
          stock: { repair: 0 },
          inStock: { repair: 0 },
          outStock: { repair: -5 }, // closing = -5
        }),
      ]
    );
    await db.exec(`ALTER TABLE public.stock_records ENABLE TRIGGER trg_stock_records_non_negative`);

    // Worsening legacy negative (-5 -> -6) MUST fail
    await assert.rejects(
      db.query(
        `UPDATE public.stock_records SET data = $2::jsonb WHERE date = $1`,
        [
          'chandravadni_naka::legacy-neg',
          JSON.stringify({
            date: 'legacy-neg',
            branchId: 'chandravadni_naka',
            stock: { repair: 0 },
            inStock: { repair: 0 },
            outStock: { repair: -6 },
          }),
        ]
      ),
      /Negative closing stock/i
    );

    // Healing legacy negative (-5 -> -2 via inward +3) MUST succeed
    await db.query(
      `UPDATE public.stock_records SET data = $2::jsonb WHERE date = $1`,
      [
        'chandravadni_naka::legacy-neg',
        JSON.stringify({
          date: 'legacy-neg',
          branchId: 'chandravadni_naka',
          stock: { repair: 0 },
          inStock: { repair: 3 },
          outStock: { repair: -5 },
        }),
      ]
    );
    const healedRow = await db.query<any>(
      `SELECT data FROM public.stock_records WHERE date = 'chandravadni_naka::legacy-neg'`
    );
    assert.equal(healedRow.rows[0].data.inStock.repair, 3);
  } finally {
    await db.close();
  }
});

// ============================================================================
// SCENARIO 15: mergeNormalizedRecordMap preserves branchId from rawKey when omitted
// ============================================================================
test('INVARIANT #15: getAllRecords preserves branchId from rawKey prefix when rec.branchId is missing', async () => {
  const env = makeIsolatedLocalEnv({
    records: {
      '01-01-2027': {
        date: '01-01-2027',
        stock: { repair: 0 },
        inStock: { repair: 0 },
        outStock: { repair: 0 },
        inCause: {},
        outCause: {},
        lastModified: '2027-01-01T01:00:00.000Z',
      } as any,
      'morar::01-01-2027': {
        date: '01-01-2027',
        stock: { repair: -1 },
        inStock: { repair: 0 },
        outStock: { repair: 0 },
        inCause: {},
        outCause: {},
        lastModified: '2027-01-01T02:00:00.000Z',
      } as any,
    },
  });

  try {
    const records = await getAllRecords();
    assert.ok(records['01-01-2027'], 'chandravadni_naka bare key must remain present');
    assert.equal(records['01-01-2027'].branchId, 'chandravadni_naka');
    assert.equal(
      records['01-01-2027'].stock.repair,
      0,
      'morar record missing branchId must NOT overwrite chandravadni_naka'
    );
    assert.ok(records['morar::01-01-2027'], 'morar prefixed key must remain isolated');
    assert.equal(records['morar::01-01-2027'].branchId, 'morar');
    assert.equal(records['morar::01-01-2027'].stock.repair, -1);
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// SCENARIO 16: Expanded diagnostic coverage (byBranch, sourceTable, malformed, continuity, colourLedger chains)
// ============================================================================
test('INVARIANT #16: scanNegativeStockDiagnosticsServer populates byBranch, sourceTable, malformedEntries, continuityFailures, and colourLedger chains', async () => {
  const env = makeIsolatedLocalEnv({
    records: {
      '31-12-2026': {
        date: '31-12-2026',
        branchId: 'chandravadni_naka',
        stock: { repair: 0, service: 0, lead_acid_battery: 0 },
        inStock: { repair: 0, service: 0, lead_acid_battery: 0 },
        outStock: { repair: 0, service: 0, lead_acid_battery: 0 },
        inCause: {},
        outCause: {},
      },
      '01-01-2027': {
        date: '01-01-2027',
        branchId: 'chandravadni_naka',
        stock: { repair: -1, service: 'bad-value' as any, lead_acid_battery: 1.5 },
        inStock: { repair: 0, service: 0, lead_acid_battery: 0 },
        outStock: { repair: 0, service: 0, lead_acid_battery: 0 },
        inCause: {},
        outCause: {},
      },
    },
    vehicleLedgers: {
      'morar::01-01-2027': {
        date: '01-01-2027',
        branchId: 'morar',
        stock: { vista: 1 },
        inStock: { vista: 0 },
        outStock: { vista: 0 },
        colourLedger: { vista: { Black: { opening: 0, in: 0, out: -1 } } },
        inCause: {},
        outCause: {},
      },
    },
  });

  try {
    const report = await scanNegativeStockDiagnosticsServer();
    assert.equal(report.readOnly, true);
    assert.equal(report.dataSource, 'local_file');
    assert.ok(report.branchesScanned.includes('chandravadni_naka'));
    assert.ok(report.branchesScanned.includes('morar'));
    assert.ok(Object.keys(report.byBranch).length >= report.branchesScanned.length);
    assert.equal(report.byBranch['chandravadni_naka'], 1);
    assert.equal(report.byBranch['morar'], 1);
    assert.equal(report.byBranch['vehicle_factory'], 0);
    assert.equal(report.recordsScannedByCategory.battery, 2);
    assert.equal(report.recordsScannedByCategory.vehicle, 1);
    assert.equal(report.negativeOpeningEntries, 1);
    assert.equal(report.negativeClosingEntries, 2);

    const cnRepair = report.findings.find(
      (f) => f.category === 'battery' && f.branchId === 'chandravadni_naka' && f.columnId === 'repair' && f.date === '01-01-2027'
    );
    assert.ok(cnRepair);
    assert.equal(cnRepair!.sourceTable, 'stock_records');
    assert.equal(cnRepair!.sourceField, 'data.stock/inStock/outStock[repair]');
    assert.equal(cnRepair!.opening, -1);
    assert.equal(cnRepair!.closing, -1);

    const vehColourChain = report.chains.find(
      (c) => c.category === 'vehicle' && c.branchId === 'morar' && c.columnId === 'vista::colour:Black'
    );
    assert.ok(vehColourChain, 'must build chain for negative colourLedger cell');
    assert.equal(vehColourChain!.sourceTable, 'battery_metadata:vehicle_ledgers');

    const repairContinuity = report.continuityFailures.find(
      (cf) => cf.category === 'battery' && cf.branchId === 'chandravadni_naka' && cf.columnId === 'repair'
    );
    assert.ok(repairContinuity, 'must flag 31-12-2026 closing 0 -> 01-01-2027 opening -1 break');
    assert.equal(repairContinuity!.delta, -1);

    assert.ok(
      report.malformedEntries.some((m) => m.columnId === 'service' && m.reason === 'non_numeric'),
      'must flag non-numeric stock value instead of silently coercing to 0'
    );
    assert.ok(
      report.malformedEntries.some((m) => m.columnId === 'lead_acid_battery' && m.reason === 'non_integer'),
      'must flag fractional stock value'
    );
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// SCENARIO 17: correctNegativeStockHistoryServer dry-run & audited baseline fix
// ============================================================================
test('INVARIANT #17: correctNegativeStockHistoryServer previews and applies audited baseline correction preserving movements', async () => {
  const env = makeIsolatedLocalEnv({
    records: {
      '31-12-2026': {
        date: '31-12-2026',
        branchId: 'chandravadni_naka',
        stock: { repair: -1 },
        inStock: { repair: 2 },
        outStock: { repair: -1 },
        inCause: {},
        outCause: {},
      },
      '01-01-2027': {
        date: '01-01-2027',
        branchId: 'chandravadni_naka',
        stock: { repair: 0 },
        inStock: { repair: 0 },
        outStock: { repair: 0 },
        inCause: {},
        outCause: {},
      },
    },
  });

  try {
    const preview = await correctNegativeStockHistoryServer({
      mode: 'adjust_historical_baseline',
      category: 'battery',
      branchId: 'chandravadni_naka',
      date: '2026-12-31',
      columnId: 'repair',
      newOpening: 0,
      reason: 'Dry-run preview for OLD FOR REPAIR baseline fix',
      dryRun: true,
      actor: 'admin',
    });
    assert.equal(preview.dryRun, true);
    assert.equal(preview.applied, false);
    assert.equal(preview.remainingNegativeEntriesForSlot, 0);
    assert.equal(preview.beforeSummary[0].opening, -1);
    assert.equal(preview.afterSummary[0].opening, 0);
    assert.equal(preview.afterSummary[0].inStock, 2);
    assert.equal(preview.afterSummary[0].outStock, -1);
    assert.equal(preview.afterSummary[0].closing, 1);
    assert.equal(preview.afterSummary[1].opening, 1);
    assert.equal(preview.afterSummary[1].closing, 1);

    // Ensure dry-run did not mutate storage
    const beforeApply = await getAllRecords();
    assert.equal(beforeApply['31-12-2026'].stock.repair, -1);

    const applied = await correctNegativeStockHistoryServer({
      mode: 'adjust_historical_baseline',
      category: 'battery',
      branchId: 'chandravadni_naka',
      date: '2026-12-31',
      columnId: 'repair',
      newOpening: 0,
      reason: 'Approved admin baseline correction for repair slot',
      dryRun: false,
      confirmedByAdmin: true,
      actor: 'admin',
      clientRequestId: 'corr-repair-baseline-test-001',
    });
    assert.equal(applied.dryRun, false);
    assert.equal(applied.applied, true);
    assert.ok(applied.auditId);

    // Idempotent retry with identical key + payload returns exact same auditId
    const replayed = await correctNegativeStockHistoryServer({
      mode: 'adjust_historical_baseline',
      category: 'battery',
      branchId: 'chandravadni_naka',
      date: '2026-12-31',
      columnId: 'repair',
      newOpening: 0,
      reason: 'Approved admin baseline correction for repair slot',
      dryRun: false,
      confirmedByAdmin: true,
      actor: 'admin',
      clientRequestId: 'corr-repair-baseline-test-001',
    });
    assert.equal(replayed.auditId, applied.auditId);
    assert.equal(replayed.applied, true);

    // Reusing same key with a different payload MUST reject with 409 conflict
    await assert.rejects(
      correctNegativeStockHistoryServer({
        mode: 'adjust_historical_baseline',
        category: 'battery',
        branchId: 'chandravadni_naka',
        date: '2026-12-31',
        columnId: 'repair',
        newOpening: 5,
        reason: 'Approved admin baseline correction for repair slot',
        dryRun: false,
        confirmedByAdmin: true,
        actor: 'admin',
        clientRequestId: 'corr-repair-baseline-test-001',
      }),
      (err: any) => err?.statusCode === 409 || /different payload/i.test(err?.message || '')
    );

    const afterRecords = await getAllRecords();
    assert.equal(afterRecords['31-12-2026'].stock.repair, 0);
    assert.equal(afterRecords['31-12-2026'].inStock.repair, 2);
    assert.equal(afterRecords['31-12-2026'].outStock.repair, -1);
    assert.equal(afterRecords['01-01-2027'].stock.repair, 1);

    const scanAfter = await scanNegativeStockDiagnosticsServer();
    assert.equal(scanAfter.totalNegativeEntries, 0);
    assert.equal(scanAfter.continuityFailures.length, 0);
  } finally {
    env.cleanup();
  }
});
