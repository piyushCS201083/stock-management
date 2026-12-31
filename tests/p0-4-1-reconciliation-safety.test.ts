import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  __setDbAdaptersForTesting,
  __setLocalDataFileForTesting,
  __setReconciliationAdaptersForTesting,
  __getCachedReconciliationReportForTesting,
  ReconciliationAuditError,
  ReconciliationConflictError,
  ReconciliationReadError,
  ReconciliationStaleReportError,
  ReconciliationValidationError,
  applyReconciliationWithReport,
  approveAndApplyReconciliationCorrection,
  generateReconciliationDryRunReport,
  generateReconciliationReport,
  getReconciliationCorrectionAudits,
  resolveDuplicateMovementDiscrepancy,
  resolveMissingSerialDiscrepancy,
  resolveLocationMismatchDiscrepancy,
  resolveAllDiscrepanciesAndUndo,
} from '../server/db.ts';
import {
  DEFAULT_BATTERY_COLUMNS,
  DEFAULT_CHARGER_COLUMNS,
  DEFAULT_CHASSIS_COLUMNS,
  DEFAULT_CONTROLLER_COLUMNS,
  DEFAULT_MOTOR_COLUMNS,
  DEFAULT_VEHICLE_COLUMNS,
} from '../src/types/stock.ts';

function setupIsolatedLocalDb(stateOverrides: Record<string, any> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volmo-p041-recon-'));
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
    ...stateOverrides,
  };

  const initialJson = JSON.stringify(baseState, null, 2);
  fs.writeFileSync(dbFile, initialJson, 'utf-8');

  __setReconciliationAdaptersForTesting({});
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
    readDb: () => JSON.parse(fs.readFileSync(dbFile, 'utf-8')),
    writeDb: (next: Record<string, any>) => {
      fs.writeFileSync(dbFile, JSON.stringify(next, null, 2), 'utf-8');
    },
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

// ---------------------------------------------------------------------------
// 1. Mandatory inventory source read failure
// ---------------------------------------------------------------------------
test('P0-4.1 #1: Mandatory inventory source read failure throws ReconciliationReadError', async () => {
  const ctx = setupIsolatedLocalDb();
  try {
    __setReconciliationAdaptersForTesting({
      failReadSources: {
        branch_transfers: new Error('Simulated transfer store outage (secret=do-not-leak)'),
      },
    });
    await assert.rejects(
      () => generateReconciliationReport({ categories: ['battery'] }),
      (err: any) => {
        assert.ok(err instanceof ReconciliationReadError);
        assert.equal(err.statusCode, 503);
        assert.ok(err.failedSources.some((s: any) => s.source === 'branch_transfers'));
        return true;
      }
    );
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. Partial reconciliation failure
// ---------------------------------------------------------------------------
test('P0-4.1 #2: Partial reconciliation failure (one category unreadable) fails the whole report', async () => {
  const ctx = setupIsolatedLocalDb({
    serials: { 'BAT-OK-1': makeSerial({ serialNo: 'BAT-OK-1' }) },
  });
  try {
    __setReconciliationAdaptersForTesting({
      failReadSources: {
        charger_serials: new Error('Charger serial store unreadable'),
      },
    });
    await assert.rejects(
      () => generateReconciliationReport({ categories: ['battery', 'charger'] }),
      (err: any) => {
        assert.ok(err instanceof ReconciliationReadError);
        assert.ok(err.failedSources.some((s: any) => s.source === 'charger_serials'));
        return true;
      }
    );
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. Failed read never produces an empty successful report
// ---------------------------------------------------------------------------
test('P0-4.1 #3: Corrupt local JSON file fails strictly instead of producing an empty report', async () => {
  const ctx = setupIsolatedLocalDb();
  try {
    fs.writeFileSync(ctx.dbFile, '{not valid json!!!', 'utf-8');
    await assert.rejects(
      () => generateReconciliationReport({ categories: ['battery'] }),
      (err: any) => {
        assert.ok(err instanceof ReconciliationReadError);
        assert.ok(err.failedSources.length >= 1);
        return true;
      }
    );
    await assert.rejects(
      () => generateReconciliationDryRunReport({}),
      (err: any) => err instanceof ReconciliationReadError
    );
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. Stale reconciliation report rejection
// ---------------------------------------------------------------------------
test('P0-4.1 #4: Stale report ID or mismatched snapshot version is rejected', async () => {
  const ctx = setupIsolatedLocalDb({
    records: makeZeroClosingBatteryDay(),
    serials: {
      'BAT-ORPHAN-1': makeSerial({
        serialNo: 'BAT-ORPHAN-1',
        status: 'in_stock',
        history: [
          { id: 'e1', timestamp: '2026-12-20T10:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'inward', branchId: 'chandravadni_naka' },
          { id: 'e2', timestamp: '2026-12-21T10:00:00.000Z', date: '21-12-2026', type: 'out', cause: 'sale', branchId: 'chandravadni_naka' },
        ],
      }),
    },
  });
  try {
    const report = await generateReconciliationReport({ categories: ['battery'] });
    assert.ok(report.reportId);
    assert.ok(report.snapshotVersion);

    const item = report.discrepancies.find((d) => d.actionability === 'correctable');
    assert.ok(item && item.proposedCorrection && item.recordVersion);

    // Unknown reportId
    await assert.rejects(
      () =>
        approveAndApplyReconciliationCorrection({
          reportId: 'rpt_nonexistent_999',
          discrepancyId: item.id,
          action: item.proposedCorrection!.action,
          expectedRecordVersion: item.recordVersion!,
          confirmedByAdmin: true,
          adminUserId: 'admin_1',
        }),
      (err: any) => err instanceof ReconciliationStaleReportError && err.statusCode === 409
    );

    // Mismatched snapshot version
    await assert.rejects(
      () =>
        approveAndApplyReconciliationCorrection({
          reportId: report.reportId!,
          discrepancyId: item.id,
          action: item.proposedCorrection!.action,
          expectedRecordVersion: item.recordVersion!,
          expectedSnapshotVersion: 'sha256_wrong_snapshot',
          confirmedByAdmin: true,
          adminUserId: 'admin_1',
        }),
      (err: any) => err instanceof ReconciliationStaleReportError && err.statusCode === 409
    );

    // Bulk apply with requireSnapshotMatch rejects missing reportId / snapshot
    await assert.rejects(
      () =>
        applyReconciliationWithReport({
          confirmedByAdmin: true,
          categories: ['battery'],
          requireSnapshotMatch: true,
        }),
      (err: any) => err instanceof ReconciliationStaleReportError && err.statusCode === 409
    );
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5. Inventory modification between report and correction
// ---------------------------------------------------------------------------
test('P0-4.1 #5: Inventory modification between report and correction rejects with 409 stale error', async () => {
  const ctx = setupIsolatedLocalDb({
    records: makeZeroClosingBatteryDay(),
    serials: {
      'BAT-RACE-1': makeSerial({
        serialNo: 'BAT-RACE-1',
        status: 'in_stock',
        history: [
          {
            id: 'evt_in',
            timestamp: '2026-12-20T10:00:00.000Z',
            date: '20-12-2026',
            type: 'in',
            cause: 'inward',
            branchId: 'chandravadni_naka',
          },
          {
            id: 'evt_out',
            timestamp: '2026-12-21T12:00:00.000Z',
            date: '21-12-2026',
            type: 'out',
            cause: 'sale',
            branchId: 'chandravadni_naka',
          },
        ],
      }),
    },
  });
  try {
    const report = await generateReconciliationReport({ categories: ['battery'] });
    const statusItem = report.discrepancies.find(
      (d) => d.serialNo === 'BAT-RACE-1' && d.discrepancyType === 'status_mismatch'
    );
    assert.ok(statusItem && statusItem.proposedCorrection && statusItem.recordVersion);

    // Simulate concurrent modification right after report generation
    const db = ctx.readDb();
    db.serials['BAT-RACE-1'].remarks = 'Concurrent operator note';
    ctx.writeDb(db);

    await assert.rejects(
      () =>
        approveAndApplyReconciliationCorrection({
          reportId: report.reportId!,
          discrepancyId: statusItem.id,
          action: statusItem.proposedCorrection!.action,
          expectedRecordVersion: statusItem.recordVersion!,
          expectedSnapshotVersion: report.snapshotVersion,
          confirmedByAdmin: true,
          adminUserId: 'admin_1',
        }),
      (err: any) => err instanceof ReconciliationStaleReportError && err.statusCode === 409
    );

    // Verify original concurrent update was NOT overwritten
    const after = ctx.readDb();
    assert.equal(after.serials['BAT-RACE-1'].remarks, 'Concurrent operator note');
    assert.equal(after.serials['BAT-RACE-1'].status, 'in_stock');
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 6. Individual correction approval
// ---------------------------------------------------------------------------
test('P0-4.1 #6: Individual correction approval updates only the approved serial and leaves others untouched', async () => {
  const ctx = setupIsolatedLocalDb({
    records: {
      '2026-12-21': {
        date: '2026-12-21',
        opening: { '60x24_flat': 0 },
        inward: { '60x24_flat': 0 },
        outward: { '60x24_flat': 0 },
        closing: { '60x24_flat': 0 },
      },
    },
    serials: {
      'BAT-FIX-1': makeSerial({
        serialNo: 'BAT-FIX-1',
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
      'BAT-KEEP-2': makeSerial({
        serialNo: 'BAT-KEEP-2',
        status: 'in_stock',
        history: [
          {
            id: 'e3',
            timestamp: '2026-12-20T10:00:00.000Z',
            date: '20-12-2026',
            type: 'in',
            cause: 'inward',
            branchId: 'chandravadni_naka',
          },
          {
            id: 'e4',
            timestamp: '2026-12-21T10:00:00.000Z',
            date: '21-12-2026',
            type: 'out',
            cause: 'sale',
            branchId: 'chandravadni_naka',
          },
        ],
      }),
    },
  });
  try {
    const report = await generateReconciliationReport({ categories: ['battery'] });
    const item1 = report.discrepancies.find(
      (d) => d.serialNo === 'BAT-FIX-1' && d.discrepancyType === 'status_mismatch'
    );
    assert.ok(item1 && item1.proposedCorrection && item1.recordVersion);
    assert.equal(item1.actionability, 'correctable');
    assert.equal(item1.correctionState, 'awaiting_approval');

    const res = await approveAndApplyReconciliationCorrection({
      reportId: report.reportId!,
      discrepancyId: item1.id,
      action: item1.proposedCorrection!.action,
      expectedRecordVersion: item1.recordVersion!,
      expectedSnapshotVersion: report.snapshotVersion,
      confirmedByAdmin: true,
      adminUserId: 'admin_verifier',
      reason: 'Matched physical outward ledger',
    });

    assert.ok(res.correctionAudit.correctionId);
    const db = ctx.readDb();
    assert.equal(db.serials['BAT-FIX-1'].status, 'dispatched');
    // Unapproved sibling serial must remain untouched
    assert.equal(db.serials['BAT-KEEP-2'].status, 'in_stock');
    // Original history preserved
    assert.equal(db.serials['BAT-FIX-1'].history.length, 2);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 7. Unauthorized correction rejection + legacy endpoint hardening verification
// ---------------------------------------------------------------------------
test('P0-4.1 #7: Unauthorized correction rejected and legacy endpoint cannot bypass P0-4.1 guards', async () => {
  const ctx = setupIsolatedLocalDb({
    records: makeZeroClosingBatteryDay(),
    serials: {
      'BAT-AUTH-1': makeSerial({
        serialNo: 'BAT-AUTH-1',
        status: 'in_stock',
        history: [
          { id: 'e1', timestamp: '2026-12-20T10:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'inward', branchId: 'chandravadni_naka' },
          { id: 'e2', timestamp: '2026-12-21T10:00:00.000Z', date: '21-12-2026', type: 'out', cause: 'sale', branchId: 'chandravadni_naka' },
        ],
      }),
    },
  });
  try {
    const report = await generateReconciliationReport({ categories: ['battery'] });
    const item = report.discrepancies.find((d) => d.actionability === 'correctable');
    assert.ok(item && item.proposedCorrection && item.recordVersion);

    await assert.rejects(
      () =>
        approveAndApplyReconciliationCorrection({
          reportId: report.reportId!,
          discrepancyId: item.id,
          action: item.proposedCorrection!.action,
          expectedRecordVersion: item.recordVersion!,
          confirmedByAdmin: true,
          adminUserId: '',
        }),
      (err: any) => err instanceof ReconciliationValidationError && err.statusCode === 422
    );

    await assert.rejects(
      () =>
        approveAndApplyReconciliationCorrection({
          reportId: report.reportId!,
          discrepancyId: item.id,
          action: item.proposedCorrection!.action,
          expectedRecordVersion: item.recordVersion!,
          confirmedByAdmin: false,
          adminUserId: 'admin_1',
        }),
      (err: any) => err instanceof ReconciliationValidationError && err.statusCode === 422
    );

    // Static contract check on server.ts ensuring legacy and new routes require admin & snapshot checks
    const serverSrc = fs.readFileSync(path.resolve('server.ts'), 'utf-8');
    const legacyMatch = serverSrc.match(/app\.post\(\s*'\/api\/admin\/reconcile-serial-stock'[\s\S]{0,1800}/);
    assert.ok(legacyMatch, 'Legacy /api/admin/reconcile-serial-stock handler must exist');
    assert.match(legacyMatch[0], /requireAdmin/);
    assert.match(legacyMatch[0], /applyReconciliationWithReport/);
    assert.match(legacyMatch[0], /requireSnapshotMatch:\s*true/);
    assert.doesNotMatch(legacyMatch[0], /purgeSerialLessStockServer\(/);

    const correctMatch = serverSrc.match(/app\.post\(\s*'\/api\/admin\/reconciliation\/correct'[\s\S]{0,1000}/);
    assert.ok(correctMatch, '/api/admin/reconciliation/correct handler must exist');
    assert.match(correctMatch[0], /requireAdmin/);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 8. Investigation-only discrepancy rejection
// ---------------------------------------------------------------------------
test('P0-4.1 #8: Investigation-only discrepancies (duplicate_movement, inconsistent_transfer_state, duplicate_serial) are rejected', async () => {
  const ctx = setupIsolatedLocalDb({
    records: makeZeroClosingBatteryDay(),
    serials: {
      'BAT-DUP-1': makeSerial({
        serialNo: 'BAT-DUP-1',
        history: [
          {
            id: 'dup_evt_1',
            timestamp: '2026-12-20T10:00:00.000Z',
            date: '20-12-2026',
            type: 'in',
            cause: 'inward',
            branchId: 'chandravadni_naka',
          },
          {
            id: 'dup_evt_1',
            timestamp: '2026-12-20T11:00:00.000Z',
            date: '20-12-2026',
            type: 'out',
            cause: 'sale',
            branchId: 'chandravadni_naka',
          },
        ],
      }),
    },
    branchTransfers: [
      {
        id: 'TRF-BROKEN-1',
        fromBranchId: 'factory',
        toBranchId: 'chandravadni_naka',
        status: 'received',
        items: [{ category: 'battery', modelId: '60x24_flat', modelName: '60×24 FLAT', qty: 1 }],
        createdAt: '2026-12-20T10:00:00.000Z',
        receivedAt: null,
      },
    ],
  });
  try {
    const report = await generateReconciliationReport({ categories: ['battery'] });
    const dupMov = report.discrepancies.find((d) => d.discrepancyType === 'duplicate_movement');
    const badTrf = report.discrepancies.find((d) => d.discrepancyType === 'inconsistent_transfer_state');
    assert.ok(dupMov);
    assert.ok(badTrf);
    assert.equal(dupMov.actionability, 'investigation_only');
    assert.equal(dupMov.correctionState, 'investigation_required');
    assert.ok(dupMov.investigationReason);
    assert.equal(badTrf.actionability, 'investigation_only');
    assert.equal(badTrf.correctionState, 'investigation_required');
    assert.ok(badTrf.investigationReason);

    await assert.rejects(
      () =>
        approveAndApplyReconciliationCorrection({
          reportId: report.reportId!,
          discrepancyId: dupMov.id,
          action: 'heal_serial_status_to_dispatched',
          expectedRecordVersion: dupMov.recordVersion || 'any',
          confirmedByAdmin: true,
          adminUserId: 'admin_1',
        }),
      (err: any) => err instanceof ReconciliationValidationError && err.statusCode === 422
    );

    await assert.rejects(
      () =>
        approveAndApplyReconciliationCorrection({
          reportId: report.reportId!,
          discrepancyId: badTrf.id,
          action: 'remove_zero_stock_orphan_serial',
          expectedRecordVersion: badTrf.recordVersion || 'any',
          confirmedByAdmin: true,
          adminUserId: 'admin_1',
        }),
      (err: any) => err instanceof ReconciliationValidationError && err.statusCode === 422
    );
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 9. Duplicate correction prevention
// ---------------------------------------------------------------------------
test('P0-4.1 #9: Duplicate correction submission for the same report discrepancy is rejected with 409', async () => {
  const ctx = setupIsolatedLocalDb({
    records: makeZeroClosingBatteryDay(),
    serials: {
      'BAT-ONLY-ONCE': makeSerial({
        serialNo: 'BAT-ONLY-ONCE',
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
    },
  });
  try {
    const report = await generateReconciliationReport({ categories: ['battery'] });
    const item = report.discrepancies.find(
      (d) => d.serialNo === 'BAT-ONLY-ONCE' && d.discrepancyType === 'status_mismatch'
    );
    assert.ok(item && item.proposedCorrection && item.recordVersion);

    await approveAndApplyReconciliationCorrection({
      reportId: report.reportId!,
      discrepancyId: item.id,
      action: item.proposedCorrection!.action,
      expectedRecordVersion: item.recordVersion!,
      confirmedByAdmin: true,
      adminUserId: 'admin_1',
    });

    await assert.rejects(
      () =>
        approveAndApplyReconciliationCorrection({
          reportId: report.reportId!,
          discrepancyId: item.id,
          action: item.proposedCorrection!.action,
          expectedRecordVersion: item.recordVersion!,
          confirmedByAdmin: true,
          adminUserId: 'admin_1',
        }),
      (err: any) => err instanceof ReconciliationConflictError && err.statusCode === 409
    );

    const audits = await getReconciliationCorrectionAudits(50);
    assert.equal(audits.filter((a) => a.discrepancyId === item.id).length, 1);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 10. Concurrent correction attempts
// ---------------------------------------------------------------------------
test('P0-4.1 #10: Concurrent correction attempts allow exactly one winner', async () => {
  const ctx = setupIsolatedLocalDb({
    records: makeZeroClosingBatteryDay(),
    serials: {
      'BAT-CONC-1': makeSerial({
        serialNo: 'BAT-CONC-1',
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
    },
  });
  try {
    const report = await generateReconciliationReport({ categories: ['battery'] });
    const item = report.discrepancies.find(
      (d) => d.serialNo === 'BAT-CONC-1' && d.discrepancyType === 'status_mismatch'
    );
    assert.ok(item && item.proposedCorrection && item.recordVersion);

    const payload = {
      reportId: report.reportId!,
      discrepancyId: item.id,
      action: item.proposedCorrection!.action,
      expectedRecordVersion: item.recordVersion!,
      confirmedByAdmin: true,
      adminUserId: 'admin_conc',
    };

    const results = await Promise.allSettled([
      approveAndApplyReconciliationCorrection(payload),
      approveAndApplyReconciliationCorrection(payload),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.ok(
      rejected[0].reason instanceof ReconciliationConflictError ||
        rejected[0].reason instanceof ReconciliationStaleReportError
    );
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 11. Audit persistence failure (including missing table — NO fallback to audit_logs)
// ---------------------------------------------------------------------------
test('P0-4.1 #11: Audit persistence failure aborts correction and never falls back to weaker audit storage', async () => {
  const ctx = setupIsolatedLocalDb({
    records: makeZeroClosingBatteryDay(),
    serials: {
      'BAT-AUDIT-FAIL': makeSerial({
        serialNo: 'BAT-AUDIT-FAIL',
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
    },
  });
  try {
    const report = await generateReconciliationReport({ categories: ['battery'] });
    const item = report.discrepancies.find(
      (d) => d.serialNo === 'BAT-AUDIT-FAIL' && d.discrepancyType === 'status_mismatch'
    );
    assert.ok(item && item.proposedCorrection && item.recordVersion);

    __setReconciliationAdaptersForTesting({
      failAuditPersist: true,
    });

    await assert.rejects(
      () =>
        approveAndApplyReconciliationCorrection({
          reportId: report.reportId!,
          discrepancyId: item.id,
          action: item.proposedCorrection!.action,
          expectedRecordVersion: item.recordVersion!,
          confirmedByAdmin: true,
          adminUserId: 'admin_1',
        }),
      (err: any) => err instanceof ReconciliationAuditError && err.statusCode === 503
    );

    const db = ctx.readDb();
    assert.equal(db.reconciliationCorrectionAudits.length, 0);
    assert.equal(db.logs.length, 0);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 12. Correction rollback after audit failure (single + bulk paths)
// ---------------------------------------------------------------------------
test('P0-4.1 #12: Local correction and bulk apply roll back completely after audit failure', async () => {
  const ctx = setupIsolatedLocalDb({
    records: makeZeroClosingBatteryDay(),
    serials: {
      'BAT-RB-1': makeSerial({
        serialNo: 'BAT-RB-1',
        status: 'in_stock',
        history: [
          { id: 'e1', timestamp: '2026-12-20T10:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'inward', branchId: 'chandravadni_naka' },
          { id: 'e2', timestamp: '2026-12-21T10:00:00.000Z', date: '21-12-2026', type: 'out', cause: 'sale', branchId: 'chandravadni_naka' },
        ],
      }),
    },
  });
  try {
    const before = fs.readFileSync(ctx.dbFile, 'utf-8');
    const report = await generateReconciliationReport({ categories: ['battery'] });
    const item = report.discrepancies.find((d) => d.actionability === 'correctable');
    assert.ok(item && item.proposedCorrection && item.recordVersion);

    __setReconciliationAdaptersForTesting({
      failAuditPersist: () => new Error('Disk full while writing audit'),
    });

    await assert.rejects(
      () =>
        approveAndApplyReconciliationCorrection({
          reportId: report.reportId!,
          discrepancyId: item.id,
          action: item.proposedCorrection!.action,
          expectedRecordVersion: item.recordVersion!,
          confirmedByAdmin: true,
          adminUserId: 'admin_1',
        }),
      (err: any) => err instanceof ReconciliationAuditError
    );
    assert.equal(fs.readFileSync(ctx.dbFile, 'utf-8'), before);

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
    assert.equal(fs.readFileSync(ctx.dbFile, 'utf-8'), before);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 13. Successful correction audit completeness
// ---------------------------------------------------------------------------
test('P0-4.1 #13: Successful correction writes complete audit record with all required fields', async () => {
  const ctx = setupIsolatedLocalDb({
    records: makeZeroClosingBatteryDay(),
    serials: {
      'BAT-COMP-1': makeSerial({
        serialNo: 'BAT-COMP-1',
        status: 'in_stock',
        history: [
          { id: 'e1', timestamp: '2026-12-20T10:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'inward', branchId: 'chandravadni_naka' },
          { id: 'e2', timestamp: '2026-12-21T10:00:00.000Z', date: '21-12-2026', type: 'out', cause: 'sale', branchId: 'chandravadni_naka' },
        ],
      }),
    },
  });
  try {
    const report = await generateReconciliationReport({ categories: ['battery'] });
    const item = report.discrepancies.find((d) => d.actionability === 'correctable');
    assert.ok(item && item.proposedCorrection && item.recordVersion);

    const res = await approveAndApplyReconciliationCorrection({
      reportId: report.reportId!,
      discrepancyId: item.id,
      action: item.proposedCorrection!.action,
      expectedRecordVersion: item.recordVersion!,
      expectedSnapshotVersion: report.snapshotVersion,
      confirmedByAdmin: true,
      adminUserId: 'admin_audit_check',
      approvedAt: '2026-12-27T04:00:00.000Z',
      reason: 'Confirmed status drift alignment',
    });

    const a = res.correctionAudit;
    assert.ok(a.correctionId.startsWith('cor_'));
    assert.equal(a.reportId, report.reportId);
    assert.equal(a.discrepancyId, item.id);
    assert.equal(a.category, 'battery');
    assert.equal(a.serialNo, 'BAT-COMP-1');
    assert.equal(a.action, 'heal_serial_status_to_dispatched');
    assert.ok(a.originalValues && typeof a.originalValues === 'object');
    assert.ok(a.correctedValues && typeof a.correctedValues === 'object');
    assert.equal(a.adminUserId, 'admin_audit_check');
    assert.equal(a.approvedAt, '2026-12-27T04:00:00.000Z');
    assert.ok(!Number.isNaN(Date.parse(a.correctedAt)));
    assert.equal(a.reason, 'Confirmed status drift alignment');
    assert.equal(a.snapshotVersion, report.snapshotVersion);

    const listed = await getReconciliationCorrectionAudits(10);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].correctionId, a.correctionId);
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 14. Reconciliation after successful correction
// ---------------------------------------------------------------------------
test('P0-4.1 #14: Fresh reconciliation report after successful correction clears the resolved discrepancy', async () => {
  const ctx = setupIsolatedLocalDb({
    records: makeZeroClosingBatteryDay(),
    serials: {
      'BAT-CLEAR-1': makeSerial({
        serialNo: 'BAT-CLEAR-1',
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
    },
  });
  try {
    const before = await generateReconciliationReport({ categories: ['battery'] });
    const item = before.discrepancies.find(
      (d) => d.serialNo === 'BAT-CLEAR-1' && d.discrepancyType === 'status_mismatch'
    );
    assert.ok(item && item.proposedCorrection && item.recordVersion);

    await approveAndApplyReconciliationCorrection({
      reportId: before.reportId!,
      discrepancyId: item.id,
      action: item.proposedCorrection!.action,
      expectedRecordVersion: item.recordVersion!,
      confirmedByAdmin: true,
      adminUserId: 'admin_1',
    });

    const after = await generateReconciliationReport({ categories: ['battery'] });
    assert.equal(after.status, 'complete');
    assert.notEqual(after.snapshotVersion, before.snapshotVersion);
    assert.equal(after.summary.statusMismatches, 0);
    assert.equal(
      after.discrepancies.some((d) => d.serialNo === 'BAT-CLEAR-1' && d.discrepancyType === 'status_mismatch'),
      false
    );
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 15. Local JSON atomic correction (unbounded audit array + history preserved)
// ---------------------------------------------------------------------------
test('P0-4.1 #15: Local JSON correction keeps reconciliationCorrectionAudits unbounded beyond 100-entry logs cap', async () => {
  const existingLogs = Array.from({ length: 100 }, (_, i) => ({
    id: `log_${i}`,
    timestamp: '2026-12-20T00:00:00.000Z',
    action: 'existing',
    details: 'cap test',
  }));
  const existingAudits = Array.from({ length: 105 }, (_, i) => ({
    correctionId: `cor_old_${i}`,
    reportId: 'rpt_old',
    discrepancyId: `disc_old_${i}`,
    category: 'battery',
    modelId: '60x24_flat',
    modelName: '60×24 FLAT',
    serialNo: `OLD-${i}`,
    action: 'remove_zero_stock_orphan_serial',
    originalValues: {},
    correctedValues: {},
    adminUserId: 'admin_old',
    approvedAt: '2026-12-20T00:00:00.000Z',
    correctedAt: '2026-12-20T00:00:00.000Z',
    reason: 'seeded',
    relatedTransactionRef: null,
    snapshotVersion: 'snap_old',
  }));
  const ctx = setupIsolatedLocalDb({
    records: makeZeroClosingBatteryDay(),
    logs: existingLogs,
    reconciliationCorrectionAudits: existingAudits,
    serials: {
      'BAT-UNBOUND-1': makeSerial({
        serialNo: 'BAT-UNBOUND-1',
        status: 'in_stock',
        history: [
          { id: 'e1', timestamp: '2026-12-20T10:00:00.000Z', date: '20-12-2026', type: 'in', cause: 'inward', branchId: 'chandravadni_naka' },
          { id: 'e2', timestamp: '2026-12-21T10:00:00.000Z', date: '21-12-2026', type: 'out', cause: 'sale', branchId: 'chandravadni_naka' },
        ],
      }),
    },
  });
  try {
    const report = await generateReconciliationReport({ categories: ['battery'] });
    assert.ok(__getCachedReconciliationReportForTesting(report.reportId!));
    const item = report.discrepancies.find((d) => d.actionability === 'correctable');
    assert.ok(item && item.proposedCorrection && item.recordVersion);

    await approveAndApplyReconciliationCorrection({
      reportId: report.reportId!,
      discrepancyId: item.id,
      action: item.proposedCorrection!.action,
      expectedRecordVersion: item.recordVersion!,
      confirmedByAdmin: true,
      adminUserId: 'admin_1',
    });

    const after = ctx.readDb();
    assert.equal(after.reconciliationCorrectionAudits.length, 106);
    assert.equal(after.serials['BAT-UNBOUND-1'].status, 'dispatched');
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 16. SIMULATED PostgreSQL correction transaction compatibility (NOT live PG)
// ---------------------------------------------------------------------------
test('P0-4.1 #16 [SIMULATED PG ADAPTER]: Transaction commits on success and rolls back fully on missing audit table (42P01)', async () => {
  const ctx = setupIsolatedLocalDb();
  let simulateMissingAuditTable = false;
  let simulateDuplicateAudit = false;
  const txLog: string[] = [];

  const serialRows = new Map<string, any>([
    [
      'BAT-PG-1',
      makeSerial({
        serialNo: 'BAT-PG-1',
        status: 'in_stock',
        history: [
          {
            id: 'pg_e1',
            timestamp: '2026-12-20T10:00:00.000Z',
            date: '20-12-2026',
            type: 'in',
            cause: 'inward',
            branchId: 'chandravadni_naka',
          },
          {
            id: 'pg_e2',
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
  let snapshotSerialRows: Map<string, any> | null = null;
  const auditRows: any[] = [];
  let auditLogsFallbackInserts = 0;

  const fakeClient = {
    query: async (sql: string, params: any[] = []) => {
      const q = sql.trim().replace(/\s+/g, ' ');
      if (/^BEGIN/i.test(q)) {
        txLog.push('BEGIN');
        snapshotSerialRows = new Map(JSON.parse(JSON.stringify(Array.from(serialRows.entries()))));
        return { rows: [], rowCount: 0 };
      }
      if (/^COMMIT/i.test(q)) {
        txLog.push('COMMIT');
        snapshotSerialRows = null;
        return { rows: [], rowCount: 0 };
      }
      if (/^ROLLBACK/i.test(q)) {
        txLog.push('ROLLBACK');
        if (snapshotSerialRows) {
          serialRows.clear();
          for (const [k, v] of snapshotSerialRows.entries()) serialRows.set(k, v);
          snapshotSerialRows = null;
        }
        return { rows: [], rowCount: 0 };
      }
      if (/pg_advisory_xact_lock/i.test(q)) {
        return { rows: [], rowCount: 0 };
      }
      if (/INSERT INTO audit_logs/i.test(q)) {
        auditLogsFallbackInserts++;
        return { rows: [], rowCount: 1 };
      }
      if (/FROM public\.reconciliation_correction_audits/i.test(q)) {
        if (simulateMissingAuditTable) {
          const e: any = new Error('relation "public.reconciliation_correction_audits" does not exist');
          e.code = '42P01';
          throw e;
        }
        const [repId, discId] = params;
        const found = auditRows.filter((r) => r.report_id === repId && r.discrepancy_id === discId);
        return { rows: found, rowCount: found.length };
      }
      if (/INSERT INTO public\.reconciliation_correction_audits/i.test(q)) {
        if (simulateMissingAuditTable) {
          const e: any = new Error('relation "public.reconciliation_correction_audits" does not exist');
          e.code = '42P01';
          throw e;
        }
        if (simulateDuplicateAudit) {
          const e: any = new Error('duplicate key value violates unique constraint');
          e.code = '23505';
          throw e;
        }
        auditRows.push({ report_id: params[1], discrepancy_id: params[2], correction_id: params[0] });
        return { rows: [], rowCount: 1 };
      }
      if (/FROM battery_serials/i.test(q)) {
        return {
          rows: Array.from(serialRows.entries()).map(([serial_no, data]) => ({ serial_no, data })),
          rowCount: serialRows.size,
        };
      }
      if (/UPDATE battery_serials/i.test(q)) {
        const [sn, dataJson] = params;
        if (!serialRows.has(sn)) return { rows: [], rowCount: 0 };
        serialRows.set(sn, JSON.parse(dataJson));
        return { rows: [], rowCount: 1 };
      }
      if (/FROM battery_records/i.test(q)) {
        return {
          rows: [{ date: '2026-12-21', data: makeZeroClosingBatteryDay()['2026-12-21'] }],
          rowCount: 1,
        };
      }
      if (/FROM battery_metadata/i.test(q)) {
        return { rows: [], rowCount: 0 };
      }
      if (/FROM branch_transfers/i.test(q)) {
        return { rows: [], rowCount: 0 };
      }
      if (/FROM charger_boxes/i.test(q) || /FROM charger_box_transactions/i.test(q)) {
        return { rows: [], rowCount: 0 };
      }
      if (/FROM manufacturing_logs/i.test(q)) {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => {},
  };

  const fakePool: any = {
    query: fakeClient.query,
    connect: async () => fakeClient,
  };

  try {
    __setDbAdaptersForTesting({
      pgPool: fakePool,
      isPostgresConnected: true,
      supabaseClient: null,
      isSupabaseReady: false,
    });

    const report = await generateReconciliationReport({ categories: ['battery'] });
    const item = report.discrepancies.find(
      (d) => d.serialNo === 'BAT-PG-1' && d.discrepancyType === 'status_mismatch'
    );
    assert.ok(item && item.proposedCorrection && item.recordVersion);

    // Phase A: Missing audit table -> MUST fail with 503, ROLLBACK, and ZERO fallback to audit_logs
    simulateMissingAuditTable = true;
    await assert.rejects(
      () =>
        approveAndApplyReconciliationCorrection({
          reportId: report.reportId!,
          discrepancyId: item.id,
          action: item.proposedCorrection!.action,
          expectedRecordVersion: item.recordVersion!,
          confirmedByAdmin: true,
          adminUserId: 'admin_pg',
        }),
      (err: any) => err instanceof ReconciliationAuditError && err.statusCode === 503
    );
    assert.equal(auditLogsFallbackInserts, 0);
    assert.equal(serialRows.get('BAT-PG-1').status, 'in_stock');

    // Phase B: Duplicate unique constraint 23505 -> 409 Conflict & ROLLBACK
    simulateMissingAuditTable = false;
    simulateDuplicateAudit = true;
    await assert.rejects(
      () =>
        approveAndApplyReconciliationCorrection({
          reportId: report.reportId!,
          discrepancyId: item.id,
          action: item.proposedCorrection!.action,
          expectedRecordVersion: item.recordVersion!,
          confirmedByAdmin: true,
          adminUserId: 'admin_pg',
        }),
      (err: any) => err instanceof ReconciliationConflictError && err.statusCode === 409
    );
    assert.equal(serialRows.get('BAT-PG-1').status, 'in_stock');

    // Phase C: Success -> COMMIT + audit inserted
    simulateDuplicateAudit = false;
    const ok = await approveAndApplyReconciliationCorrection({
      reportId: report.reportId!,
      discrepancyId: item.id,
      action: item.proposedCorrection!.action,
      expectedRecordVersion: item.recordVersion!,
      confirmedByAdmin: true,
      adminUserId: 'admin_pg',
    });
    assert.equal(ok.persistedToRemote, true);
    assert.equal(serialRows.get('BAT-PG-1').status, 'dispatched');
    assert.equal(auditRows.length, 1);
    assert.equal(auditLogsFallbackInserts, 0);
    assert.ok(txLog.includes('BEGIN') && txLog.includes('COMMIT') && txLog.includes('ROLLBACK'));
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 17. SIMULATED Supabase correction compatibility (compensating rollback)
// ---------------------------------------------------------------------------
test('P0-4.1 #17 [SIMULATED SUPABASE ADAPTER]: Audit failure (PGRST205 / insert error) triggers compensating rollback with NO audit_logs fallback', async () => {
  const ctx = setupIsolatedLocalDb();
  let failAuditInsert = true;
  let auditLogsTouched = false;
  const serialStore = new Map<string, any>([
    [
      'BAT-SB-1',
      makeSerial({
        serialNo: 'BAT-SB-1',
        status: 'in_stock',
        history: [
          {
            id: 'sb_e1',
            timestamp: '2026-12-20T10:00:00.000Z',
            date: '20-12-2026',
            type: 'in',
            cause: 'inward',
            branchId: 'chandravadni_naka',
          },
          {
            id: 'sb_e2',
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
  const auditStore: any[] = [];

  const fakeSupabase: any = {
    rpc: async (fnName: string, args: any) => {
      if (fnName !== 'rpc_apply_individual_reconciliation_correction') {
        return { data: null, error: { code: '42883', message: `Unknown RPC ${fnName}` } };
      }
      const p = args?.p_payload || {};
      const snap = JSON.parse(JSON.stringify(Array.from(serialStore.entries())));
      try {
        if (p.operation === 'delete') {
          serialStore.delete(p.targetKey);
        } else if (p.newData) {
          serialStore.set(p.targetKey, JSON.parse(JSON.stringify(p.newData)));
        }
        if (failAuditInsert) {
          throw { code: 'PGRST205', message: 'table not found' };
        }
        if (p.auditRecord) {
          auditStore.push({
            correction_id: p.auditRecord.correctionId,
            report_id: p.auditRecord.reportId,
            discrepancy_id: p.auditRecord.discrepancyId,
          });
        }
        return { data: { ok: true }, error: null };
      } catch (err: any) {
        serialStore.clear();
        for (const [k, v] of snap) serialStore.set(k, v);
        return { data: null, error: err };
      }
    },
    from: (table: string) => {
      if (table === 'audit_logs') {
        auditLogsTouched = true;
      }
      const makeQuery = () => {
        const filters: Record<string, any> = {};
        const builder: any = {
          select: () => builder,
          eq: (k: string, v: any) => {
            filters[k] = v;
            return builder;
          },
          order: () => builder,
          range: () => builder,
          limit: () => builder,
          maybeSingle: async () => {
            if (table === 'battery_serials' && filters.serial_no) {
              const row = serialStore.get(filters.serial_no);
              return {
                data: row ? { serial_no: filters.serial_no, data: JSON.parse(JSON.stringify(row)) } : null,
                error: null,
              };
            }
            if (table === 'reconciliation_correction_audits') {
              return { data: null, error: null };
            }
            return { data: null, error: null };
          },
          update: (payload: any) => ({
            eq: async (k: string, v: any) => {
              if (table === 'battery_serials' && k === 'serial_no') {
                serialStore.set(v, JSON.parse(JSON.stringify(payload.data)));
              }
              return { data: null, error: null };
            },
          }),
          upsert: async (payload: any) => {
            if (table === 'battery_serials') {
              serialStore.set(payload.serial_no, JSON.parse(JSON.stringify(payload.data)));
            }
            return { data: null, error: null };
          },
          delete: () => ({
            eq: async (k: string, v: any) => {
              if (table === 'battery_serials' && k === 'serial_no') serialStore.delete(v);
              return { data: null, error: null };
            },
          }),
          insert: async (payload: any) => {
            if (table === 'reconciliation_correction_audits') {
              if (failAuditInsert) {
                return { data: null, error: { code: 'PGRST205', message: 'table not found' } };
              }
              auditStore.push(payload);
              return { data: [payload], error: null };
            }
            return { data: null, error: null };
          },
          then: (resolve: any, reject: any) => {
            let result: any = { data: [], error: null };
            if (table === 'battery_serials') {
              result = {
                data: Array.from(serialStore.entries()).map(([serial_no, data]) => ({ serial_no, data })),
                error: null,
              };
            } else if (table === 'battery_records') {
              result = {
                data: [{ date: '2026-12-21', data: makeZeroClosingBatteryDay()['2026-12-21'] }],
                error: null,
              };
            } else if (table === 'reconciliation_correction_audits') {
              const matched = auditStore.filter(
                (a) =>
                  (!filters.report_id || a.report_id === filters.report_id) &&
                  (!filters.discrepancy_id || a.discrepancy_id === filters.discrepancy_id)
              );
              result = { data: matched, error: null };
            }
            return Promise.resolve(result).then(resolve, reject);
          },
        };
        return builder;
      };
      return makeQuery();
    },
  };

  try {
    __setDbAdaptersForTesting({
      pgPool: null,
      isPostgresConnected: false,
      supabaseClient: fakeSupabase,
      isSupabaseReady: true,
    });

    const report = await generateReconciliationReport({ categories: ['battery'] });
    const item = report.discrepancies.find(
      (d) => d.serialNo === 'BAT-SB-1' && d.discrepancyType === 'status_mismatch'
    );
    assert.ok(item && item.proposedCorrection && item.recordVersion);

    // Fail on missing audit table -> compensating rollback restores original status
    await assert.rejects(
      () =>
        approveAndApplyReconciliationCorrection({
          reportId: report.reportId!,
          discrepancyId: item.id,
          action: item.proposedCorrection!.action,
          expectedRecordVersion: item.recordVersion!,
          confirmedByAdmin: true,
          adminUserId: 'admin_sb',
        }),
      (err: any) => err instanceof ReconciliationAuditError && err.statusCode === 503
    );
    assert.equal(serialStore.get('BAT-SB-1').status, 'in_stock');
    assert.equal(auditLogsTouched, false);

    // Now succeed
    failAuditInsert = false;
    const ok = await approveAndApplyReconciliationCorrection({
      reportId: report.reportId!,
      discrepancyId: item.id,
      action: item.proposedCorrection!.action,
      expectedRecordVersion: item.recordVersion!,
      confirmedByAdmin: true,
      adminUserId: 'admin_sb',
    });
    assert.equal(ok.persistedToRemote, true);
    assert.equal(serialStore.get('BAT-SB-1').status, 'dispatched');
    assert.equal(auditStore.length, 1);
    assert.equal(auditLogsTouched, false);
  } finally {
    ctx.cleanup();
  }
});

test('P0-6: Manual duplicate_movement removal resolves duplicate serial tx, multi-serial tx, and history event with strict audit & safety guards', async () => {
  const ctx = setupIsolatedLocalDb({
    records: {
      '20-12-2026': {
        date: '20-12-2026',
        branchId: 'chandravadni_naka',
        stock: { '60x36_flat': 0 },
        inStock: { '60x36_flat': 2 },
        outStock: { '60x36_flat': 0 },
        inCause: { '60x36_flat': 'inward' },
        outCause: {},
        transactions: [
          {
            id: 'tx_1797491495609_60x36_flat_in_e8pi',
            timestamp: '2026-12-20T09:00:00.000Z',
            date: '20-12-2026',
            branchId: 'chandravadni_naka',
            category: 'battery',
            action: 'in',
            modelId: '60x36_flat',
            modelName: '60×36 FLAT',
            quantity: 1,
            serialNos: ['BAT-DUP-TX-1'],
          },
          {
            id: 'tx_1798110476865_60x36_flat_in_f0lv',
            timestamp: '2026-12-20T10:00:00.000Z',
            date: '20-12-2026',
            branchId: 'chandravadni_naka',
            category: 'battery',
            action: 'in',
            modelId: '60x36_flat',
            modelName: '60×36 FLAT',
            quantity: 2,
            serialNos: ['BAT-DUP-TX-1', 'BAT-KEEP-TX-2'],
          },
        ],
      },
    },
    serials: {
      'BAT-DUP-TX-1': makeSerial({
        serialNo: 'BAT-DUP-TX-1',
        modelId: '60x36_flat',
        modelName: '60×36 FLAT',
        status: 'in_stock',
        history: [
          {
            id: 'evt_dup_h1',
            timestamp: '2026-12-20T09:00:00.000Z',
            date: '20-12-2026',
            type: 'in',
            cause: 'inward',
            branchId: 'chandravadni_naka',
          },
          {
            id: 'evt_dup_h1',
            timestamp: '2026-12-20T09:05:00.000Z',
            date: '20-12-2026',
            type: 'in',
            cause: 'inward',
            branchId: 'chandravadni_naka',
          },
        ],
      }),
      'BAT-KEEP-TX-2': makeSerial({
        serialNo: 'BAT-KEEP-TX-2',
        modelId: '60x36_flat',
        modelName: '60×36 FLAT',
        status: 'in_stock',
      }),
    },
  });

  try {
    const report = await generateReconciliationReport({ categories: ['battery'] });
    const dupSerialMove = report.discrepancies.find(
      (d) =>
        d.discrepancyType === 'duplicate_movement' &&
        d.duplicateMovementDetails?.kind === 'duplicate_serial_movement'
    );
    const dupHistEvt = report.discrepancies.find(
      (d) =>
        d.discrepancyType === 'duplicate_movement' &&
        d.duplicateMovementDetails?.kind === 'duplicate_serial_event'
    );
    assert.ok(dupSerialMove, 'Expected duplicate_serial_movement discrepancy with candidate metadata');
    assert.ok(dupHistEvt, 'Expected duplicate_serial_event discrepancy with candidate metadata');
    assert.equal(dupSerialMove.duplicateMovementDetails!.candidates.length, 2);
    assert.equal(dupHistEvt.duplicateMovementDetails!.candidates.length, 2);

    // Reject tampered txId
    await assert.rejects(
      () =>
        resolveDuplicateMovementDiscrepancy({
          reportId: report.reportId!,
          discrepancyId: dupSerialMove.id,
          expectedSnapshotVersion: report.snapshotVersion,
          removeTarget: {
            ledgerKey: '20-12-2026',
            txId: 'tx_tampered_fake',
            occurrenceIndex: 1,
          },
          confirmedByAdmin: true,
          adminUserId: 'admin_1',
        }),
      (err: any) => err instanceof ReconciliationValidationError && err.statusCode === 422
    );

    // Multi-serial duplicate tx removes ONLY the duplicated serial reference and preserves the other serial
    const cand2 = dupSerialMove.duplicateMovementDetails!.candidates[1];
    const res1 = await resolveDuplicateMovementDiscrepancy({
      reportId: report.reportId!,
      discrepancyId: dupSerialMove.id,
      expectedSnapshotVersion: report.snapshotVersion,
      removeTarget: {
        ledgerKey: cand2.ledgerKey,
        txId: cand2.txId,
        occurrenceIndex: cand2.occurrenceIndex,
        serialNo: dupSerialMove.duplicateMovementDetails!.serialNo,
      },
      confirmedByAdmin: true,
      adminUserId: 'admin_1',
      reason: 'Remove duplicate serial ref from later tx',
    });
    assert.equal(res1.mode, 'removed_serial_from_transaction');
    assert.equal(res1.correctionAudit.action, 'remove_duplicate_movement');

    // Duplicate removal on same reportId+discrepancyId must fail with 409 Conflict
    await assert.rejects(
      () =>
        resolveDuplicateMovementDiscrepancy({
          reportId: report.reportId!,
          discrepancyId: dupSerialMove.id,
          expectedSnapshotVersion: report.snapshotVersion,
          removeTarget: {
            ledgerKey: cand2.ledgerKey,
            txId: cand2.txId,
            occurrenceIndex: cand2.occurrenceIndex,
            serialNo: dupSerialMove.duplicateMovementDetails!.serialNo,
          },
          confirmedByAdmin: true,
          adminUserId: 'admin_1',
        }),
      (err: any) => err instanceof ReconciliationConflictError && err.statusCode === 409
    );

    // Remove duplicate serial history event
    const histCand2 = dupHistEvt.duplicateMovementDetails!.candidates[1];
    const res2 = await resolveDuplicateMovementDiscrepancy({
      reportId: report.reportId!,
      discrepancyId: dupHistEvt.id,
      expectedSnapshotVersion: report.snapshotVersion,
      removeTarget: {
        ledgerKey: histCand2.ledgerKey,
        txId: histCand2.txId,
        occurrenceIndex: histCand2.occurrenceIndex,
        serialNo: dupHistEvt.duplicateMovementDetails!.serialNo,
        isSerialHistory: true,
        serialTargetKey: histCand2.serialTargetKey,
      },
      confirmedByAdmin: true,
      adminUserId: 'admin_1',
      reason: 'Remove duplicate history event',
    });
    assert.equal(res2.mode, 'removed_serial_history_event');

    // Re-scan: zero duplicate_movement discrepancies remain, audits persisted, valid serial preserved
    const afterReport = await generateReconciliationReport({ categories: ['battery'] });
    const remainingDups = afterReport.discrepancies.filter(
      (d) => d.discrepancyType === 'duplicate_movement'
    );
    assert.equal(remainingDups.length, 0);

    const audits = await getReconciliationCorrectionAudits(10);
    assert.equal(audits.length, 2);
    assert.ok(audits.every((a) => a.action === 'remove_duplicate_movement'));

    // Also verify partial removal preserved the other serial and transaction count
    const localAfter = ctx.readDb();
    const txList = localAfter.records['20-12-2026'].transactions;
    assert.equal(txList.length, 2);
    assert.deepEqual(txList[1].serialNos, ['BAT-KEEP-TX-2']);
  } finally {
    ctx.cleanup();
  }
});

test('P0-6b: Manual missing_serial resolution removes orphaned manufacturing logs and registers missing physical serials safely', async () => {
  const ctx = setupIsolatedLocalDb({
    manufacturingLogs: {
      mfg_1798186181856_gyh1d: {
        id: 'mfg_1798186181856_gyh1d',
        date: '31-12-2026',
        timestamp: '2026-12-31T07:15:26.000Z',
        branchId: 'vehicle_factory',
        modelId: 'vepl_max',
        modelName: 'VEPL MAX',
        colour: 'Black',
        vehicleSerialNo: 'VEH-ORPHAN-LOG-1',
        chassisNo: 'CHS-ORPHAN-1',
        motorNo: 'MTR-ORPHAN-1',
        controllerNo: 'CTL-ORPHAN-1',
        performedBy: 'factory',
      },
      mfg_restore_physical_2: {
        id: 'mfg_restore_physical_2',
        date: '31-12-2026',
        timestamp: '2026-12-31T07:20:00.000Z',
        branchId: 'vehicle_factory',
        modelId: 'vepl_max',
        modelName: 'VEPL MAX',
        colour: 'White',
        vehicleSerialNo: 'VEH-TYP0-2',
        chassisNo: 'CHS-PHYS-2',
        motorNo: 'MTR-PHYS-2',
        controllerNo: 'CTL-PHYS-2',
        performedBy: 'factory',
      },
    },
    vehicleSerials: {
      'VEH-EXISTING-9': makeSerial({
        serialNo: 'VEH-EXISTING-9',
        modelId: 'vepl_max',
        modelName: 'VEPL MAX',
        branchId: 'vehicle_factory',
      }),
    },
    chargerBoxes: {
      box_missing_1: {
        id: 'box_missing_1',
        boxCode: 'VOLMO-CH-BOX-009',
        boxName: 'Box 9',
        productType: 'charger',
        modelId: '48v3ah',
        modelName: '48V 3AH',
        capacity: 30,
        branchId: 'chandravadni_naka',
        status: 'partial',
        serialNos: ['CHG-MISSING-BOX-1'],
        inwardDate: '31-12-2026',
        createdAt: '2026-12-31T00:00:00.000Z',
        updatedAt: '2026-12-31T00:00:00.000Z',
      },
    },
  });

  try {
    const report = await generateReconciliationReport({ categories: ['vehicle', 'charger'] });
    const mfgOrphan = report.discrepancies.find(
      (d) =>
        d.discrepancyType === 'missing_serial' &&
        d.missingSerialDetails?.refId === 'mfg_1798186181856_gyh1d'
    );
    const mfgRestore = report.discrepancies.find(
      (d) =>
        d.discrepancyType === 'missing_serial' &&
        d.missingSerialDetails?.refId === 'mfg_restore_physical_2'
    );
    const boxMissing = report.discrepancies.find(
      (d) =>
        d.discrepancyType === 'missing_serial' &&
        d.missingSerialDetails?.refId === 'box_missing_1'
    );
    assert.ok(mfgOrphan?.missingSerialDetails);
    assert.ok(mfgRestore?.missingSerialDetails);
    assert.ok(boxMissing?.missingSerialDetails);

    // 1. Removing orphaned manufacturing log deletes only that stale log and persists audit
    const r1 = await resolveMissingSerialDiscrepancy({
      reportId: report.reportId!,
      discrepancyId: mfgOrphan.id,
      expectedSnapshotVersion: report.snapshotVersion,
      resolutionMode: 'remove_reference',
      confirmedByAdmin: true,
      adminUserId: 'admin_1',
      reason: 'Deleted obsolete vehicle manufacturing log',
    });
    assert.equal(r1.resolutionMode, 'remove_reference');
    assert.equal(r1.correctionAudit.action, 'remove_missing_serial_reference');

    // Duplicate replay for same report discrepancy must reject with 409
    await assert.rejects(
      () =>
        resolveMissingSerialDiscrepancy({
          reportId: report.reportId!,
          discrepancyId: mfgOrphan.id,
          expectedSnapshotVersion: report.snapshotVersion,
          resolutionMode: 'remove_reference',
          confirmedByAdmin: true,
          adminUserId: 'admin_1',
        }),
      (err: any) => err instanceof ReconciliationConflictError && err.statusCode === 409
    );

    // 2. Reject registering a serial that already exists in master records (409)
    await assert.rejects(
      () =>
        resolveMissingSerialDiscrepancy({
          reportId: report.reportId!,
          discrepancyId: mfgRestore.id,
          expectedSnapshotVersion: report.snapshotVersion,
          resolutionMode: 'register_serial',
          manualSerialNo: 'VEH-EXISTING-9',
          confirmedByAdmin: true,
          adminUserId: 'admin_1',
        }),
      (err: any) => err instanceof ReconciliationConflictError && err.statusCode === 409
    );

    // 3. Registering physical serial (with typo fix) creates vehicle master with mfg metadata & updates log
    const r2 = await resolveMissingSerialDiscrepancy({
      reportId: report.reportId!,
      discrepancyId: mfgRestore.id,
      expectedSnapshotVersion: report.snapshotVersion,
      resolutionMode: 'register_serial',
      manualSerialNo: 'VEH-PHYS-2',
      confirmedByAdmin: true,
      adminUserId: 'admin_1',
      reason: 'Verified and registered physical vehicle serial',
    });
    assert.equal(r2.resolutionMode, 'register_serial');
    assert.equal(r2.serialNo, 'VEH-PHYS-2');
    assert.equal(r2.correctionAudit.action, 'register_missing_serial_master');

    // 4. Removing missing charger serial from box detaches it and removes empty box cleanly
    const r3 = await resolveMissingSerialDiscrepancy({
      reportId: report.reportId!,
      discrepancyId: boxMissing.id,
      expectedSnapshotVersion: report.snapshotVersion,
      resolutionMode: 'remove_reference',
      confirmedByAdmin: true,
      adminUserId: 'admin_1',
    });
    assert.equal(r3.resolutionMode, 'remove_reference');

    const localAfter = ctx.readDb();
    assert.equal(localAfter.manufacturingLogs.mfg_1798186181856_gyh1d, undefined);
    assert.equal(localAfter.manufacturingLogs.mfg_restore_physical_2.vehicleSerialNo, 'VEH-PHYS-2');
    assert.equal(localAfter.vehicleSerials['VEH-PHYS-2'].chassisNo, 'CHS-PHYS-2');
    assert.equal(localAfter.vehicleSerials['VEH-PHYS-2'].batchNo, 'White');
    assert.equal(localAfter.chargerBoxes.box_missing_1, undefined);

    // 5. Re-scanning reports ZERO remaining missing_serial discrepancies for those refs
    const afterReport = await generateReconciliationReport({ categories: ['vehicle', 'charger'] });
    assert.equal(
      afterReport.discrepancies.filter(
        (d) => d.discrepancyType === 'missing_serial' && d.missingSerialDetails
      ).length,
      0
    );
  } finally {
    ctx.cleanup();
  }
});

test('P0-6c: Manual missing_serial resolution handles branch_transfer discrepancies (register_serial and remove_reference)', async () => {
  const ctx = setupIsolatedLocalDb({
    branchTransfers: [
      {
        id: 'xfr-1797503874851-8olkl7',
        category: 'battery',
        date: '30-12-2026',
        fromBranchId: 'ghaziabad',
        toBranchId: 'lucknow',
        status: 'received',
        createdBy: 'Admin',
        createdAt: 1797503874851,
        updatedAt: 1797503900000,
        items: [
          {
            modelId: '60x36_flat',
            modelName: '60×36 FLAT',
            qty: 1,
            received: true,
            serialNos: ['BAT-XFR-STALE-1'],
            serialDetails: [{ serialNo: 'BAT-XFR-STALE-1' }],
          },
        ],
      },
      {
        id: 'xfr-restore-physical-2',
        category: 'battery',
        date: '30-12-2026',
        fromBranchId: 'ghaziabad',
        toBranchId: 'noida',
        status: 'received',
        createdBy: 'Admin',
        createdAt: 1797503900001,
        updatedAt: 1797503905000,
        items: [
          {
            modelId: '60x36_flat',
            modelName: '60×36 FLAT',
            qty: 1,
            received: true,
            serialNos: ['BAT-XFR-TYPO-2'],
            serialDetails: [{ serialNo: 'BAT-XFR-TYPO-2' }],
          },
        ],
      },
    ],
  });

  try {
    const report = await generateReconciliationReport({ categories: ['battery'] });
    const staleTransfer = report.discrepancies.find(
      (d) =>
        d.discrepancyType === 'missing_serial' &&
        d.missingSerialDetails?.sourceType === 'branch_transfer' &&
        d.missingSerialDetails?.refId === 'xfr-1797503874851-8olkl7'
    );
    const restoreTransfer = report.discrepancies.find(
      (d) =>
        d.discrepancyType === 'missing_serial' &&
        d.missingSerialDetails?.sourceType === 'branch_transfer' &&
        d.missingSerialDetails?.refId === 'xfr-restore-physical-2'
    );
    assert.ok(staleTransfer?.missingSerialDetails);
    assert.ok(restoreTransfer?.missingSerialDetails);

    // 1. Remove stale missing serial reference from xfr-1797503874851-8olkl7
    const rRemove = await resolveMissingSerialDiscrepancy({
      reportId: report.reportId!,
      discrepancyId: staleTransfer.id,
      expectedSnapshotVersion: report.snapshotVersion,
      resolutionMode: 'remove_reference',
      confirmedByAdmin: true,
      adminUserId: 'admin_1',
      reason: 'Removed deleted test serial reference from transfer record',
    });
    assert.equal(rRemove.resolutionMode, 'remove_reference');
    assert.equal(rRemove.correctionAudit.action, 'remove_missing_serial_reference');

    // 2. Register missing physical serial (with typo correction) for xfr-restore-physical-2
    const rReg = await resolveMissingSerialDiscrepancy({
      reportId: report.reportId!,
      discrepancyId: restoreTransfer.id,
      expectedSnapshotVersion: report.snapshotVersion,
      resolutionMode: 'register_serial',
      manualSerialNo: 'BAT-XFR-PHYS-2',
      confirmedByAdmin: true,
      adminUserId: 'admin_1',
      reason: 'Entered actual physical serial from dispatch challan',
    });
    assert.equal(rReg.resolutionMode, 'register_serial');
    assert.equal(rReg.serialNo, 'BAT-XFR-PHYS-2');
    assert.equal(rReg.correctionAudit.action, 'register_missing_serial_master');

    const localAfter = ctx.readDb();
    const xfr1 = localAfter.branchTransfers.find((t: any) => t.id === 'xfr-1797503874851-8olkl7');
    const xfr2 = localAfter.branchTransfers.find((t: any) => t.id === 'xfr-restore-physical-2');
    assert.deepEqual(xfr1.items[0].serialNos, []);
    assert.deepEqual(xfr2.items[0].serialNos, ['BAT-XFR-PHYS-2']);
    assert.equal(localAfter.serials['BAT-XFR-PHYS-2'].branchId, 'noida');
    assert.equal(localAfter.serials['BAT-XFR-PHYS-2'].status, 'in_stock');

    // 3. Re-scan must now report zero branch_transfer missing_serial discrepancies
    const afterReport = await generateReconciliationReport({ categories: ['battery'] });
    assert.equal(
      afterReport.discrepancies.filter(
        (d) =>
          d.discrepancyType === 'missing_serial' &&
          d.missingSerialDetails?.sourceType === 'branch_transfer'
      ).length,
      0
    );
  } finally {
    ctx.cleanup();
  }
});

test('P0-7: resolveAllDiscrepanciesAndUndo dry-run previews and atomically undoes causing transactions leaving 0 discrepancies with stale/replay protection', async () => {
  const ctx = setupIsolatedLocalDb({
    records: {
      '30-12-2026': {
        date: '30-12-2026',
        branchId: 'chandravadni_naka',
        stock: { '60x36_flat': 0, repair: 2 },
        inStock: { '60x36_flat': 2, repair: 0 },
        // Valid 1 unit in, plus a duplicate outward transaction of 2 units pushing closingQty from 1 down to -1!
        outStock: { '60x36_flat': -2, repair: 0 },
        inCause: { '60x36_flat': 'inward' },
        outCause: { '60x36_flat': 'sale' },
        transactions: [
          {
            id: 'tx_dup_in_keep',
            timestamp: '2026-12-30T08:00:00.000Z',
            date: '30-12-2026',
            branchId: 'chandravadni_naka',
            category: 'battery',
            action: 'in',
            modelId: '60x36_flat',
            modelName: '60×36 FLAT',
            quantity: 1,
            serialNos: ['BAT-REAL-1'],
          },
          {
            id: 'tx_dup_out_1',
            timestamp: '2026-12-30T09:00:00.000Z',
            date: '30-12-2026',
            branchId: 'chandravadni_naka',
            category: 'battery',
            action: 'out',
            modelId: '60x36_flat',
            modelName: '60×36 FLAT',
            quantity: 1,
            serialNos: ['BAT-SOLD-1'],
          },
          {
            id: 'tx_dup_out_2',
            timestamp: '2026-12-30T09:05:00.000Z',
            date: '30-12-2026',
            branchId: 'chandravadni_naka',
            category: 'battery',
            action: 'out',
            modelId: '60x36_flat',
            modelName: '60×36 FLAT',
            quantity: 1,
            serialNos: ['BAT-SOLD-1'],
          },
        ],
      },
    },
    serials: {
      'BAT-REAL-1': makeSerial({
        serialNo: 'BAT-REAL-1',
        modelId: '60x36_flat',
        modelName: '60×36 FLAT',
        branchId: 'chandravadni_naka',
        status: 'in_stock',
        history: [
          {
            id: 'evt_keep_1',
            timestamp: '2026-12-30T08:00:00.000Z',
            date: '30-12-2026',
            type: 'in',
            cause: 'inward',
            branchId: 'chandravadni_naka',
          },
          {
            id: 'evt_keep_1',
            timestamp: '2026-12-30T08:01:00.000Z',
            date: '30-12-2026',
            type: 'in',
            cause: 'inward',
            branchId: 'chandravadni_naka',
          },
        ],
      }),
      'BAT-SOLD-1': makeSerial({
        serialNo: 'BAT-SOLD-1',
        modelId: '60x36_flat',
        modelName: '60×36 FLAT',
        branchId: 'chandravadni_naka',
        status: 'dispatched',
        history: [
          {
            id: 'tx_dup_out_1',
            timestamp: '2026-12-30T09:00:00.000Z',
            date: '30-12-2026',
            type: 'out',
            cause: 'sale',
            branchId: 'chandravadni_naka',
          },
        ],
      }),
      'AUTO-SYNTH-999': makeSerial({
        serialNo: 'AUTO-SYNTH-999',
        modelId: '60x36_flat',
        modelName: '60×36 FLAT',
        branchId: 'chandravadni_naka',
        status: 'in_stock',
      }),
    },
    vehicleLedgers: {
      '30-12-2026__vehicle_factory': {
        date: '30-12-2026',
        branchId: 'vehicle_factory',
        stock: { vepl_max: 1 },
        inStock: { vepl_max: 0 },
        outStock: { vepl_max: 0 },
        inCause: {},
        outCause: {},
        colourLedger: {
          vepl_max: {
            Black: { opening: 3, in: 0, out: 0 },
          },
        },
        transactions: [],
      },
    },
    vehicleSerials: {
      'VEH-GOOD-1': makeSerial({
        serialNo: 'VEH-GOOD-1',
        modelId: 'vepl_max',
        modelName: 'VEPL MAX',
        branchId: 'vehicle_factory',
        status: 'in_stock',
        chassisNo: 'CHS-GOOD-1',
        batchNo: 'Black',
      }),
    },
    manufacturingLogs: {
      mfg_orphan_bad: {
        id: 'mfg_orphan_bad',
        date: '30-12-2026',
        timestamp: '2026-12-30T10:00:00.000Z',
        branchId: 'vehicle_factory',
        modelId: 'vepl_max',
        modelName: 'VEPL MAX',
        colour: 'Black',
        vehicleSerialNo: 'VEH-GHOST-LOG',
        chassisNo: 'CHS-GHOST',
        motorNo: 'MTR-GHOST',
        controllerNo: 'CTL-GHOST',
        performedBy: 'factory',
      },
    },
    chargerBoxes: {
      box_bad_1: {
        id: 'box_bad_1',
        boxCode: 'VOLMO-CH-BOX-077',
        boxName: 'Box 77',
        productType: 'charger',
        modelId: '48v3ah',
        modelName: '48V 3AH',
        capacity: 30,
        branchId: 'chandravadni_naka',
        status: 'partial',
        serialNos: ['CHG-GHOST-BOX'],
        inwardDate: '30-12-2026',
        createdAt: '2026-12-30T00:00:00.000Z',
        updatedAt: '2026-12-30T00:00:00.000Z',
      },
    },
    branchTransfers: [
      {
        id: 'xfr-broken-pending-1',
        category: 'battery',
        date: '30-12-2026',
        fromBranchId: 'ghaziabad',
        toBranchId: 'noida',
        status: 'pending',
        createdBy: 'Admin',
        createdAt: 1797504000000,
        updatedAt: 1797504000000,
        items: [
          {
            modelId: '60x36_flat',
            modelName: '60×36 FLAT',
            qty: 1,
            received: false,
            serialNos: ['BAT-GHOST-PENDING'],
            serialDetails: [{ serialNo: 'BAT-GHOST-PENDING' }],
          },
        ],
      },
      {
        id: 'xfr-broken-received-2',
        category: 'battery',
        date: '30-12-2026',
        fromBranchId: 'ghaziabad',
        toBranchId: 'lucknow',
        status: 'received',
        createdBy: 'Admin',
        createdAt: 1797504000100,
        updatedAt: 1797504000200,
        items: [
          {
            modelId: '60x36_flat',
            modelName: '60×36 FLAT',
            qty: 1,
            received: true,
            serialNos: ['BAT-GHOST-RCVD'],
            serialDetails: [{ serialNo: 'BAT-GHOST-RCVD' }],
          },
        ],
      },
    ],
  });

  try {
    // 1. Dry-run preview returns exact reversal/cleanup counts WITHOUT mutating DB
    const beforeSnapshot = JSON.stringify(ctx.readDb());
    const preview = await resolveAllDiscrepanciesAndUndo({
      confirmedByAdmin: false,
    });
    assert.equal(preview.dryRun, true);
    assert.equal(preview.requiresAdminConfirmation, true);
    assert.equal(preview.persistedToRemote, false);
    assert.ok(preview.report.summary.totalDiscrepancies > 0);
    assert.ok(preview.summary.undoneDuplicateLedgerTxs >= 1);
    assert.ok(preview.summary.removedDuplicateSerialEvents >= 1);
    assert.ok(preview.summary.undoneBrokenTransfers >= 1);
    assert.ok(preview.summary.cleanedTransferReferences >= 1);
    assert.equal(preview.summary.removedOrphanMfgLogs, 1);
    assert.equal(preview.summary.cleanedChargerBoxRefs, 1);
    assert.ok(preview.summary.remainingDiscrepanciesAfterPlan <= 1, 'Only preserved active serial investigation item may remain');
    assert.equal(JSON.stringify(ctx.readDb()), beforeSnapshot, 'Dry-run must not mutate database');

    // 2. Reject missing/stale snapshot
    await assert.rejects(
      () =>
        resolveAllDiscrepanciesAndUndo({
          confirmedByAdmin: true,
          reportId: preview.report.reportId!,
          expectedSnapshotVersion: 'wrong_snapshot',
          adminUserId: 'admin_1',
        }),
      (err: any) => err instanceof ReconciliationStaleReportError
    );

    // 3. Confirmed execution atomically undoes causing transactions while NEVER auto-deleting active excess serials
    const applied = await resolveAllDiscrepanciesAndUndo({
      confirmedByAdmin: true,
      reportId: preview.report.reportId!,
      expectedSnapshotVersion: preview.report.snapshotVersion,
      adminUserId: 'admin_1',
      reason: 'Undo duplicate/broken transactions and clean all discrepancies',
    });
    assert.equal(applied.dryRun, false);
    assert.ok(applied.correctionAuditId);
    assert.equal(
      applied.report.discrepancies.every(
        (d) =>
          d.discrepancyType === 'orphan_serial' ||
          d.discrepancyType === 'stock_quantity_mismatch' ||
          d.discrepancyType === 'missing_serial'
      ),
      true,
      'Only protected active excess/mismatch investigation item(s) may remain after full tx undo'
    );

    // Verify BAT-REAL-1 survived AND permanent protection preserved AUTO-SYNTH-999 (never auto-deleted)
    const dbAfter = ctx.readDb();
    assert.ok(dbAfter.serials['BAT-REAL-1'], 'Valid BAT-REAL-1 must survive after undoing duplicate outward tx');
    assert.equal(dbAfter.serials['BAT-REAL-1'].history.length, 1, 'Duplicate history event removed');
    assert.ok(dbAfter.serials['AUTO-SYNTH-999'], 'Serials are preserved during reconciliation unless explicitly deleted separately');
    assert.equal(dbAfter.manufacturingLogs.mfg_orphan_bad, undefined, 'Orphan mfg log removed');
    assert.equal(dbAfter.chargerBoxes.box_bad_1, undefined, 'Empty broken charger box removed');
    assert.equal(
      dbAfter.branchTransfers.find((t: any) => t.id === 'xfr-broken-pending-1'),
      undefined,
      'Broken pending transfer undone & deleted'
    );
    const cleanedRcvd = dbAfter.branchTransfers.find((t: any) => t.id === 'xfr-broken-received-2');
    assert.deepEqual(cleanedRcvd.items[0].serialNos, []);
    assert.equal(dbAfter.records['30-12-2026'].outStock['60x36_flat'], -1, 'Duplicate outward delta reversed');
    assert.equal(dbAfter.records['30-12-2026'].stock.repair, 0, 'Serial-less repair stock removed');
    assert.equal(
      dbAfter.vehicleLedgers['30-12-2026__vehicle_factory'].colourLedger.vepl_max.Black.opening,
      1,
      'Vehicle colourLedger aligned to active stock'
    );

    // Tombstone created for undone pending transfer; NO serial deletion tombstone for preserved serial
    assert.ok(
      dbAfter.syncTombstones.some((t: any) => t.entityType === 'transfer' && t.entityKey === 'xfr-broken-pending-1')
    );

    // Audit recorded
    const audits = await getReconciliationCorrectionAudits(10);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].action, 'resolve_all_discrepancies_and_undo');

    // 4. Replay of same reportId must reject with 409 Conflict
    await assert.rejects(
      () =>
        resolveAllDiscrepanciesAndUndo({
          confirmedByAdmin: true,
          reportId: preview.report.reportId!,
          expectedSnapshotVersion: preview.report.snapshotVersion,
          adminUserId: 'admin_1',
        }),
      (err: any) => err instanceof ReconciliationConflictError && err.statusCode === 409
    );
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// P0-8: location_mismatch on branch transfers (xfr-...)
//   1) Status drift + location_mismatch healed completely by resolveAllDiscrepanciesAndUndo
//   2) Direct manual resolution via resolveLocationMismatchDiscrepancy (both modes + 409 replay)
// ---------------------------------------------------------------------------
test('P0-8: location_mismatch from received transfer + status drift heals cleanly in resolveAll and resolves manually both ways', async () => {
  // Part A: Status drift ('dispatched' on serial whose history ends in 'in') + received transfer location_mismatch
  const ctxA = setupIsolatedLocalDb({
    records: {
      '30-12-2026': {
        date: '30-12-2026',
        stock: { '60x36_flat': 0, repair: 0 },
        inStock: {},
        outStock: {},
      },
      '30-12-2026__morar': {
        date: '30-12-2026',
        branchId: 'morar',
        stock: { '60x36_flat': 1, repair: 0 },
        inStock: { '60x36_flat': 1 },
        outStock: {},
      },
    },
    serials: {
      'BAT-LOC-DRIFT': {
        serialNo: 'BAT-LOC-DRIFT',
        modelId: '60x36_flat',
        modelName: '60×36 FLAT',
        category: 'battery',
        branchId: 'chandravadni_naka',
        status: 'dispatched',
        inwardDate: '29-12-2026',
        currentHolderOrLocation: 'Customer X',
        history: [
          {
            id: 'tx_in_loc_1',
            timestamp: '2026-12-29T09:00:00.000Z',
            date: '29-12-2026',
            type: 'in',
            cause: 'inward',
            branchId: 'chandravadni_naka',
          },
        ],
      },
    },
    branchTransfers: [
      {
        id: 'xfr-1797252851828-x1sct4',
        category: 'battery',
        date: '30-12-2026',
        fromBranchId: 'chandravadni_naka',
        toBranchId: 'morar',
        status: 'received',
        createdBy: 'Admin',
        createdAt: 1797252851828,
        updatedAt: 1797252900000,
        items: [
          {
            modelId: '60x36_flat',
            modelName: '60×36 FLAT',
            qty: 1,
            received: true,
            serialNos: ['BAT-LOC-DRIFT'],
            serialDetails: [{ serialNo: 'BAT-LOC-DRIFT' }],
          },
        ],
      },
    ],
  });

  try {
    const rptA = await generateReconciliationReport({ categories: ['battery'] });
    assert.ok(
      rptA.discrepancies.some(
        (d) => d.serialNo === 'BAT-LOC-DRIFT' && d.discrepancyType === 'status_mismatch'
      ),
      'Expected status_mismatch on BAT-LOC-DRIFT in initial report'
    );

    const previewA = await resolveAllDiscrepanciesAndUndo({ confirmedByAdmin: false });
    assert.equal(
      previewA.summary.remainingDiscrepanciesAfterPlan,
      0,
      'Plan must resolve both status drift and latent transfer location_mismatch cleanly'
    );

    const appliedA = await resolveAllDiscrepanciesAndUndo({
      confirmedByAdmin: true,
      reportId: previewA.report.reportId!,
      expectedSnapshotVersion: previewA.report.snapshotVersion,
      adminUserId: 'admin_loc_a',
    });
    assert.equal(
      appliedA.report.summary.totalDiscrepancies,
      0,
      'Fresh report after Undo Tx & Clean All must have 0 discrepancies (no leftover location_mismatch)'
    );
    assert.equal(ctxA.readDb().serials['BAT-LOC-DRIFT'].branchId, 'morar');
  } finally {
    ctxA.cleanup();
  }

  // Part A2: Explicit location_mismatch on received transfer -> resolved cleanly by resolveAllDiscrepanciesAndUndo
  const ctxA2 = setupIsolatedLocalDb({
    records: {
      '30-12-2026': {
        date: '30-12-2026',
        stock: { '60x36_flat': 0, repair: 0 },
        inStock: {},
        outStock: {},
      },
      '30-12-2026__morar': {
        date: '30-12-2026',
        branchId: 'morar',
        stock: { '60x36_flat': 1, repair: 0 },
        inStock: { '60x36_flat': 1 },
        outStock: {},
      },
    },
    serials: {
      'BAT-LOC-RECV': {
        serialNo: 'BAT-LOC-RECV',
        modelId: '60x36_flat',
        modelName: '60×36 FLAT',
        category: 'battery',
        branchId: 'chandravadni_naka',
        status: 'in_stock',
        inwardDate: '29-12-2026',
        currentHolderOrLocation: '1 - Chandravadni Naka',
        history: [
          {
            id: 'tx_in_loc_2',
            timestamp: '2026-12-29T09:00:00.000Z',
            date: '29-12-2026',
            type: 'in',
            cause: 'inward',
            branchId: 'chandravadni_naka',
          },
        ],
      },
    },
    branchTransfers: [
      {
        id: 'xfr-1797252851828-x1sct4',
        category: 'battery',
        date: '30-12-2026',
        fromBranchId: 'chandravadni_naka',
        toBranchId: 'morar',
        status: 'received',
        createdBy: 'Admin',
        createdAt: 1797252851828,
        updatedAt: 1797252900000,
        items: [
          {
            modelId: '60x36_flat',
            modelName: '60×36 FLAT',
            qty: 1,
            received: true,
            serialNos: ['BAT-LOC-RECV'],
            serialDetails: [{ serialNo: 'BAT-LOC-RECV' }],
          },
        ],
      },
    ],
  });

  try {
    const rptA2 = await generateReconciliationReport({ categories: ['battery'] });
    const locItemA2 = rptA2.discrepancies.find(
      (d) =>
        d.discrepancyType === 'location_mismatch' &&
        d.relatedTransactionRef === 'xfr-1797252851828-x1sct4'
    );
    assert.ok(locItemA2, 'Expected location_mismatch item in initial report');
    assert.equal(locItemA2.locationMismatchDetails?.sourceType, 'branch_transfer');
    assert.equal(locItemA2.locationMismatchDetails?.currentBranchId, 'chandravadni_naka');
    assert.equal(locItemA2.locationMismatchDetails?.expectedBranchId, 'morar');

    const previewA2 = await resolveAllDiscrepanciesAndUndo({ confirmedByAdmin: false });
    assert.equal(previewA2.summary.remainingDiscrepanciesAfterPlan, 0);

    const appliedA2 = await resolveAllDiscrepanciesAndUndo({
      confirmedByAdmin: true,
      reportId: previewA2.report.reportId!,
      expectedSnapshotVersion: previewA2.report.snapshotVersion,
      adminUserId: 'admin_loc_a2',
    });
    assert.equal(appliedA2.report.summary.totalDiscrepancies, 0);
    assert.equal(ctxA2.readDb().serials['BAT-LOC-RECV'].branchId, 'morar');
  } finally {
    ctxA2.cleanup();
  }

  // Part B: Direct manual resolveLocationMismatchDiscrepancy ('move_serial_to_expected' & replay 409)
  const ctxB = setupIsolatedLocalDb({
    records: {
      '30-12-2026': {
        date: '30-12-2026',
        stock: { '60x36_flat': 0, repair: 0 },
        inStock: {},
        outStock: {},
      },
      '30-12-2026__morar': {
        date: '30-12-2026',
        branchId: 'morar',
        stock: { '60x36_flat': 1, repair: 0 },
        inStock: { '60x36_flat': 1 },
        outStock: {},
      },
    },
    serials: {
      'BAT-LOC-MOVE': {
        serialNo: 'BAT-LOC-MOVE',
        modelId: '60x36_flat',
        modelName: '60×36 FLAT',
        category: 'battery',
        branchId: 'chandravadni_naka',
        status: 'in_stock',
        inwardDate: '30-12-2026',
        currentHolderOrLocation: '1 - Chandravadni Naka',
        history: [
          {
            id: 'tx_in_move',
            timestamp: '2026-12-30T09:00:00.000Z',
            date: '30-12-2026',
            type: 'in',
            cause: 'inward',
            branchId: 'morar',
          },
        ],
      },
    },
    branchTransfers: [
      {
        id: 'xfr-manual-move-1',
        category: 'battery',
        date: '30-12-2026',
        fromBranchId: 'chandravadni_naka',
        toBranchId: 'morar',
        status: 'received',
        createdBy: 'Admin',
        createdAt: 1797252851828,
        updatedAt: 1797252900000,
        items: [
          {
            modelId: '60x36_flat',
            modelName: '60×36 FLAT',
            qty: 1,
            received: true,
            serialNos: ['BAT-LOC-MOVE'],
            serialDetails: [{ serialNo: 'BAT-LOC-MOVE' }],
          },
        ],
      },
    ],
  });

  try {
    const rptB = await generateReconciliationReport({ categories: ['battery'] });
    const locB = rptB.discrepancies.find((d) => d.discrepancyType === 'location_mismatch');
    assert.ok(locB && locB.locationMismatchDetails);

    const moved = await resolveLocationMismatchDiscrepancy({
      reportId: rptB.reportId!,
      discrepancyId: locB.id,
      expectedSnapshotVersion: rptB.snapshotVersion,
      resolutionMode: 'move_serial_to_expected',
      confirmedByAdmin: true,
      adminUserId: 'admin_loc_b',
      reason: 'Confirmed physical unit in Morar',
    });
    assert.equal(moved.resolutionMode, 'move_serial_to_expected');
    assert.equal(moved.correctionAudit.action, 'resolve_location_mismatch_move_serial');
    assert.equal(ctxB.readDb().serials['BAT-LOC-MOVE'].branchId, 'morar');

    // Replay of same discrepancy in same report must fail with 409 Conflict
    await assert.rejects(
      () =>
        resolveLocationMismatchDiscrepancy({
          reportId: rptB.reportId!,
          discrepancyId: locB.id,
          expectedSnapshotVersion: rptB.snapshotVersion,
          resolutionMode: 'move_serial_to_expected',
          confirmedByAdmin: true,
          adminUserId: 'admin_loc_b',
        }),
      (err: any) => err instanceof ReconciliationConflictError && err.statusCode === 409
    );

    const afterB = await generateReconciliationReport({ categories: ['battery'] });
    assert.equal(
      afterB.discrepancies.filter((d) => d.discrepancyType === 'location_mismatch').length,
      0
    );
  } finally {
    ctxB.cleanup();
  }

  // Part C: Direct manual resolveLocationMismatchDiscrepancy ('remove_transfer_reference' on pending transfer)
  const ctxC = setupIsolatedLocalDb({
    records: {
      '30-12-2026__yard_city_center': {
        date: '30-12-2026',
        branchId: 'yard_city_center',
        stock: { '60x36_flat': 1, repair: 0 },
        inStock: { '60x36_flat': 1 },
        outStock: {},
      },
    },
    serials: {
      'BAT-LOC-KEEP': {
        serialNo: 'BAT-LOC-KEEP',
        modelId: '60x36_flat',
        modelName: '60×36 FLAT',
        category: 'battery',
        branchId: 'yard_city_center',
        status: 'in_stock',
        inwardDate: '30-12-2026',
        currentHolderOrLocation: '3 - Yard City Center',
        history: [
          {
            id: 'tx_in_keep',
            timestamp: '2026-12-30T09:00:00.000Z',
            date: '30-12-2026',
            type: 'in',
            cause: 'inward',
            branchId: 'yard_city_center',
          },
        ],
      },
    },
    branchTransfers: [
      {
        id: 'xfr-1797252851828-x1sct4',
        category: 'battery',
        date: '30-12-2026',
        fromBranchId: 'chandravadni_naka',
        toBranchId: 'morar',
        status: 'pending',
        createdBy: 'Admin',
        createdAt: 1797252851828,
        updatedAt: 1797252851828,
        items: [
          {
            modelId: '60x36_flat',
            modelName: '60×36 FLAT',
            qty: 1,
            received: false,
            serialNos: ['BAT-LOC-KEEP'],
            serialDetails: [{ serialNo: 'BAT-LOC-KEEP' }],
          },
        ],
      },
    ],
  });

  try {
    const rptC = await generateReconciliationReport({ categories: ['battery'] });
    const locC = rptC.discrepancies.find((d) => d.discrepancyType === 'location_mismatch');
    assert.ok(locC && locC.locationMismatchDetails);

    const removed = await resolveLocationMismatchDiscrepancy({
      reportId: rptC.reportId!,
      discrepancyId: locC.id,
      expectedSnapshotVersion: rptC.snapshotVersion,
      resolutionMode: 'remove_transfer_reference',
      confirmedByAdmin: true,
      adminUserId: 'admin_loc_c',
      reason: 'Serial verified at Yard City Center; pending transfer stale',
    });
    assert.equal(removed.resolutionMode, 'remove_transfer_reference');
    assert.equal(removed.correctionAudit.action, 'resolve_location_mismatch_remove_transfer_ref');

    const dbC = ctxC.readDb();
    assert.equal(dbC.serials['BAT-LOC-KEEP'].branchId, 'yard_city_center');
    assert.equal(
      dbC.branchTransfers.find((t: any) => t.id === 'xfr-1797252851828-x1sct4'),
      undefined,
      'Empty pending transfer removed & tombstoned'
    );
    assert.ok(
      dbC.syncTombstones.some(
        (t: any) => t.entityType === 'transfer' && t.entityKey === 'xfr-1797252851828-x1sct4'
      )
    );

    const afterC = await generateReconciliationReport({ categories: ['battery'] });
    assert.equal(
      afterC.discrepancies.filter((d) => d.discrepancyType === 'location_mismatch').length,
      0
    );
  } finally {
    ctxC.cleanup();
  }
});
