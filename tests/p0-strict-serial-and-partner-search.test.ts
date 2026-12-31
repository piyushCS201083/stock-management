import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { BatterySerialItem } from '../src/types/stock.ts';
import {
  __setDbAdaptersForTesting,
  assertStrictRealSerialItem,
  bulkSaveChargerSerialsWithStatus,
  bulkSaveComponentSerialsWithStatus,
  bulkSaveSerialsWithStatus,
  bulkSaveVehicleSerialsWithStatus,
  createBranchTransfer,
  getAllSerials,
  getSerial,
  reconcileZeroStockAndExcessSerialsServer,
  restoreFullDatabaseSnapshot,
  saveChargerSerialWithStatus,
  saveComponentSerialWithStatus,
  saveSerialWithStatus,
  saveVehicleSerialWithStatus,
} from '../server/db.ts';
import {
  applyLotSelectionToSerialRaw,
  extractActiveOutSearchToken,
  filterAndSortOutSerialMatches,
  matchesSerialSearchQuery,
  resolveActiveOutSearchQuery,
  resolveMatchedLeadAcidLots,
} from '../src/utils/serialSearch.ts';

class StrictSerialMockPgPool {
  stock_records = new Map<string, any>();
  battery_serials = new Map<string, any>();
  battery_metadata = new Map<string, any>();
  sync_tombstones: Array<any> = [];
  audit_logs: Array<any> = [];
  nextTombstoneId = 1;

  private canonicalJson(v: any): string {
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
  }

  private async executeSql(sql: string, params?: any[]) {
    const trimmed = sql.trim().replace(/\s+/g, ' ');
    if (/^SELECT 1$/i.test(trimmed)) return { rows: [{ '?column?': 1 }], rowCount: 1 };
    if (/^SELECT pg_advisory_xact_lock/i.test(trimmed)) return { rows: [{}], rowCount: 1 };
    if (/^LOCK TABLE/i.test(trimmed)) return { rows: [], rowCount: 0 };

    if (/^SELECT data FROM stock_records WHERE date = \$1/i.test(trimmed)) {
      const row = this.stock_records.get(params![0]);
      return { rows: row ? [{ data: structuredClone(row) }] : [], rowCount: row ? 1 : 0 };
    }
    if (/^SELECT date, data FROM stock_records/i.test(trimmed)) {
      const rows = Array.from(this.stock_records.entries()).map(([date, data]) => ({
        date,
        data: structuredClone(data),
      }));
      return { rows, rowCount: rows.length };
    }
    if (/^INSERT INTO stock_records/i.test(trimmed)) {
      const data = typeof params![1] === 'string' ? JSON.parse(params![1]) : params![1];
      this.stock_records.set(params![0], structuredClone(data));
      return { rows: [{ date: params![0] }], rowCount: 1 };
    }
    if (/^UPDATE stock_records SET data = \$2/i.test(trimmed)) {
      if (!this.stock_records.has(params![0])) return { rows: [], rowCount: 0 };
      const data = typeof params![1] === 'string' ? JSON.parse(params![1]) : params![1];
      this.stock_records.set(params![0], structuredClone(data));
      return { rows: [{ date: params![0] }], rowCount: 1 };
    }

    if (/^SELECT data FROM battery_serials WHERE serial_no = \$1/i.test(trimmed)) {
      const row = this.battery_serials.get(params![0]);
      return { rows: row ? [{ data: structuredClone(row) }] : [], rowCount: row ? 1 : 0 };
    }
    if (/^SELECT serial_no, data FROM battery_serials/i.test(trimmed)) {
      const rows = Array.from(this.battery_serials.entries()).map(([serial_no, data]) => ({
        serial_no,
        data: structuredClone(data),
      }));
      return { rows, rowCount: rows.length };
    }
    if (/^INSERT INTO battery_serials/i.test(trimmed)) {
      const sn = params![0];
      if (/DO NOTHING/i.test(trimmed) && this.battery_serials.has(sn)) {
        return { rows: [], rowCount: 0 };
      }
      const data = typeof params![1] === 'string' ? JSON.parse(params![1]) : params![1];
      this.battery_serials.set(sn, structuredClone(data));
      return { rows: [{ serial_no: sn }], rowCount: 1 };
    }
    if (/^UPDATE battery_serials SET data = \$2/i.test(trimmed)) {
      const sn = params![0];
      if (!this.battery_serials.has(sn)) return { rows: [], rowCount: 0 };
      if (/IS NOT DISTINCT FROM \$3/i.test(trimmed)) {
        const exp = typeof params![2] === 'string' ? JSON.parse(params![2]) : params![2];
        if (this.canonicalJson(this.battery_serials.get(sn)) !== this.canonicalJson(exp)) {
          return { rows: [], rowCount: 0 };
        }
      }
      const data = typeof params![1] === 'string' ? JSON.parse(params![1]) : params![1];
      this.battery_serials.set(sn, structuredClone(data));
      return { rows: [{ serial_no: sn }], rowCount: 1 };
    }
    if (/^DELETE FROM battery_serials WHERE serial_no = \$1/i.test(trimmed)) {
      return { rows: [], rowCount: this.battery_serials.delete(params![0]) ? 1 : 0 };
    }

    if (/^SELECT data FROM battery_metadata WHERE key = \$1/i.test(trimmed)) {
      const row = this.battery_metadata.get(params![0]);
      return {
        rows: row !== undefined ? [{ data: structuredClone(row) }] : [],
        rowCount: row !== undefined ? 1 : 0,
      };
    }
    const metaLit = trimmed.match(/^SELECT data FROM battery_metadata WHERE key = '([^']+)'/i);
    if (metaLit) {
      const row = this.battery_metadata.get(metaLit[1]);
      return {
        rows: row !== undefined ? [{ data: structuredClone(row) }] : [],
        rowCount: row !== undefined ? 1 : 0,
      };
    }
    if (/^SELECT key, data FROM battery_metadata WHERE key = ANY/i.test(trimmed)) {
      const keys: string[] = params![0] || [];
      const rows = keys
        .filter((k) => this.battery_metadata.has(k))
        .map((key) => ({ key, data: structuredClone(this.battery_metadata.get(key)) }));
      return { rows, rowCount: rows.length };
    }
    if (/^UPDATE battery_metadata SET data = \$2/i.test(trimmed)) {
      const key = params![0];
      if (!this.battery_metadata.has(key)) return { rows: [], rowCount: 0 };
      if (/IS NOT DISTINCT FROM \$3/i.test(trimmed)) {
        const exp = typeof params![2] === 'string' ? JSON.parse(params![2]) : params![2];
        if (this.canonicalJson(this.battery_metadata.get(key)) !== this.canonicalJson(exp)) {
          return { rows: [], rowCount: 0 };
        }
      }
      const data = typeof params![1] === 'string' ? JSON.parse(params![1]) : params![1];
      this.battery_metadata.set(key, structuredClone(data));
      return { rows: [{ key }], rowCount: 1 };
    }
    const metaInsertLit = trimmed.match(
      /^INSERT INTO battery_metadata\s*\([^)]+\)\s*VALUES\s*\('([^']+)',\s*\$1/i
    );
    if (metaInsertLit) {
      const key = metaInsertLit[1];
      if (/DO NOTHING/i.test(trimmed) && this.battery_metadata.has(key)) {
        return { rows: [], rowCount: 0 };
      }
      const data = typeof params![0] === 'string' ? JSON.parse(params![0]) : params![0];
      this.battery_metadata.set(key, structuredClone(data));
      return { rows: [{ key }], rowCount: 1 };
    }
    if (/^INSERT INTO battery_metadata/i.test(trimmed)) {
      const key = params![0];
      if (/DO NOTHING/i.test(trimmed) && this.battery_metadata.has(key)) {
        return { rows: [], rowCount: 0 };
      }
      const data = typeof params![1] === 'string' ? JSON.parse(params![1]) : params![1];
      this.battery_metadata.set(key, structuredClone(data));
      return { rows: [{ key }], rowCount: 1 };
    }
    if (/^INSERT INTO audit_logs/i.test(trimmed)) {
      this.audit_logs.push({ action: params![0], details: params![1] });
      return { rows: [], rowCount: 1 };
    }
    if (/^INSERT INTO sync_tombstones/i.test(trimmed)) {
      const row = { id: this.nextTombstoneId++, entity_key: params![1], deleted_at: params![4] };
      this.sync_tombstones.push(row);
      return { rows: [row], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }

  async query(sql: string, params?: any[]) {
    return this.executeSql(sql, params);
  }
  async connect() {
    const pool = this;
    return {
      async query(sql: string, params?: any[]) {
        return pool.executeSql(sql, params);
      },
      release() {},
    };
  }
}

function makeSerial(serialNo: string, overrides: Partial<BatterySerialItem> = {}): BatterySerialItem {
  const ts = overrides.updatedAt || '2026-12-30T04:00:00.000Z';
  return {
    serialNo,
    modelId: overrides.modelId || 'm-60v',
    modelName: overrides.modelName || '60V 30Ah',
    branchId: overrides.branchId || 'morar',
    status: overrides.status || 'in_stock',
    inwardDate: overrides.inwardDate || '2026-12-30',
    inwardPartner: overrides.inwardPartner,
    outwardPartner: overrides.outwardPartner,
    inwardCause: overrides.inwardCause || 'Factory Inward',
    lastModified: ts,
    updatedAt: ts,
    history: overrides.history || [
      {
        id: `evt-${serialNo}`,
        date: overrides.inwardDate || '2026-12-30',
        type: 'in',
        branchId: overrides.branchId || 'morar',
        partner: overrides.inwardPartner || '',
        cause: overrides.inwardCause || 'Factory Inward',
        timestamp: ts,
      },
    ],
    ...overrides,
  };
}

function setup() {
  const pool = new StrictSerialMockPgPool();
  __setDbAdaptersForTesting({
    pgPool: pool as any,
    isPostgresConnected: true,
    isSupabaseReady: false,
    supabaseClient: null,
  });
  return pool;
}

function teardown() {
  __setDbAdaptersForTesting({
    pgPool: null,
    isPostgresConnected: false,
    isSupabaseReady: false,
    supabaseClient: null,
  });
}

// Helper mirroring production combined search matcher (server.ts & BatchStockOverview.tsx)
function matchesCombinedSearch(item: BatterySerialItem, rawQuery: string): boolean {
  const q = rawQuery.trim().replace(/\s+/g, ' ').toLowerCase();
  const tokens = q.split(' ').filter(Boolean);
  if (tokens.length === 0) return false;
  if (!item?.serialNo?.trim() || /-(OUT|REP|SVC|RCV)-/i.test(item.serialNo)) return false;
  const histParts = (item.history || []).flatMap((e) => [e?.partner, e?.vehicleOrLocation, e?.cause]);
  const haystack = [
    item.serialNo,
    item.modelName,
    item.batchNo,
    item.chassisNo,
    item.motorNo,
    item.controllerNo,
    item.inwardPartner,
    item.outwardPartner,
    ...histParts,
  ]
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .toLowerCase();
  return haystack.includes(q) || tokens.every((t) => haystack.includes(t));
}

test('P0-6 (1,3,4,5): NULL, empty, whitespace-only, and synthetic serials rejected across all 6 categories', async () => {
  setup();
  try {
    const badInputs: any[] = [
      { ...makeSerial('OK'), serialNo: null },
      { ...makeSerial('OK'), serialNo: undefined },
      makeSerial(''),
      makeSerial('    '),
      makeSerial('BAT-OUT-001'),
      makeSerial('BAT-RCV-999'),
      makeSerial('BAT-REP-123'),
      makeSerial('BAT-SVC-456'),
      makeSerial('BAT-GRID-1', { inwardCause: 'Direct spreadsheet edit' }),
    ];

    for (const bad of badInputs) {
      assert.throws(() => assertStrictRealSerialItem(bad, 'battery'), /Strict rule/i);
      await assert.rejects(() => saveSerialWithStatus(bad, 'tester'), /Strict rule/i);
      await assert.rejects(() => saveChargerSerialWithStatus(bad, 'tester'), /Strict rule/i);
      await assert.rejects(() => saveVehicleSerialWithStatus(bad, 'tester'), /Strict rule/i);
      await assert.rejects(() => saveComponentSerialWithStatus('chassis', bad, 'tester'), /Strict rule/i);
    }

    // Bulk save containing ONE invalid item must reject atomically without partial writes
    const pool = setup();
    await assert.rejects(
      () => bulkSaveSerialsWithStatus([makeSerial('BAT-GOOD-1'), makeSerial('   ')], 'tester'),
      /Strict rule/i
    );
    await assert.rejects(
      () => bulkSaveChargerSerialsWithStatus([makeSerial('CHG-GOOD-1'), makeSerial('CHG-RCV-1')], 'tester'),
      /Strict rule/i
    );
    await assert.rejects(
      () => bulkSaveVehicleSerialsWithStatus([makeSerial('VEH-GOOD-1'), makeSerial('')], 'tester'),
      /Strict rule/i
    );
    await assert.rejects(
      () => bulkSaveComponentSerialsWithStatus('motor', [makeSerial('MTR-GOOD-1'), { ...makeSerial('X'), serialNo: null as any }], 'tester'),
      /Strict rule/i
    );
    assert.equal(pool.battery_serials.size, 0, 'No partial write allowed on rejected bulk batch');
  } finally {
    teardown();
  }
});

test('P0-6 (2): UI derives stock strictly from valid serials and removes Assign Serial workflow', () => {
  const overview = fs.readFileSync('src/components/BatchStockOverview.tsx', 'utf8');
  assert.match(overview, /const stock = inStockSerials\.length;/);
  assert.match(overview, /missingCount: 0/);
  assert.doesNotMatch(overview, /unit\(s\) without serial/);
  assert.doesNotMatch(overview, /<span>Assign Serial No\.<\/span>/);
  assert.doesNotMatch(overview, /Missing Serials \(/);

  const assignModal = fs.readFileSync('src/components/AssignSerialModal.tsx', 'utf8');
  assert.doesNotMatch(assignModal, /\+ Assign Serial Numbers/);
  assert.match(assignModal, /setActiveTab\('manage_existing'\)/);

  const quickEntry = fs.readFileSync('src/components/QuickEntryModal.tsx', 'utf8');
  assert.doesNotMatch(quickEntry, /Person \/ Dealer \/ Driver Name:/);
  assert.match(quickEntry, /Customer \/ Dealer Name/);

  const tracker = fs.readFileSync('src/components/SerialTrackerModal.tsx', 'utf8');
  assert.doesNotMatch(tracker, /Person \/ Dealer Name/);
  assert.match(tracker, /Customer \/ Dealer Name/);
});

test('P0-6 (6): Duplicate serial numbers rejected (single active & within bulk batch)', async () => {
  setup();
  try {
    await saveSerialWithStatus(makeSerial('BAT-UNIQ-01'), 'tester');
    await assert.rejects(
      () => saveSerialWithStatus(makeSerial('bat-uniq-01'), 'tester', { rejectIfCurrentlyActive: true }),
      /already present in stock/i
    );
    await assert.rejects(
      () => bulkSaveSerialsWithStatus([makeSerial('BAT-DUP-B'), makeSerial(' bat-dup-b ')], 'tester'),
      /duplicate serial number/i
    );
  } finally {
    teardown();
  }
});

test('P0-6 (7,8,9,10,11): Valid stock, non-unique dealer names, independent & combined partial searches', async () => {
  setup();
  try {
    const s1 = makeSerial('VEPL-1001', { inwardPartner: 'Aman Wadhwani' });
    const s2 = makeSerial('VEPL-1002', { inwardPartner: 'Aman Wadhwani' });
    const s3 = makeSerial('VEPL-2001', {
      inwardPartner: 'Reena Enterprises',
      history: [
        {
          id: 'h1',
          date: '2026-12-20',
          type: 'in',
          branchId: 'morar',
          partner: 'Legacy Dealer Pvt',
          cause: 'Initial inward',
          timestamp: '2026-12-20T08:00:00.000Z',
        },
        {
          id: 'h2',
          date: '2026-12-28',
          type: 'in',
          branchId: 'chandravadni_naka',
          partner: 'Reena Enterprises',
          cause: 'Transferred',
          timestamp: '2026-12-28T08:00:00.000Z',
        },
      ],
    });
    await bulkSaveSerialsWithStatus([s1, s2, s3], 'tester');

    const all = Object.values(await getAllSerials());
    assert.equal(all.length, 3);

    // Search by exact serial
    assert.deepEqual(
      all.filter((s) => matchesCombinedSearch(s, 'vepl-1001')).map((s) => s.serialNo),
      ['VEPL-1001']
    );
    // Search by Customer / Dealer Name returns ALL matching serials (non-unique name)
    assert.deepEqual(
      all.filter((s) => matchesCombinedSearch(s, '  aman   wadhwani ')).map((s) => s.serialNo).sort(),
      ['VEPL-1001', 'VEPL-1002']
    );
    // Partial serial + partial dealer combined search
    assert.deepEqual(
      all.filter((s) => matchesCombinedSearch(s, '1002 aman')).map((s) => s.serialNo),
      ['VEPL-1002']
    );
    // Historical dealer preserved after branch transfer
    assert.deepEqual(
      all.filter((s) => matchesCombinedSearch(s, 'legacy dealer')).map((s) => s.serialNo),
      ['VEPL-2001']
    );
  } finally {
    teardown();
  }
});

test('P0-6 (12): Branch transfers reject missing or synthetic serial numbers', async () => {
  setup();
  try {
    await saveSerialWithStatus(makeSerial('BAT-TRF-01', { branchId: 'morar' }), 'tester');

    await assert.rejects(
      () =>
        createBranchTransfer({
          date: '2026-12-30',
          fromBranchId: 'morar',
          toBranchId: 'chandravadni_naka',
          category: 'battery',
          items: [{ modelId: 'm-60v', modelName: '60V 30Ah', quantity: 1, serialNos: [] }],
        }),
      /serial numbers are required/i
    );

    await assert.rejects(
      () =>
        createBranchTransfer({
          date: '2026-12-30',
          fromBranchId: 'morar',
          toBranchId: 'chandravadni_naka',
          category: 'battery',
          items: [{ modelId: 'm-60v', modelName: '60V 30Ah', quantity: 1, serialNos: ['BAT-OUT-01'] }],
        }),
      /synthetic/i
    );
  } finally {
    teardown();
  }
});

test('P0-6 (13,16): Restore rejects invalid/synthetic serials across all categories while preserving charger boxes', async () => {
  setup();
  try {
    // Invalid battery serial (missing serialNo)
    await assert.rejects(
      () =>
        restoreFullDatabaseSnapshot(
          {
            version: 1,
            app: 'battery-stock-register',
            state: { records: {}, serials: { BAD1: { modelId: 'm-60v' } } },
          },
          { dryRun: true }
        ),
      /missing a valid non-empty serialNo/i
    );

    // Invalid synthetic charger serial
    await assert.rejects(
      () =>
        restoreFullDatabaseSnapshot(
          {
            version: 1,
            app: 'battery-stock-register',
            state: {
              records: {},
              serials: {},
              chargerSerials: { 'CHG-RCV-1': makeSerial('CHG-RCV-1') },
            },
          },
          { dryRun: true }
        ),
      /synthetic\/placeholder/i
    );

    // Valid snapshot WITH bulk charger box succeeds dryRun
    const okRes = await restoreFullDatabaseSnapshot(
      {
        version: 1,
        app: 'battery-stock-register',
        state: {
          records: {},
          serials: { 'BAT-OK-1': makeSerial('BAT-OK-1') },
          chargerBoxes: {
            'box-1': { id: 'box-1', boxCode: 'BOX 12', boxName: 'BOX 12', status: 'full' },
          },
        },
      },
      { dryRun: true }
    );
    assert.equal(okRes.success, true);
    assert.equal(okRes.preview?.chargerBoxes, 1);
  } finally {
    teardown();
  }
});

test('P0-6 (14,15): Reconciliation never recreates stock without serials and preserves valid history & SQL migration contract', async () => {
  setup();
  try {
    const valid = makeSerial('BAT-KEEP-01', { inwardPartner: 'Dealer A' });
    await saveSerialWithStatus(valid, 'tester');

    const recRes = await reconcileZeroStockAndExcessSerialsServer({ confirmedByAdmin: false });
    assert.equal(recRes.removedCount, 0);
    assert.equal((await getSerial('BAT-KEEP-01'))?.inwardPartner, 'Dealer A');

    // Verify additive, reversible migration exists and never drops tables or touches charger_boxes
    const sql = fs.readFileSync(
      'supabase/migrations/20261230000000_strict_serial_enforcement_and_partner_search.sql',
      'utf8'
    );
    assert.match(sql, /invalid_serial_cleanup_backup/);
    assert.match(sql, /chk_battery_serials_non_empty/);
    assert.match(sql, /chk_battery_serials_no_synthetic_token/);
    assert.match(sql, /idx_battery_serials_inward_partner_norm/);
    assert.match(sql, /idx_battery_serials_outward_partner_norm/);
    assert.match(sql, /fn_audit_invalid_serial_records/);
    assert.match(sql, /rpc_cleanup_invalid_serials_with_backup/);
    const sqlNoComments = sql.replace(/--.*$/gm, '');
    assert.doesNotMatch(sqlNoComments, /DROP TABLE/i);
    assert.doesNotMatch(sqlNoComments, /DELETE FROM public\.charger_boxes/i);
  } finally {
    teardown();
  }
});

test('P0-6 Follow-up: Complete forward migration 20261230010000 covers all stock sources, canonical lock, rollback, and safety', () => {
  const sql = fs.readFileSync(
    'supabase/migrations/20261230010000_complete_serial_less_stock_cleanup.sql',
    'utf8'
  );
  const noComments = sql.replace(/--.*$/gm, '');

  // Canonical Rank 0 lock hash matching P0-4.3 / P0-5 (NOT hashtextextended)
  assert.match(noComments, /public\.hash_lock_key_to_bigint\('system:maintenance'\)/);
  assert.doesNotMatch(noComments, /hashtextextended/i);

  // Valid PostgreSQL locking syntax (no FOR UPDATE on CTE alias)
  assert.doesNotMatch(noComments, /FOR UPDATE OF r/i);
  assert.match(noComments, /PERFORM 1 FROM public\.stock_records FOR UPDATE;/);

  // Never destructive at migration time, never drops tables or deletes legitimate charger boxes
  assert.doesNotMatch(noComments, /DROP TABLE/i);
  assert.doesNotMatch(noComments, /TRUNCATE/i);
  assert.doesNotMatch(noComments, /DELETE FROM public\.charger_boxes/i);
  assert.doesNotMatch(noComments, /DELETE FROM public\.charger_box_transactions/i);
  assert.doesNotMatch(noComments, /DELETE FROM public\.stock_records/i);
  assert.doesNotMatch(noComments, /DELETE FROM public\.audit_logs/i);

  // Covers every stock-contributing table & metadata key
  for (const requiredToken of [
    'battery_serials',
    'stock_records',
    'charger_serials',
    'vehicle_serials',
    'chassis_serials',
    'motor_serials',
    'controller_serials',
    'charger_ledgers',
    'vehicle_ledgers',
    'chassis_ledgers',
    'motor_ledgers',
    'controller_ledgers',
    'charger_records',
    'vehicle_records',
    'colourLedger',
    'branch_transfers',
    'charger_boxes',
    'charger_box_items',
    'manufacturing_logs',
    'sync_tombstones',
    'invalid_serial_cleanup_backup',
    'fn_audit_stock_dependencies',
    'fn_audit_invalid_serial_records',
    'fn_audit_unbacked_aggregate_stock',
    'fn_audit_complete_strict_serial_state',
    'rpc_cleanup_invalid_serials_with_backup',
    'rpc_rollback_strict_serial_cleanup',
    'p_confirm',
    'service_role',
    'fn_compute_ledger_closing',
    'fn_compute_legacy_item_closing',
    'fn_audit_unbacked_vehicle_colours',
    'fn_normalize_vehicle_colour',
    'fn_has_sync_tombstones_metadata_col',
    'is_canonical_latest',
    'cleanupBatchId',
    'tombstonesRemoved',
    'in_transit',
    'transferred',
    'pg_roles',
    'postgres',
    'make_date',
  ]) {
    assert.ok(noComments.includes(requiredToken), `Missing required token: ${requiredToken}`);
  }

  // Must NEVER regress to deleting valid PKs solely for missing redundant payload serialNo
  assert.doesNotMatch(noComments, /missing_payload_serialNo/i);

  // Must NEVER regress to NULLIF(..., 0) dropping explicit zero closing values
  assert.doesNotMatch(noComments, /NULLIF\s*\(\s*public\.fn_safe_numeric\([^)]*'closing'/i);

  // Must NEVER use unguarded bare role grants that fail if a role is absent
  assert.doesNotMatch(noComments, /^GRANT\s+ALL\s+ON\s+TABLE\s+public\.invalid_serial_cleanup_backup\s+TO\s+service_role;/im);

  // Must NEVER reference Neon
  assert.doesNotMatch(sql, /\bneon\b/i);
});

test('Outward serial search matches last 3 digits, ranks suffix matches first, and resolves partial queries even without active typing state', () => {
  const leadAcidSerials: BatterySerialItem[] = [
    makeSerial('LAB-105-900', { modelId: 'lead_acid', modelName: 'Lead Acid Battery', groupNo: 'Group 1' }),
    makeSerial('LAB-2026-00105', { modelId: 'lead_acid', modelName: 'Lead Acid Battery', groupNo: 'Group 2' }),
    makeSerial('LAB-2026-01105', { modelId: 'lead_acid', modelName: 'Lead Acid Battery', groupNo: 'Group 3' }),
    makeSerial('LAB-2026-00106', { modelId: 'lead_acid', modelName: 'Lead Acid Battery', groupNo: 'Group 2' }),
  ];
  const exactSet = new Set(leadAcidSerials.map((s) => s.serialNo.toUpperCase()));
  const isExact = (t: string) => exactSet.has(t.trim().toUpperCase());

  // Entering only the last 3 digits matches all serials containing those digits (even when typing state is false)
  const query = resolveActiveOutSearchQuery('105', false, isExact);
  assert.equal(query, '105');

  const matches = filterAndSortOutSerialMatches(leadAcidSerials, query);
  assert.deepEqual(
    matches.map((m) => m.serialNo),
    ['LAB-2026-00105', 'LAB-2026-01105', 'LAB-105-900']
  );

  // Suffix matches rank ahead of mid-string matches
  assert.equal(matches[0].serialNo, 'LAB-2026-00105');
  assert.equal(matches[1].serialNo, 'LAB-2026-01105');
  assert.equal(matches[2].serialNo, 'LAB-105-900');

  // Comma-separated previous full serial + new last-3-digit query works seamlessly
  assert.equal(resolveActiveOutSearchQuery('LAB-2026-00106, 105', false, isExact), '105');

  // Trailing comma after partial token keeps partial query active
  assert.equal(extractActiveOutSearchToken('105,', isExact), '105');

  // Exact full serial without active typing clears search filter so Lead Acid group chips stay visible
  assert.equal(resolveActiveOutSearchQuery('LAB-2026-00105', false, isExact), '');

  // Compact digit match ignoring hyphens also works
  assert.equal(matchesSerialSearchQuery(leadAcidSerials[1], '600105'), true);
});

test('Lead Acid lot resolver surfaces all 5 batteries in the lot from any searched or selected serial and toggles whole lot cleanly', () => {
  const lot1 = ['LAB-101', 'LAB-102', 'LAB-103', 'LAB-104', 'LAB-105'].map((sn) =>
    makeSerial(sn, { modelId: 'lead_acid', modelName: 'Lead Acid Battery', groupNo: 'GRP-LEAD-01' })
  );
  const lot2 = ['LAB-201', 'LAB-202', 'LAB-203', 'LAB-204', 'LAB-205'].map((sn) =>
    makeSerial(sn, { modelId: 'lead_acid', modelName: 'Lead Acid Battery', groupNo: 'GRP-LEAD-02' })
  );
  const allInStock = [...lot1, ...lot2];
  const exactSet = new Set(allInStock.map((s) => s.serialNo.toUpperCase()));
  const isExact = (t: string) => exactSet.has(t.trim().toUpperCase());

  // 1) Searching last 3 digits "103" resolves GRP-LEAD-01 (all 5 serials)
  const searchMatches = filterAndSortOutSerialMatches(allInStock, '103');
  const lotsFromSearch = resolveMatchedLeadAcidLots(allInStock, [], searchMatches, '103');
  assert.equal(lotsFromSearch.length, 1);
  assert.equal(lotsFromSearch[0].groupNo, 'GRP-LEAD-01');
  assert.deepEqual(
    lotsFromSearch[0].items.map((i) => i.serialNo),
    ['LAB-101', 'LAB-102', 'LAB-103', 'LAB-104', 'LAB-105']
  );
  assert.equal(lotsFromSearch[0].allPicked, false);

  // 2) Selecting the matched serial "LAB-103" keeps GRP-LEAD-01 visible with 1/5 picked
  const lotsAfterClick = resolveMatchedLeadAcidLots(allInStock, ['LAB-103'], [], '');
  assert.equal(lotsAfterClick.length, 1);
  assert.equal(lotsAfterClick[0].pickedCount, 1);
  assert.equal(lotsAfterClick[0].allPicked, false);

  // 3) Clicking "Select Whole Lot (5)" while partial "103" or picked "LAB-201, 103" is in input selects all 5 without losing prior lot selections
  const selectedAll = applyLotSelectionToSerialRaw(
    'LAB-201, 103',
    lotsFromSearch[0].items.map((i) => i.serialNo),
    'select_all',
    isExact
  );
  assert.deepEqual(selectedAll, ['LAB-201', 'LAB-101', 'LAB-102', 'LAB-103', 'LAB-104', 'LAB-105']);

  const lotsAllPicked = resolveMatchedLeadAcidLots(allInStock, selectedAll, [], '');
  const grp1 = lotsAllPicked.find((l) => l.groupNo === 'GRP-LEAD-01');
  assert.ok(grp1);
  assert.equal(grp1.pickedCount, 5);
  assert.equal(grp1.allPicked, true);

  // 4) Removing lot deselects only GRP-LEAD-01 while preserving LAB-201
  const afterRemove = applyLotSelectionToSerialRaw(
    selectedAll.join(', '),
    grp1.items.map((i) => i.serialNo),
    'deselect_all',
    isExact
  );
  assert.deepEqual(afterRemove, ['LAB-201']);
});

test('Lead Acid lot resolver infers 5-battery lots from consecutive +1 serials and same-batch inward records when groupNo is missing', () => {
  const ungroupedRun = [
    'LAB-101',
    'LAB-102',
    'LAB-103',
    'LAB-104',
    'LAB-105',
    'LAB-106',
    'LAB-107',
    'LAB-108',
    'LAB-109',
    'LAB-110',
  ].map((sn) =>
    makeSerial(sn, { modelId: 'lead_acid_battery', modelName: 'Lead Acid Battery' })
  );
  const nonConsecutiveSameLot = ['BCX-A', 'BCX-B', 'BCX-C', 'BCX-D', 'BCX-E'].map((sn) =>
    makeSerial(sn, {
      modelId: 'lead_acid_battery',
      modelName: 'Lead Acid Battery',
      containerLotNo: 'CONT-77',
      inwardDate: '2026-12-30',
    })
  );
  const all = [...ungroupedRun, ...nonConsecutiveSameLot];

  // Searching or selecting LAB-108 yields its 5-battery set [LAB-106..LAB-110]
  const matches = filterAndSortOutSerialMatches(all, '108');
  const lotsFromSearch = resolveMatchedLeadAcidLots(all, [], matches, '108');
  assert.equal(lotsFromSearch.length, 1);
  assert.deepEqual(
    lotsFromSearch[0].items.map((i) => i.serialNo),
    ['LAB-106', 'LAB-107', 'LAB-108', 'LAB-109', 'LAB-110']
  );

  const lotsFromPicked = resolveMatchedLeadAcidLots(all, ['LAB-108'], [], '');
  assert.equal(lotsFromPicked.length, 1);
  assert.equal(lotsFromPicked[0].pickedCount, 1);
  assert.deepEqual(
    lotsFromPicked[0].items.map((i) => i.serialNo),
    ['LAB-106', 'LAB-107', 'LAB-108', 'LAB-109', 'LAB-110']
  );

  // Non-consecutive serials in same containerLotNo + inwardDate also form a 5-battery lot
  const lotsNonConsec = resolveMatchedLeadAcidLots(all, ['BCX-C'], [], '');
  assert.equal(lotsNonConsec.length, 1);
  assert.deepEqual(
    lotsNonConsec[0].items.map((i) => i.serialNo),
    ['BCX-A', 'BCX-B', 'BCX-C', 'BCX-D', 'BCX-E']
  );
});



