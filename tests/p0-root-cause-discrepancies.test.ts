import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  __setDbAdaptersForTesting,
  __setLocalDataFileForTesting,
  generateReconciliationReport,
  getAllRecords,
  resolveDuplicateMovementDiscrepancy,
  saveRecordWithStatus,
  StockInvariantError,
} from '../server/db.ts';
import type { DayRecord } from '../src/types/stock.ts';
import { isValidLedgerDate } from '../src/utils/date.ts';

function makeIsolatedEnv(initialRecords: Record<string, DayRecord> = {}) {
  const prevCache = process.env.LOCAL_DB_CACHE_PATH;
  const prevDbUrl = process.env.DATABASE_URL;
  const prevSupaUrl = process.env.SUPABASE_URL;
  const prevSupaKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'root-cause-disc-'));
  const dbPath = path.join(tmpDir, 'db.json');

  const seed = {
    records: initialRecords,
    serials: {},
    columns: [
      { id: '60x24_flat', name: '60x24 Flat', isDefault: true },
      { id: '60x30_flat', name: '60x30 Flat', isDefault: false },
    ],
    chargerLedgers: {},
    chargerSerials: {},
    chargerColumns: [],
    chargerBoxes: {},
    vehicleLedgers: {},
    vehicleSerials: {},
    vehicleColumns: [],
    chassisLedgers: {},
    chassisSerials: {},
    chassisColumns: [],
    motorLedgers: {},
    motorSerials: {},
    motorColumns: [],
    controllerLedgers: {},
    controllerSerials: {},
    controllerColumns: [],
    branchTransfers: [],
    manufacturingLogs: [],
    teamMembers: [],
    logs: [],
    auditLogs: [],
    reconciliationCorrectionAudits: [],
    syncTombstones: [],
  };

  delete process.env.DATABASE_URL;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.LOCAL_DB_CACHE_PATH = dbPath;
  fs.writeFileSync(dbPath, JSON.stringify(seed, null, 2));
  __setDbAdaptersForTesting({ isPostgresConnected: false, isSupabaseReady: false });
  __setLocalDataFileForTesting(dbPath);

  return {
    readDb: () => JSON.parse(fs.readFileSync(dbPath, 'utf8')),
    cleanup: () => {
      __setDbAdaptersForTesting({});
      if (prevCache === undefined) delete process.env.LOCAL_DB_CACHE_PATH;
      else process.env.LOCAL_DB_CACHE_PATH = prevCache;
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDbUrl;
      if (prevSupaUrl === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = prevSupaUrl;
      if (prevSupaKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = prevSupaKey;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test('Root cause 1: Rejects impossible/corrupted ledger dates like 01-01-0002 on client and server', async () => {
  assert.equal(isValidLedgerDate('01-01-0002'), false);
  assert.equal(isValidLedgerDate('31-02-2026'), false);
  assert.equal(isValidLedgerDate('02-01-2027'), true);

  const env = makeIsolatedEnv();
  try {
    await assert.rejects(
      () =>
        saveRecordWithStatus({
          date: '01-01-0002',
          branchId: 'chandravadni_naka',
          stock: { '60x24_flat': 2 },
          inStock: {},
          outStock: {},
          inCause: {},
          outCause: {},
          totalInCause: '',
          totalOutCause: '',
          repairInCause: '',
          repairOutCause: '',
        }),
      (err: any) => err instanceof StockInvariantError && err.statusCode === 400
    );
  } finally {
    env.cleanup();
  }
});

test('Root cause 2: Backdated outward edit propagates delta across hasManualOpeningOverride without resurrecting unrelated unbacked opening', async () => {
  const env = makeIsolatedEnv({
    '20-12-2026': {
      date: '20-12-2026',
      branchId: 'chandravadni_naka',
      stock: { '60x24_flat': 2, lead_acid_battery: 579 },
      inStock: {},
      outStock: {},
      inCause: {},
      outCause: {},
      totalInCause: '',
      totalOutCause: '',
      repairInCause: '',
      repairOutCause: '',
      transactions: [],
    },
    '30-12-2026': {
      date: '30-12-2026',
      branchId: 'chandravadni_naka',
      stock: { '60x24_flat': 2, lead_acid_battery: 579 },
      inStock: {},
      outStock: {},
      inCause: {},
      outCause: {},
      totalInCause: '',
      totalOutCause: '',
      repairInCause: '',
      repairOutCause: '',
      transactions: [],
    },
    '31-12-2026': {
      date: '31-12-2026',
      branchId: 'chandravadni_naka',
      // 60x24_flat intentionally locked at 1 (unbacked 2 on 30-12 must NOT resurrect)
      // lead_acid_battery matches 30-12 closing (579) before the backdated -6 edit
      stock: { '60x24_flat': 1, lead_acid_battery: 579 },
      inStock: {},
      outStock: { lead_acid_battery: -5 },
      inCause: {},
      outCause: {},
      totalInCause: '',
      totalOutCause: '',
      repairInCause: '',
      repairOutCause: '',
      hasManualOpeningOverride: true,
      transactions: [],
    },
    '01-01-2027': {
      date: '01-01-2027',
      branchId: 'chandravadni_naka',
      stock: { '60x24_flat': 1, lead_acid_battery: 574 },
      inStock: {},
      outStock: {},
      inCause: {},
      outCause: {},
      totalInCause: '',
      totalOutCause: '',
      repairInCause: '',
      repairOutCause: '',
      transactions: [],
    },
  });

  try {
    const records = await getAllRecords();
    const edited = {
      ...records['20-12-2026'],
      outStock: { lead_acid_battery: -6 },
    };
    await saveRecordWithStatus(edited, 'sujal');

    const after = await getAllRecords();
    assert.equal(after['30-12-2026'].stock.lead_acid_battery, 573);
    assert.equal(after['31-12-2026'].stock.lead_acid_battery, 573);
    assert.equal(after['01-01-2027'].stock.lead_acid_battery, 568);
    // Unrelated manually locked column must NOT resurrect from 30-12's unbacked 2
    assert.equal(after['31-12-2026'].stock['60x24_flat'], 1);
    assert.equal(after['01-01-2027'].stock['60x24_flat'], 1);
    assert.equal(after['31-12-2026'].hasManualOpeningOverride, true);
  } finally {
    env.cleanup();
  }
});

test('Root cause 3: Removing a full duplicate inward transaction decrements inStock and cascades forward', async () => {
  const env = makeIsolatedEnv({
    '30-12-2026': {
      date: '30-12-2026',
      branchId: 'chandravadni_naka',
      stock: { '60x30_flat': 0 },
      inStock: { '60x30_flat': 2 },
      outStock: {},
      inCause: { '60x30_flat': 'Morar' },
      outCause: {},
      totalInCause: '',
      totalOutCause: '',
      repairInCause: '',
      repairOutCause: '',
      transactions: [
        {
          id: 'tx_orig',
          timestamp: '2026-12-30T10:00:00.000Z',
          date: '30-12-2026',
          branchId: 'chandravadni_naka',
          category: 'battery',
          action: 'in',
          modelId: '60x30_flat',
          modelName: '60x30 Flat',
          quantity: 1,
          cause: 'Morar',
          serialNos: ['VEPL6038J00397'],
          performedBy: 'sujal',
        },
        {
          id: 'tx_dup',
          timestamp: '2026-12-30T10:05:00.000Z',
          date: '30-12-2026',
          branchId: 'chandravadni_naka',
          category: 'battery',
          action: 'in',
          modelId: '60x30_flat',
          modelName: '60x30 Flat',
          quantity: 1,
          cause: 'Morar',
          serialNos: ['VEPL6038J00397'],
          performedBy: 'sujal',
        },
      ],
    },
    '31-12-2026': {
      date: '31-12-2026',
      branchId: 'chandravadni_naka',
      stock: { '60x30_flat': 2 },
      inStock: {},
      outStock: { '60x30_flat': -1 },
      inCause: {},
      outCause: {},
      totalInCause: '',
      totalOutCause: '',
      repairInCause: '',
      repairOutCause: '',
      transactions: [],
    },
  });

  try {
    const report = await generateReconciliationReport({ categories: ['battery'] });
    const dup = report.discrepancies.find((d) => d.discrepancyType === 'duplicate_movement');
    assert.ok(dup, 'Expected duplicate_movement discrepancy');
    const cand = dup!.duplicateMovementDetails!.candidates[1];

    const res = await resolveDuplicateMovementDiscrepancy({
      reportId: report.reportId!,
      discrepancyId: dup!.id,
      expectedSnapshotVersion: report.snapshotVersion,
      removeTarget: {
        ledgerKey: cand.ledgerKey,
        txId: cand.txId,
        occurrenceIndex: cand.occurrenceIndex,
        serialNo: dup!.duplicateMovementDetails!.serialNo,
      },
      confirmedByAdmin: true,
      adminUserId: 'admin',
      reason: 'Remove duplicate inward entry and sync ledger counts',
    });

    assert.equal(res.mode, 'removed_transaction');
    const db = env.readDb();
    assert.equal(db.records['30-12-2026'].transactions.length, 1);
    assert.equal(db.records['30-12-2026'].inStock['60x30_flat'], 1);
    assert.equal(db.records['31-12-2026'].stock['60x30_flat'], 1);
  } finally {
    env.cleanup();
  }
});
