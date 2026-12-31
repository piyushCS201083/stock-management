import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  __setDbAdaptersForTesting,
  __setLocalDataFileForTesting,
  applyReconciliationWithReport,
  generateReconciliationDryRunReport,
  generateReconciliationReport,
} from '../server/db.ts';
import {
  DEFAULT_BATTERY_COLUMNS,
  DEFAULT_CHARGER_COLUMNS,
  DEFAULT_CHASSIS_COLUMNS,
  DEFAULT_CONTROLLER_COLUMNS,
  DEFAULT_MOTOR_COLUMNS,
  DEFAULT_VEHICLE_COLUMNS,
} from '../src/types/stock.ts';

function setupLocalReconciliationDb(stateOverrides: Record<string, any> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volmo-p04-recon-'));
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
    ...stateOverrides,
  };

  const initialJson = JSON.stringify(baseState, null, 2);
  fs.writeFileSync(dbFile, initialJson, 'utf-8');

  __setDbAdaptersForTesting({
    pgPool: null,
    isPostgresConnected: false,
    supabaseClient: null,
    isSupabaseReady: false,
  });
  __setLocalDataFileForTesting(dbFile, path.join(dir, 'nonexistent-legacy.json'));

  return {
    dir,
    dbFile,
    initialBytes: Buffer.from(initialJson, 'utf-8'),
    cleanup: () => {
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
        id: `evt_${Math.random().toString(36).slice(2, 8)}`,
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

test('P0-4 1: Clean balanced inventory across all 6 categories reports zero discrepancies and accurate matchedSlots', async () => {
  const env = setupLocalReconciliationDb({
    records: {
      '20-12-2026': {
        date: '20-12-2026',
        branchId: 'chandravadni_naka',
        stock: { '60x24_flat': 1 },
        inStock: {},
        outStock: {},
        inCause: {},
        outCause: {},
      },
    },
    serials: {
      'BAT-CLEAN-1': makeSerial({ serialNo: 'BAT-CLEAN-1', modelId: '60x24_flat' }),
    },
    chargerLedgers: {
      '20-12-2026': {
        date: '20-12-2026',
        branchId: 'chandravadni_naka',
        stock: { '48v3ah': 1 },
        inStock: {},
        outStock: {},
        inCause: {},
        outCause: {},
      },
    },
    chargerSerials: {
      'CHG-CLEAN-1': makeSerial({ serialNo: 'CHG-CLEAN-1', modelId: '48v3ah', modelName: '48V 3AH' }),
    },
    vehicleLedgers: {
      '20-12-2026': {
        date: '20-12-2026',
        branchId: 'chandravadni_naka',
        stock: { vista: 1 },
        inStock: {},
        outStock: {},
        inCause: {},
        outCause: {},
        colourLedger: { vista: { Black: { opening: 1, in: 0, out: 0 } } },
      },
    },
    vehicleSerials: {
      'VEH-CLEAN-1': makeSerial({
        serialNo: 'VEH-CLEAN-1',
        modelId: 'vista',
        modelName: 'Vista',
        chassisNo: 'CHS-VEH-1',
        motorNo: 'MTR-VEH-1',
        controllerNo: 'CTL-VEH-1',
      }),
    },
    chassisLedgers: {
      'vehicle_factory::20-12-2026': {
        date: '20-12-2026',
        branchId: 'vehicle_factory',
        stock: { vista: 1 },
        inStock: {},
        outStock: {},
        inCause: {},
        outCause: {},
      },
    },
    chassisSerials: {
      'CHS-CLEAN-1': makeSerial({ serialNo: 'CHS-CLEAN-1', branchId: 'vehicle_factory', modelId: 'vista', modelName: 'Vista' }),
    },
    motorLedgers: {
      'vehicle_factory::20-12-2026': {
        date: '20-12-2026',
        branchId: 'vehicle_factory',
        stock: { vista: 1 },
        inStock: {},
        outStock: {},
        inCause: {},
        outCause: {},
      },
    },
    motorSerials: {
      'MTR-CLEAN-1': makeSerial({ serialNo: 'MTR-CLEAN-1', branchId: 'vehicle_factory', modelId: 'vista', modelName: 'Vista' }),
    },
    controllerLedgers: {
      'vehicle_factory::20-12-2026': {
        date: '20-12-2026',
        branchId: 'vehicle_factory',
        stock: { vista: 1 },
        inStock: {},
        outStock: {},
        inCause: {},
        outCause: {},
      },
    },
    controllerSerials: {
      'CTL-CLEAN-1': makeSerial({ serialNo: 'CTL-CLEAN-1', branchId: 'vehicle_factory', modelId: 'vista', modelName: 'Vista' }),
    },
  });

  try {
    const report = await generateReconciliationReport();
    assert.equal(report.dryRun, true);
    assert.equal(report.summary.totalDiscrepancies, 0);
    assert.equal(report.summary.matchedSlots, 6);
    assert.equal(report.summary.successfullyReconciled, 6);
    assert.equal(report.summary.totalRecordsChecked, 12);
  } finally {
    env.cleanup();
  }
});

test('P0-4 2: Detects duplicate normalized serials, duplicate active vehicle chassis/motor/controller, and charger box link mismatch', async () => {
  const env = setupLocalReconciliationDb({
    serials: {
      'bat-dup-1': makeSerial({ serialNo: 'BAT-DUP-1', branchId: 'chandravadni_naka' }),
      'BAT-DUP-1': makeSerial({ serialNo: 'BAT-DUP-1', branchId: 'morar' }),
    },
    vehicleSerials: {
      'VEH-1': makeSerial({
        serialNo: 'VEH-1',
        modelId: 'vista',
        chassisNo: 'CHS-SHARED',
        motorNo: 'MTR-SHARED',
        controllerNo: 'CTL-SHARED',
      }),
      'VEH-2': makeSerial({
        serialNo: 'VEH-2',
        modelId: 'vista',
        chassisNo: 'CHS-SHARED',
        motorNo: 'MTR-SHARED',
        controllerNo: 'CTL-SHARED',
      }),
    },
    chargerSerials: {
      'CHG-BOX-1': makeSerial({ serialNo: 'CHG-BOX-1', modelId: '48v3ah', boxId: 'box_other' }),
    },
    chargerBoxes: {
      box_main: {
        id: 'box_main',
        boxCode: 'VOLMO-CH-BOX-001',
        boxName: 'Box 1',
        productType: 'charger',
        modelId: '48v3ah',
        modelName: '48V 3AH',
        capacity: 30,
        branchId: 'chandravadni_naka',
        status: 'partial',
        serialNos: ['CHG-BOX-1'],
        inwardDate: '20-12-2026',
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
    },
  });

  try {
    const report = await generateReconciliationReport();
    assert.ok(report.summary.duplicateSerials >= 5, `expected >=5 duplicate serial findings, got ${report.summary.duplicateSerials}`);
    assert.ok(report.discrepancies.some((d) => d.category === 'battery' && d.serialNo === 'BAT-DUP-1' && d.discrepancyType === 'duplicate_serial'));
    assert.ok(report.discrepancies.some((d) => d.category === 'vehicle' && d.serialNo === 'CHS-SHARED' && d.discrepancyType === 'duplicate_serial'));
    assert.ok(report.discrepancies.some((d) => d.category === 'charger' && d.serialNo === 'CHG-BOX-1' && d.discrepancyType === 'duplicate_serial'));
  } finally {
    env.cleanup();
  }
});

test('P0-4 3: Detects missing serials across ledger, transfers, charger boxes, and manufacturing logs plus orphan/placeholder serials', async () => {
  const env = setupLocalReconciliationDb({
    records: {
      '20-12-2026': {
        date: '20-12-2026',
        branchId: 'chandravadni_naka',
        stock: { '60x24_flat': 3, '60x30_flat': 0 },
        inStock: {},
        outStock: {},
        inCause: {},
        outCause: {},
      },
    },
    serials: {
      'BAT-ONLY-1': makeSerial({ serialNo: 'BAT-ONLY-1', modelId: '60x24_flat' }),
      'BAT-SYNTH-RCV-1': makeSerial({ serialNo: 'BAT-SYNTH-RCV-1', modelId: '60x30_flat' }),
    },
    chargerBoxes: {
      box_1: {
        id: 'box_1',
        boxCode: 'BOX-1',
        boxName: 'Box 1',
        productType: 'charger',
        modelId: '48v3ah',
        modelName: '48V 3AH',
        capacity: 30,
        branchId: 'chandravadni_naka',
        status: 'partial',
        serialNos: ['CHG-GHOST-1'],
        inwardDate: '20-12-2026',
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
    },
    branchTransfers: [
      {
        id: 'trf_miss',
        fromBranchId: 'chandravadni_naka',
        fromBranchName: 'CN',
        toBranchId: 'morar',
        toBranchName: 'Morar',
        date: '20-12-2026',
        category: 'battery',
        status: 'pending',
        createdAt: '2026-12-20T00:00:00.000Z',
        items: [{ id: 'i1', modelId: '60x24_flat', modelName: '60x24', quantity: 1, serialNos: ['BAT-NO-MASTER'] }],
      },
    ],
    manufacturingLogs: {
      mfg_1: {
        id: 'mfg_1',
        date: '20-12-2026',
        timestamp: '2026-12-20T00:00:00.000Z',
        branchId: 'vehicle_factory',
        modelId: 'vista',
        modelName: 'Vista',
        colour: 'Black',
        vehicleSerialNo: 'VEH-MFG-MISSING',
        chassisNo: 'CHS-1',
        motorNo: 'MTR-1',
        controllerNo: 'CTL-1',
        performedBy: 'v',
      },
    },
  });

  try {
    const report = await generateReconciliationReport();
    assert.ok(report.summary.missingSerials >= 4);
    assert.ok(report.summary.orphanSerials >= 2);
    assert.ok(report.discrepancies.some((d) => d.discrepancyType === 'missing_serial' && d.serialNo === 'BAT-NO-MASTER'));
    assert.ok(report.discrepancies.some((d) => d.discrepancyType === 'missing_serial' && d.serialNo === 'CHG-GHOST-1'));
    assert.ok(report.discrepancies.some((d) => d.discrepancyType === 'missing_serial' && d.serialNo === 'VEH-MFG-MISSING'));
    assert.ok(report.discrepancies.some((d) => d.discrepancyType === 'orphan_serial' && d.serialNo === 'BAT-SYNTH-RCV-1'));
  } finally {
    env.cleanup();
  }
});

test('P0-4 4: Detects negative stock, vehicle colourLedger sum mismatch, and invalid/non-factory locations', async () => {
  const env = setupLocalReconciliationDb({
    records: {
      '20-12-2026': {
        date: '20-12-2026',
        branchId: 'chandravadni_naka',
        stock: { '60x24_flat': 1 },
        inStock: {},
        outStock: { '60x24_flat': -3 },
        inCause: {},
        outCause: {},
      },
      'ghost_branch::20-12-2026': {
        date: '20-12-2026',
        branchId: 'ghost_branch',
        stock: {},
        inStock: {},
        outStock: {},
        inCause: {},
        outCause: {},
      },
    },
    vehicleLedgers: {
      '20-12-2026': {
        date: '20-12-2026',
        branchId: 'chandravadni_naka',
        stock: { vista: 2 },
        inStock: {},
        outStock: {},
        inCause: {},
        outCause: {},
        colourLedger: {
          vista: {
            Black: { opening: 0, in: 0, out: -1 },
            White: { opening: 1, in: 0, out: 0 },
          },
        },
      },
    },
    serials: {
      'BAT-BAD-LOC': makeSerial({ serialNo: 'BAT-BAD-LOC', branchId: 'unknown_depot' }),
    },
    chassisSerials: {
      'CHS-WRONG-BRANCH': makeSerial({ serialNo: 'CHS-WRONG-BRANCH', branchId: 'morar', modelId: 'vista' }),
    },
  });

  try {
    const report = await generateReconciliationReport();
    assert.ok(report.summary.negativeStock >= 2);
    assert.ok(report.summary.invalidLocations >= 2);
    assert.ok(report.summary.locationMismatches >= 1);
    assert.ok(report.summary.stockQuantityMismatches >= 1);
    assert.ok(report.discrepancies.some((d) => d.discrepancyType === 'location_mismatch' && d.serialNo === 'CHS-WRONG-BRANCH'));
  } finally {
    env.cleanup();
  }
});

test('P0-4 5: Detects duplicate ledger transaction IDs, duplicate same-day serial movements, and duplicate serial history event IDs', async () => {
  const env = setupLocalReconciliationDb({
    records: {
      '20-12-2026': {
        date: '20-12-2026',
        branchId: 'chandravadni_naka',
        stock: { '60x24_flat': 1 },
        inStock: {},
        outStock: {},
        inCause: {},
        outCause: {},
        transactions: [
          {
            id: 'tx_dup_1',
            timestamp: '2026-12-20T09:00:00.000Z',
            date: '20-12-2026',
            branchId: 'chandravadni_naka',
            category: 'battery',
            action: 'in',
            modelId: '60x24_flat',
            modelName: '60×24 FLAT',
            quantity: 1,
            serialNos: ['BAT-MV-1'],
            performedBy: 'c',
          },
          {
            id: 'tx_dup_2',
            timestamp: '2026-12-20T09:05:00.000Z',
            date: '20-12-2026',
            branchId: 'chandravadni_naka',
            category: 'battery',
            action: 'in',
            modelId: '60x24_flat',
            modelName: '60×24 FLAT',
            quantity: 1,
            serialNos: ['BAT-MV-1'],
            performedBy: 'c',
          },
        ],
      },
      'morar::20-12-2026': {
        date: '20-12-2026',
        branchId: 'morar',
        stock: {},
        inStock: {},
        outStock: {},
        inCause: {},
        outCause: {},
        transactions: [
          {
            id: 'tx_dup_1',
            timestamp: '2026-12-20T10:00:00.000Z',
            date: '20-12-2026',
            branchId: 'morar',
            category: 'battery',
            action: 'in',
            modelId: '60x24_flat',
            modelName: '60×24 FLAT',
            quantity: 1,
            performedBy: 'm',
          },
        ],
      },
    },
    serials: {
      'BAT-MV-1': makeSerial({
        serialNo: 'BAT-MV-1',
        history: [
          { id: 'evt_same', timestamp: '2026-12-20T09:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'a' },
          { id: 'evt_same', timestamp: '2026-12-20T09:01:00.000Z', date: '20-12-2026', type: 'in', cause: 'b' },
        ],
      }),
    },
  });

  try {
    const report = await generateReconciliationReport();
    assert.ok(report.summary.duplicateMovements >= 3, `expected >=3 duplicate movements, got ${report.summary.duplicateMovements}`);
  } finally {
    env.cleanup();
  }
});

test('P0-4 6: Detects inconsistent transfer states, duplicate pending transfers, and post-transfer source location mismatch', async () => {
  const env = setupLocalReconciliationDb({
    serials: {
      'BAT-STUCK': makeSerial({ serialNo: 'BAT-STUCK', branchId: 'chandravadni_naka', status: 'in_stock' }),
      'BAT-DUAL': makeSerial({ serialNo: 'BAT-DUAL', branchId: 'chandravadni_naka', status: 'in_stock' }),
      'BAT-DISP': makeSerial({ serialNo: 'BAT-DISP', branchId: 'chandravadni_naka', status: 'dispatched', history: [] }),
    },
    branchTransfers: [
      {
        id: 'trf_stuck_received',
        fromBranchId: 'chandravadni_naka',
        fromBranchName: 'CN',
        toBranchId: 'morar',
        toBranchName: 'Morar',
        date: '20-12-2026',
        category: 'battery',
        status: 'pending', // MISMATCH: item already marked received
        createdAt: '2026-12-20T08:00:00.000Z',
        items: [{ id: 'i1', modelId: '60x24_flat', modelName: '60x24', quantity: 1, serialNos: ['BAT-STUCK'], received: true, receivedAt: '2026-12-20T09:00:00.000Z' }],
      },
      {
        id: 'trf_pend_1',
        fromBranchId: 'chandravadni_naka',
        fromBranchName: 'CN',
        toBranchId: 'morar',
        toBranchName: 'Morar',
        date: '20-12-2026',
        category: 'battery',
        status: 'pending',
        createdAt: '2026-12-20T10:00:00.000Z',
        items: [{ id: 'i1', modelId: '60x24_flat', modelName: '60x24', quantity: 1, serialNos: ['BAT-DUAL'] }],
      },
      {
        id: 'trf_pend_2',
        fromBranchId: 'chandravadni_naka',
        fromBranchName: 'CN',
        toBranchId: 'yard_city_center',
        toBranchName: 'Yard',
        date: '20-12-2026',
        category: 'battery',
        status: 'pending',
        createdAt: '2026-12-20T11:00:00.000Z',
        items: [{ id: 'i1', modelId: '60x24_flat', modelName: '60x24', quantity: 1, serialNos: ['BAT-DUAL', 'BAT-DISP'] }],
      },
    ],
  });

  try {
    const report = await generateReconciliationReport();
    assert.ok(report.summary.inconsistentTransferStates >= 3);
    assert.ok(report.summary.locationMismatches >= 1);
    assert.ok(report.discrepancies.some((d) => d.serialNo === 'BAT-STUCK' && d.discrepancyType === 'location_mismatch'));
    assert.ok(report.discrepancies.some((d) => d.serialNo === 'BAT-DUAL' && d.discrepancyType === 'inconsistent_transfer_state'));
    assert.ok(report.discrepancies.some((d) => d.serialNo === 'BAT-DISP' && d.discrepancyType === 'inconsistent_transfer_state'));
  } finally {
    env.cleanup();
  }
});

test('P0-4 7: Detects serial status mismatches and in_transit charger box without matching pending transfer', async () => {
  const env = setupLocalReconciliationDb({
    serials: {
      'BAT-ACTIVE-OUT': makeSerial({
        serialNo: 'BAT-ACTIVE-OUT',
        status: 'in_stock',
        history: [{ id: 'e1', timestamp: '2026-12-20T10:00:00.000Z', date: '20-12-2026', type: 'out', cause: 'sold' }],
      }),
      'BAT-DISP-IN': makeSerial({
        serialNo: 'BAT-DISP-IN',
        status: 'dispatched',
        history: [{ id: 'e2', timestamp: '2026-12-20T12:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'returned' }],
      }),
      'BAT-REP-MODEL': makeSerial({
        serialNo: 'BAT-REP-MODEL',
        status: 'in_repair',
        modelId: '60x24_flat',
        history: [],
      }),
    },
    chargerBoxes: {
      box_transit: {
        id: 'box_transit',
        boxCode: 'VOLMO-CH-BOX-999',
        boxName: 'Orphan Transit Box',
        productType: 'charger',
        modelId: '48v3ah',
        modelName: '48V 3AH',
        capacity: 30,
        branchId: 'chandravadni_naka',
        destinationBranchId: 'morar',
        status: 'in_transit',
        serialNos: [],
        inwardDate: '20-12-2026',
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
    },
  });

  try {
    const report = await generateReconciliationReport();
    assert.ok(report.summary.statusMismatches >= 4);
    assert.ok(report.discrepancies.some((d) => d.serialNo === 'BAT-ACTIVE-OUT' && d.expectedStatus === 'dispatched'));
    assert.ok(report.discrepancies.some((d) => d.serialNo === 'BAT-DISP-IN' && d.expectedStatus === 'in_stock'));
    assert.ok(report.discrepancies.some((d) => d.serialNo === 'VOLMO-CH-BOX-999' && d.discrepancyType === 'status_mismatch'));
  } finally {
    env.cleanup();
  }
});

test('P0-4 8: Supports filtering by model, location, discrepancyType, status, and date range with accurate filtered summaries', async () => {
  const env = setupLocalReconciliationDb({
    records: {
      '10-12-2026': {
        date: '10-12-2026',
        branchId: 'chandravadni_naka',
        stock: { '60x24_flat': 2 },
        inStock: {},
        outStock: {},
        inCause: {},
        outCause: {},
      },
      'morar::25-12-2026': {
        date: '25-12-2026',
        branchId: 'morar',
        stock: { '60x30_flat': 1 },
        inStock: {},
        outStock: {},
        inCause: {},
        outCause: {},
      },
    },
  });

  try {
    const byBranch = await generateReconciliationReport({ branchId: 'morar' });
    assert.equal(byBranch.summary.totalDiscrepancies, 1);
    assert.equal(byBranch.discrepancies[0].modelId, '60x30_flat');

    const byModel = await generateReconciliationReport({ modelId: '60x24' });
    assert.equal(byModel.summary.totalDiscrepancies, 1);
    assert.equal(byModel.discrepancies[0].currentLocation, 'chandravadni_naka');

    const byType = await generateReconciliationReport({ discrepancyType: 'duplicate_serial' });
    assert.equal(byType.summary.totalDiscrepancies, 0);

    const byDate = await generateReconciliationReport({ dateFrom: '2026-12-20', dateTo: '2026-12-30' });
    assert.equal(byDate.summary.totalDiscrepancies, 1);
    assert.equal(byDate.discrepancies[0].eventDate, '25-12-2026');

    const byStatus = await generateReconciliationReport({ status: '0 active' });
    assert.equal(byStatus.summary.totalDiscrepancies, 2);
  } finally {
    env.cleanup();
  }
});

test('P0-4 9: generateReconciliationReport is strictly read-only and never modifies database bytes', async () => {
  const env = setupLocalReconciliationDb({
    serials: {
      'BAT-ORPHAN': makeSerial({ serialNo: 'BAT-ORPHAN', modelId: '60x24_flat' }),
    },
  });

  try {
    const report = await generateReconciliationReport();
    assert.ok(report.summary.totalDiscrepancies > 0);
    assert.ok(fs.readFileSync(env.dbFile).equals(env.initialBytes), 'Read-only report must not alter DB file');
  } finally {
    env.cleanup();
  }
});

test('P0-4 10: applyReconciliationWithReport requires confirmedByAdmin: true and reconciles excess serials safely when confirmed', async () => {
  const env = setupLocalReconciliationDb({
    records: {
      '20-12-2026': {
        date: '20-12-2026',
        branchId: 'chandravadni_naka',
        stock: { '60x24_flat': 0 },
        inStock: {},
        outStock: {},
        inCause: {},
        outCause: {},
      },
    },
    serials: {
      'BAT-EXCESS-1': makeSerial({ serialNo: 'BAT-EXCESS-1', modelId: '60x24_flat' }),
    },
  });

  try {
    // Unconfirmed call must make zero mutations
    const dry = await applyReconciliationWithReport({ confirmedByAdmin: false, categories: ['battery'] });
    assert.equal(dry.requiresAdminConfirmation, true);
    assert.equal(dry.reconciled.removedCount, 0);
    assert.ok(fs.readFileSync(env.dbFile).equals(env.initialBytes), 'Unconfirmed apply must not modify DB');

    // Confirmed call preserves active excess serial (0 auto-deleted) and flags it for admin investigation
    const applied = await applyReconciliationWithReport({ confirmedByAdmin: true, categories: ['battery'] });
    assert.equal(applied.reconciled.removedCount, 0);
    assert.ok((applied.reconciled.flaggedCount ?? 0) >= 1);
    assert.ok((applied.report.summary.preservedActiveSerialsCount ?? 0) >= 1);
    const afterDb = JSON.parse(fs.readFileSync(env.dbFile, 'utf-8'));
    assert.ok(afterDb.serials['BAT-EXCESS-1'], 'Active serial MUST NEVER be auto-deleted during reconciliation');
  } finally {
    env.cleanup();
  }
});

test('P0-4 11: Existing generateReconciliationDryRunReport remains backward compatible', async () => {
  const env = setupLocalReconciliationDb({
    records: {
      '20-12-2026': {
        date: '20-12-2026',
        branchId: 'chandravadni_naka',
        stock: { '60x24_flat': 2 },
        inStock: {},
        outStock: {},
        inCause: {},
        outCause: {},
      },
    },
  });

  try {
    const legacy = await generateReconciliationDryRunReport({ categories: ['battery'] });
    assert.equal(legacy.dryRun, true);
    assert.equal(legacy.summary.nonSerializedStockSlots, 1);
    assert.equal(legacy.discrepancies[0].type, 'stock_without_serials');
  } finally {
    env.cleanup();
  }
});
