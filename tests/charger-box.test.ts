import test from 'node:test';
import assert from 'node:assert/strict';
import {
  __setDbAdaptersForTesting,
  bulkInwardChargerExcel,
  createAndInwardChargerBox,
  discardBranchTransfers,
  getChargerBoxSummaries,
  getIncrementalSyncDelta,
  outwardChargerBox,
  receiveBranchTransfers,
  saveChargerSerialWithStatus,
  validateChargerBoxSerials,
} from '../server/db.ts';
import { CHARGER_BOX_CAPACITY, DEFAULT_BRANCH_ID } from '../src/types/stock.ts';
import {
  detectChargerExcelHeaderRow,
  parseChargerExcelColumns,
  partitionColumnGroupsIntoBoxes,
} from '../src/utils/chargerBox.ts';

interface MetaRow {
  key: string;
  data: any;
  updated_at: string;
}

function makeSerials(prefix: string, count: number, start = 1): string[] {
  return Array.from({ length: count }, (_, i) => `${prefix}${String(start + i).padStart(3, '0')}`);
}

function createIsolatedChargerMockPool() {
  const metadata = new Map<string, MetaRow>();
  const records = new Map<string, { date: string; data: any; updated_at: string }>();
  const serials = new Map<string, { serial_no: string; data: any; updated_at: string }>();
  const auditLogs: any[] = [];
  let seqMs = Date.parse('2026-12-20T10:00:00.000Z');
  const nextIso = () => {
    seqMs += 10;
    return new Date(seqMs).toISOString();
  };

  let txLock = Promise.resolve();

  const execQuery = async (
    targetMeta: Map<string, MetaRow>,
    sql: string,
    params: any[] = []
  ) => {
    const q = sql.replace(/\s+/g, ' ').trim();

    if (q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK' || q.includes('pg_advisory_xact_lock')) {
      return { rows: [], rowCount: 0 };
    }

    if (q.includes('INSERT INTO audit_logs')) {
      auditLogs.push(params);
      return { rows: [], rowCount: 1 };
    }

    if (q.includes('FROM battery_metadata') && q.includes('WHERE key = ANY(')) {
      const keys: string[] = Array.isArray(params[0]) ? params[0] : [];
      const rows = keys
        .filter((k) => targetMeta.has(k))
        .map((k) => {
          const r = targetMeta.get(k)!;
          return { key: r.key, data: structuredClone(r.data), updated_at: r.updated_at };
        });
      return { rows, rowCount: rows.length };
    }

    if (q.includes('FROM battery_metadata') && q.includes('WHERE key = $1')) {
      const key = String(params[0] || '');
      const r = targetMeta.get(key);
      if (!r) return { rows: [], rowCount: 0 };
      return {
        rows: [{ key: r.key, data: structuredClone(r.data), updated_at: r.updated_at }],
        rowCount: 1,
      };
    }

    const literalKeyMatch = q.match(/FROM battery_metadata WHERE key = '([^']+)'/);
    if (literalKeyMatch) {
      const key = literalKeyMatch[1];
      const r = targetMeta.get(key);
      if (!r) return { rows: [], rowCount: 0 };
      return {
        rows: [{ key: r.key, data: structuredClone(r.data), updated_at: r.updated_at }],
        rowCount: 1,
      };
    }

    if (q.includes('FROM battery_metadata') && q.includes('WHERE (updated_at, key::text) >')) {
      const [ts, key, limit] = params;
      const excluded = new Set([
        'admin_credentials',
        'branch_credentials',
        'session_signing_secrets',
        'backup_meta',
        'sync_tombstones',
      ]);
      const rows = Array.from(targetMeta.values())
        .filter((m) => !excluded.has(m.key))
        .filter((m) => {
          const pm = Date.parse(m.updated_at);
          const pt = Date.parse(String(ts));
          return pm > pt || (pm === pt && m.key > String(key));
        })
        .sort((a, b) => Date.parse(a.updated_at) - Date.parse(b.updated_at) || a.key.localeCompare(b.key))
        .slice(0, Number(limit || 200))
        .map((m) => ({ key: m.key, data: structuredClone(m.data), updated_at: m.updated_at, cursor_ts: m.updated_at }));
      return { rows, rowCount: rows.length };
    }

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

    if (q.includes('UPDATE battery_metadata') && q.includes('WHERE key = $1')) {
      const key = String(params[0]);
      const rawData = params[1];
      const nextParsed = typeof rawData === 'string' ? JSON.parse(rawData) : structuredClone(rawData);
      const cur = targetMeta.get(key);
      if (!cur) return { rows: [], rowCount: 0 };
      if (q.includes('IS NOT DISTINCT FROM $3')) {
        const expParsed = typeof params[2] === 'string' ? JSON.parse(params[2]) : params[2];
        if (canonicalJson(cur.data) !== canonicalJson(expParsed)) {
          return { rows: [], rowCount: 0 };
        }
      }
      targetMeta.set(key, { key, data: nextParsed, updated_at: nextIso() });
      return { rows: [{ key }], rowCount: 1 };
    }

    if (q.includes('INSERT INTO battery_metadata')) {
      const key = String(params[0]);
      const rawData = params[1];
      const parsed = typeof rawData === 'string' ? JSON.parse(rawData) : structuredClone(rawData);
      if (q.includes('DO NOTHING') && targetMeta.has(key)) {
        return { rows: [], rowCount: 0 };
      }
      targetMeta.set(key, { key, data: parsed, updated_at: nextIso() });
      return { rows: [{ key }], rowCount: 1 };
    }

    if (q.includes('FROM stock_records') && q.includes('WHERE (updated_at, date::text) >')) {
      const [ts, key, limit] = params;
      const rows = Array.from(records.values())
        .filter((r) => Date.parse(r.updated_at) > Date.parse(String(ts)) || (Date.parse(r.updated_at) === Date.parse(String(ts)) && r.date > String(key)))
        .slice(0, Number(limit || 200))
        .map((r) => ({ ...r, cursor_ts: r.updated_at }));
      return { rows, rowCount: rows.length };
    }

    if (q.includes('FROM battery_serials') && q.includes('WHERE (updated_at, serial_no::text) >')) {
      const [ts, key, limit] = params;
      const rows = Array.from(serials.values())
        .filter((s) => Date.parse(s.updated_at) > Date.parse(String(ts)) || (Date.parse(s.updated_at) === Date.parse(String(ts)) && s.serial_no > String(key)))
        .slice(0, Number(limit || 200))
        .map((s) => ({ ...s, cursor_ts: s.updated_at }));
      return { rows, rowCount: rows.length };
    }

    if (q.includes('FROM sync_tombstones')) {
      return { rows: [], rowCount: 0 };
    }

    return { rows: [], rowCount: 0 };
  };

  const pool = {
    async query(sql: string, params: any[] = []) {
      return execQuery(metadata, sql, params);
    },
    async connect() {
      let releaseLock!: () => void;
      let workingMeta: Map<string, MetaRow> | null = null;
      let inTx = false;
      return {
        async query(sql: string, params: any[] = []) {
          const q = sql.replace(/\s+/g, ' ').trim();
          if (q === 'BEGIN') {
            let resolveNext!: () => void;
            const prev = txLock;
            txLock = new Promise<void>((res) => {
              resolveNext = res;
            });
            await prev;
            releaseLock = resolveNext;
            workingMeta = new Map(
              Array.from(metadata.entries()).map(([k, v]) => [k, structuredClone(v)])
            );
            inTx = true;
            return { rows: [], rowCount: 0 };
          }
          if (q === 'COMMIT') {
            if (inTx && workingMeta) {
              metadata.clear();
              workingMeta.forEach((v, k) => metadata.set(k, v));
            }
            inTx = false;
            workingMeta = null;
            releaseLock?.();
            return { rows: [], rowCount: 0 };
          }
          if (q === 'ROLLBACK') {
            inTx = false;
            workingMeta = null;
            releaseLock?.();
            return { rows: [], rowCount: 0 };
          }
          return execQuery(inTx && workingMeta ? workingMeta : metadata, sql, params);
        },
        release() {
          if (inTx) {
            inTx = false;
            workingMeta = null;
            releaseLock?.();
          }
        },
      };
    },
  };

  // Seed default charger columns
  metadata.set('charger_columns', {
    key: 'charger_columns',
    data: [{ id: 'chg_48v', name: '48V Standard Charger' }],
    updated_at: nextIso(),
  });

  return { pool, metadata, auditLogs };
}

function setup() {
  const ctx = createIsolatedChargerMockPool();
  __setDbAdaptersForTesting({
    isPostgresConnected: true,
    pgPool: ctx.pool as any,
    supabaseClient: null,
    isSupabaseReady: false,
  });
  return ctx;
}

const teardown = () => {
  __setDbAdaptersForTesting({
    isPostgresConnected: false,
    pgPool: null,
    supabaseClient: null,
    isSupabaseReady: false,
  });
};

test('1-3: Create box of 30, reject <30, reject duplicates', async () => {
  setup();
  try {
    // 2. Reject < 30
    await assert.rejects(
      () =>
        createAndInwardChargerBox(
          {
            boxCode: 'VOLMO-CH-BOX-SHORT',
            modelId: 'chg_48v',
            modelName: '48V Standard Charger',
            branchId: DEFAULT_BRANCH_ID,
            serialNos: makeSerials('SHORT-', 29),
            inwardDate: '20/12/2026',
          },
          'master'
        ),
      /exactly 30/i
    );

    // 3. Reject duplicates inside box
    const dupList = makeSerials('DUP-', 29);
    dupList.push('DUP-001');
    await assert.rejects(
      () =>
        createAndInwardChargerBox(
          {
            boxCode: 'VOLMO-CH-BOX-DUP',
            modelId: 'chg_48v',
            modelName: '48V Standard Charger',
            branchId: DEFAULT_BRANCH_ID,
            serialNos: dupList,
            inwardDate: '20/12/2026',
          },
          'master'
        ),
      /duplicate|issue|valid/i
    );

    // 1. Create valid box of 30 with explicit user-entered boxCode
    const created = await createAndInwardChargerBox(
      {
        boxCode: 'VOLMO-CH-BOX-001',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('BOXA-', 30),
        supplier: 'Volmo Supplier',
        referenceNo: 'INV-101',
        inwardDate: '20/12/2026',
      },
      'master'
    );
    assert.equal(created.box.capacity, CHARGER_BOX_CAPACITY);
    assert.equal(created.box.serialNos.length, 30);
    assert.equal(created.summary.status, 'full');
    assert.equal(created.summary.availableCount, 30);
    assert.equal(created.updatedLedger.inStock.chg_48v, 30);
    assert.equal(created.box.boxCode, 'VOLMO-CH-BOX-001');
  } finally {
    teardown();
  }
});

test('4-8: Excel inward 30 (1 box), 60 (2 boxes), 75 (2 boxes + 15 loose), duplicates, existing', async () => {
  setup();
  try {
    // 4. 30 serials -> 1 box + 0 loose
    const r30 = await bulkInwardChargerExcel(
      {
        serialNos: makeSerials('EX30-', 30),
        boxCodes: ['EX-BOX-30'],
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        inwardDate: '20/12/2026',
        autoCreateBoxes: true,
      },
      'master'
    );
    assert.equal(r30.createdBoxes.length, 1);
    assert.equal(r30.createdBoxes[0].boxCode, 'EX-BOX-30');
    assert.equal(r30.looseSerials.length, 0);
    assert.equal(r30.totalInwarded, 30);

    // 5. 60 serials -> 2 boxes + 0 loose
    const r60 = await bulkInwardChargerExcel(
      {
        serialNos: makeSerials('EX60-', 60),
        boxCodes: ['EX-BOX-60A', 'EX-BOX-60B'],
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        inwardDate: '20/12/2026',
        autoCreateBoxes: true,
      },
      'master'
    );
    assert.equal(r60.createdBoxes.length, 2);
    assert.equal(r60.createdBoxes[0].boxCode, 'EX-BOX-60A');
    assert.equal(r60.createdBoxes[1].boxCode, 'EX-BOX-60B');
    assert.equal(r60.looseSerials.length, 0);
    assert.equal(r60.totalInwarded, 60);

    // 6. 75 serials -> 2 boxes + 15 loose
    const r75 = await bulkInwardChargerExcel(
      {
        serialNos: makeSerials('EX75-', 75),
        boxCodes: ['EX-BOX-75A', 'EX-BOX-75B'],
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        inwardDate: '20/12/2026',
        autoCreateBoxes: true,
      },
      'master'
    );
    assert.equal(r75.createdBoxes.length, 2);
    assert.equal(r75.createdBoxes[0].boxCode, 'EX-BOX-75A');
    assert.equal(r75.createdBoxes[1].boxCode, 'EX-BOX-75B');
    assert.equal(r75.looseSerials.length, 15);
    assert.equal(r75.totalInwarded, 75);

    // 7. Validation detects duplicates inside Excel file
    const vDup = await validateChargerBoxSerials({
      serials: ['EXDUP-001', 'EXDUP-002', 'exdup-001', ''],
      branchId: DEFAULT_BRANCH_ID,
      autoCreateBoxes: true,
    });
    assert.equal(vDup.duplicateInFile.length, 1);
    assert.equal(vDup.blankOrInvalid.length, 1);
    assert.equal(vDup.validSerials.length, 2);

    // 8. Validation detects serials already existing in DB / boxes
    const vExist = await validateChargerBoxSerials({
      serials: ['EX30-001', 'EX75-075', 'NEW-999'],
      branchId: DEFAULT_BRANCH_ID,
      autoCreateBoxes: true,
    });
    assert.equal(vExist.existingInDb.length, 2);
    assert.equal(vExist.validSerials.length, 1);
    assert.equal(vExist.validSerials[0], 'NEW-999');

    // Server also blocks direct submission containing existing serial
    await assert.rejects(
      () =>
        bulkInwardChargerExcel(
          {
            serialNos: ['EX30-001', 'FRESH-001'],
            modelId: 'chg_48v',
            modelName: '48V Standard Charger',
            branchId: DEFAULT_BRANCH_ID,
            inwardDate: '20/12/2026',
            autoCreateBoxes: true,
          },
          'master'
        ),
      /already|issue|valid/i
    );
  } finally {
    teardown();
  }
});

test('9-11: Complete box outward, individual charger outward from box, partial box status & guard', async () => {
  setup();
  try {
    const box1 = await createAndInwardChargerBox(
      {
        boxCode: 'VOLMO-OUT-001',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('OUT1-', 30),
        inwardDate: '20/12/2026',
      },
      'master'
    );

    // 9. Complete box outward (dispatch) removes emptied box from active inventory
    const dispatched = await outwardChargerBox(
      {
        boxId: box1.box.id,
        sourceBranchId: DEFAULT_BRANCH_ID,
        mode: 'dispatch',
        purpose: 'Dealer Sale',
        partner: 'Test Dealer',
        date: '20/12/2026',
      },
      'master'
    );
    assert.equal(dispatched.summary.status, 'empty');
    assert.equal(dispatched.summary.availableCount, 0);
    assert.equal(dispatched.summary.dispatchedCount, 30);
    assert.equal(dispatched.boxes[box1.box.id], undefined);
    assert.equal(
      (await getChargerBoxSummaries()).boxes.some((b) => b.id === box1.box.id),
      false
    );

    // 10 & 11. Individual outward from a full box turns it PARTIAL (29/30) and blocks full-box outward
    const box2 = await createAndInwardChargerBox(
      {
        boxCode: 'VOLMO-PART-002',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('PART-', 30),
        inwardDate: '20/12/2026',
      },
      'master'
    );
    await saveChargerSerialWithStatus(
      {
        serialNo: 'PART-005',
        status: 'dispatched',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        inwardDate: '20/12/2026',
        outwardDate: '20/12/2026',
        outwardPartner: 'Walk-in Customer',
        outwardCause: 'Single charger sale',
        history: [],
      },
      'master'
    );

    const summaries = await getChargerBoxSummaries();
    const afterSingle = summaries.boxes.find((b) => b.id === box2.box.id)!;
    assert.equal(afterSingle.status, 'partial');
    assert.equal(afterSingle.availableCount, 29);
    assert.equal(afterSingle.dispatchedCount, 1);

    await assert.rejects(
      () =>
        outwardChargerBox(
          {
            boxId: box2.box.id,
            sourceBranchId: DEFAULT_BRANCH_ID,
            mode: 'dispatch',
            purpose: 'Should Fail',
            date: '20/12/2026',
          },
          'master'
        ),
      /29\/30|FULL/i
    );
  } finally {
    teardown();
  }
});

test('12-14: Full box branch transfer, destination acceptance (blocks partial), rejection & atomic rollback', async () => {
  setup();
  try {
    // Box A: transfer & ACCEPT
    const boxA = await createAndInwardChargerBox(
      {
        boxCode: 'VOLMO-TRF-A',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('TRFA-', 30),
        inwardDate: '20/12/2026',
      },
      'master'
    );
    const outA = await outwardChargerBox(
      {
        boxId: boxA.box.id,
        sourceBranchId: DEFAULT_BRANCH_ID,
        mode: 'transfer',
        destinationBranchId: 'morar',
        date: '20/12/2026',
      },
      'master'
    );
    assert.equal(outA.summary.status, 'in_transit');
    assert.ok(outA.createdTransfer);
    assert.equal(outA.createdTransfer!.isFullBoxTransfer, true);
    assert.equal(outA.createdTransfer!.items[0].serialNos?.length, 30);

    // Block partial receipt (only 10 serials)
    await assert.rejects(
      () =>
        receiveBranchTransfers(
          [{ transferId: outA.createdTransfer!.id, itemIds: [outA.createdTransfer!.items[0].id] }],
          'Morar Battery Factory',
          'morar',
          [
            {
              transferId: outA.createdTransfer!.id,
              itemId: outA.createdTransfer!.items[0].id,
              quantity: 10,
              serialNos: makeSerials('TRFA-', 10),
            },
          ]
        ),
      /partial|30|full/i
    );

    // 13. Full acceptance moves all 30 atomically to destination
    const rcvA = await receiveBranchTransfers(
      [{ transferId: outA.createdTransfer!.id, itemIds: [outA.createdTransfer!.items[0].id] }],
      'Morar Battery Factory',
      'morar',
      undefined,
      { receivingDate: '20/12/2026' }
    );
    assert.equal(rcvA.boxTransferHandledServerSide, true);
    const afterRcvSummary = (await getChargerBoxSummaries()).boxes.find((b) => b.id === boxA.box.id)!;
    assert.equal(afterRcvSummary.branchId, 'morar');
    assert.equal(afterRcvSummary.status, 'full');
    assert.equal(afterRcvSummary.availableCount, 30);

    // Box B: transfer & REJECT -> atomic rollback to source branch
    const boxB = await createAndInwardChargerBox(
      {
        boxCode: 'VOLMO-TRF-B',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('TRFB-', 30),
        inwardDate: '20/12/2026',
      },
      'master'
    );
    const outB = await outwardChargerBox(
      {
        boxId: boxB.box.id,
        sourceBranchId: DEFAULT_BRANCH_ID,
        mode: 'transfer',
        destinationBranchId: 'morar',
        date: '20/12/2026',
      },
      'master'
    );
    assert.equal(outB.summary.status, 'in_transit');

    const rejB = await discardBranchTransfers(
      [{ transferId: outB.createdTransfer!.id, itemIds: [outB.createdTransfer!.items[0].id] }],
      'Morar Battery Factory',
      'Wrong box sent',
      'morar'
    );
    assert.equal(rejB.boxTransferRejectedServerSide, true);
    const afterRejSummary = (await getChargerBoxSummaries()).boxes.find((b) => b.id === boxB.box.id)!;
    assert.equal(afterRejSummary.branchId, DEFAULT_BRANCH_ID);
    assert.equal(afterRejSummary.status, 'full');
    assert.equal(afterRejSummary.availableCount, 30);
  } finally {
    teardown();
  }
});

test('15-17: Concurrent outward race returns 409, delta sync includes box state, loose chargers remain compatible', async () => {
  setup();
  try {
    const box = await createAndInwardChargerBox(
      {
        boxCode: 'VOLMO-RACE-001',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('RACE-', 30),
        inwardDate: '20/12/2026',
      },
      'master'
    );

    // 15. Simultaneous outward attempts -> exactly 1 succeeds, 1 fails with 409
    const results = await Promise.allSettled([
      outwardChargerBox(
        {
          boxId: box.box.id,
          sourceBranchId: DEFAULT_BRANCH_ID,
          mode: 'transfer',
          destinationBranchId: 'morar',
          date: '20/12/2026',
        },
        'master'
      ),
      outwardChargerBox(
        {
          boxId: box.box.id,
          sourceBranchId: DEFAULT_BRANCH_ID,
          mode: 'dispatch',
          purpose: 'Duplicate attempt',
          date: '20/12/2026',
        },
        'master'
      ),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal((rejected[0].reason as any)?.statusCode, 409);

    // 16. Incremental delta sync returns chargerBoxes + chargerBoxTransactions + transfers
    const delta = await getIncrementalSyncDelta({
      since: '2026-12-20T09:00:00.000Z',
      allowedBranchIds: [DEFAULT_BRANCH_ID, 'morar'],
      allowedCategories: ['charger'],
      isMaster: true,
    });
    assert.ok(delta.chargerBoxes && Object.keys(delta.chargerBoxes).length >= 1);
    assert.ok(Array.isArray(delta.chargerBoxTransactions) && delta.chargerBoxTransactions.length >= 2);
    assert.ok(Array.isArray(delta.transfers));

    // 17. Existing loose charger inward/outward compatibility unaffected
    await saveChargerSerialWithStatus(
      {
        serialNo: 'LOOSE-001',
        status: 'in_stock',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        inwardDate: '20/12/2026',
        history: [],
      },
      'master'
    );
    const looseSummaries = await getChargerBoxSummaries();
    assert.ok(looseSummaries.looseChargerSerials.some((s) => s.serialNo === 'LOOSE-001'));
    await saveChargerSerialWithStatus(
      {
        serialNo: 'LOOSE-001',
        status: 'dispatched',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        inwardDate: '20/12/2026',
        outwardDate: '20/12/2026',
        outwardPartner: 'Loose Sale',
        history: [],
      },
      'master'
    );
    const afterLooseOut = await getChargerBoxSummaries();
    assert.equal(
      afterLooseOut.looseChargerSerials.find((s) => s.serialNo === 'LOOSE-001')?.status,
      'dispatched'
    );
  } finally {
    teardown();
  }
});

test('18: Column-wise charger Excel parsing (Row 1 = box name, Row 2+ = serials, Col 1 -> Col 2 -> ..., <30 = loose)', async () => {
  const col1Serials = makeSerials('C1-', 30);
  const col2Serials = makeSerials('C2-', 30);
  const col3Serials = makeSerials('C3-', 12);

  // Build Excel matrix with Row 1 box names, an empty column (D), and shorter last column
  const maxSerialRows = Math.max(col1Serials.length, col2Serials.length, col3Serials.length);
  const matrix: unknown[][] = [['BOX-ALPHA', 'BOX-BETA', 'BOX-TAIL', '']];
  for (let i = 0; i < maxSerialRows; i += 1) {
    matrix.push([
      col1Serials[i] ?? '',
      col2Serials[i] ?? '',
      col3Serials[i] ?? '',
      '',
    ]);
  }
  // Trailing completely empty row
  matrix.push(['', '', '', '']);

  const parsedCols = parseChargerExcelColumns(matrix);
  assert.equal(parsedCols.length, 3);
  assert.equal(parsedCols[0].colLabel, 'A');
  assert.equal(parsedCols[0].boxName, 'BOX-ALPHA');
  assert.equal(parsedCols[0].serialRows.length, 30);
  assert.equal(parsedCols[0].serialRows[0].rowNumber, 2);
  assert.equal(parsedCols[0].serialRows[0].value, 'C1-001');
  assert.equal(parsedCols[0].serialRows[29].rowNumber, 31);
  assert.equal(parsedCols[0].serialRows[29].value, 'C1-030');

  assert.equal(parsedCols[1].colLabel, 'B');
  assert.equal(parsedCols[1].boxName, 'BOX-BETA');
  assert.equal(parsedCols[1].serialRows.length, 30);

  assert.equal(parsedCols[2].colLabel, 'C');
  assert.equal(parsedCols[2].boxName, 'BOX-TAIL');
  assert.equal(parsedCols[2].serialRows.length, 12);

  // Flattened order is strictly Column 1, then Column 2, then Column 3 (excluding Row 1 headers)
  const flattened = parsedCols.flatMap((c) => c.serialRows.map((r) => String(r.value)));
  assert.deepEqual(flattened, [...col1Serials, ...col2Serials, ...col3Serials]);
  assert.equal(flattened.includes('BOX-ALPHA'), false);
  assert.equal(flattened.includes('BOX-BETA'), false);
  assert.equal(flattened.includes('BOX-TAIL'), false);

  // Partitioning: 2 full boxes preserving names + 12 loose from last column (<30)
  const groups = parsedCols.map((c) => ({
    boxName: c.boxName,
    serialNos: c.serialRows.map((r) => String(r.value)),
  }));
  const part = partitionColumnGroupsIntoBoxes(groups, true, CHARGER_BOX_CAPACITY);
  assert.equal(part.boxChunks.length, 2);
  assert.equal(part.boxChunks[0].boxName, 'BOX-ALPHA');
  assert.equal(part.boxChunks[0].serialNos.length, 30);
  assert.equal(part.boxChunks[1].boxName, 'BOX-BETA');
  assert.equal(part.boxChunks[1].serialNos.length, 30);
  assert.deepEqual(part.looseSerials, col3Serials);

  // Single column with <30 serials -> 0 boxes, all loose
  const singleShort = partitionColumnGroupsIntoBoxes(
    [{ boxName: 'ONLY-SHORT', serialNos: makeSerials('S-', 18) }],
    true,
    CHARGER_BOX_CAPACITY
  );
  assert.equal(singleShort.boxChunks.length, 0);
  assert.equal(singleShort.looseSerials.length, 18);

  // Last column with exactly 30 serials -> becomes a full box, 0 loose
  const lastExact30 = partitionColumnGroupsIntoBoxes(
    [
      { boxName: 'FIRST', serialNos: makeSerials('F-', 30) },
      { boxName: 'LAST-FULL', serialNos: makeSerials('L-', 30) },
    ],
    true,
    CHARGER_BOX_CAPACITY
  );
  assert.equal(lastExact30.boxChunks.length, 2);
  assert.equal(lastExact30.boxChunks[1].boxName, 'LAST-FULL');
  assert.equal(lastExact30.looseSerials.length, 0);

  // Backend bulkInwardChargerExcel with boxGroups preserves names, unique boxCodes, and loose routing
  setup();
  try {
    const res = await bulkInwardChargerExcel(
      {
        boxGroups: groups,
        boxCodes: ['VOLMO-CH-BOX-001', 'VOLMO-CH-BOX-002'],
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        inwardDate: '20/12/2026',
        autoCreateBoxes: true,
      },
      'master'
    );
    assert.equal(res.totalInwarded, 72);
    assert.equal(res.createdBoxes.length, 2);
    assert.equal(res.createdBoxes[0].boxCode, 'VOLMO-CH-BOX-001');
    assert.equal(res.createdBoxes[0].boxName, 'BOX-ALPHA');
    assert.equal(res.createdBoxes[0].serialNos.length, 30);
    assert.equal(res.createdBoxes[1].boxCode, 'VOLMO-CH-BOX-002');
    assert.equal(res.createdBoxes[1].boxName, 'BOX-BETA');
    assert.equal(res.createdBoxes[1].serialNos.length, 30);
    assert.deepEqual(res.looseSerials, col3Serials);
    assert.equal(res.updatedLedger.inStock.chg_48v, 72);

    // Boxed serials carry boxId/boxCode; loose serials do not
    assert.equal(res.serialsMap['C1-001'].boxCode, 'VOLMO-CH-BOX-001');
    assert.equal(res.serialsMap['C2-030'].boxCode, 'VOLMO-CH-BOX-002');
    assert.equal(res.serialsMap['C3-001'].boxId, undefined);
    assert.equal(res.serialsMap['C3-001'].boxCode, undefined);
    assert.equal(res.serialsMap['C3-001'].status, 'in_stock');

    // Cross-column duplicate rejected atomically with column/box reference
    const dupCol2 = makeSerials('D2-', 29);
    dupCol2.push('D1-005');
    await assert.rejects(
      () =>
        bulkInwardChargerExcel(
          {
            boxGroups: [
              { boxName: 'BOX-X', serialNos: makeSerials('D1-', 30) },
              { boxName: 'BOX-Y', serialNos: dupCol2 },
            ],
            boxCodes: ['VOLMO-CH-BOX-DUP-X', 'VOLMO-CH-BOX-DUP-Y'],
            modelId: 'chg_48v',
            modelName: '48V Standard Charger',
            branchId: DEFAULT_BRANCH_ID,
            inwardDate: '20/12/2026',
            autoCreateBoxes: true,
          },
          'master'
        ),
      /Col B \(BOX-Y\).*Duplicate serial "D1-005"/i
    );
  } finally {
    teardown();
  }
});

test('19: Regression — BOX 12 (30) + OPEN CHARGER (22) never loses Row 1 serials (prevents 29/50 bug)', async () => {
  const box12 = [
    'VEPL723F26A0557', 'VEPL723F26A0533', 'VEPL723F26A0450', 'VEPL723F26A0694', 'VEPL723F26A0451',
    'VEPL723F26A0474', 'VEPL723F26A0530', 'VEPL723F26A0531', 'VEPL723F26A0448', 'VEPL723F26A0447',
    'VEPL723F26A0556', 'VEPL723F26A0558', 'VEPL723F26A0671', 'VEPL723F26A0692', 'VEPL723F26A0476',
    'VEPL723F26A0472', 'VEPL723F26A0454', 'VEPL723F26A0532', 'VEPL723F26A0478', 'VEPL723F26A0477',
    'VEPL723F26A0559', 'VEPL723F26A0691', 'VEPL723F26A0696', 'VEPL723F26A0697', 'VEPL723F26A0895',
    'VEPL723F26A0555', 'VEPL723F26A0693', 'VEPL723F26A0453', 'VEPL723F26A0497', 'VEPL723F26A0502',
  ];
  const open = [
    'VEPL723F26A0319', 'VEPL723F26A0339', 'VEPL723F26A0053', 'VEPL723F26A0030', 'VEPL723F26A0039',
    'VEPL723F26A0052', 'VEPL723F26A0025', 'VEPL723F26A0037', 'VEPL723F26A0026', 'VEPL723F26A0008',
    'VEPL723F26A0036', 'VEPL723F26A0038', 'VEPL723F26A0010', 'VEPL723F26A0028', 'VEPL723F26A0020',
    'VEPL723F26A0027', 'VEPL723F26A0019', 'VEPL723F26A0022', 'VEPL723F26A0054', 'VEPL723F26A0032',
    'VEPL723F26A0097', 'VEPL723F26A0004',
  ];

  const makeRows = (prefix: unknown[][]) => {
    const out = [...prefix];
    for (let i = 0; i < box12.length; i += 1) {
      out.push([box12[i], open[i] ?? '']);
    }
    return out;
  };

  // Case A: Standard header row in Row 1 (with zero-width char on a serial)
  const withHeader = makeRows([['BOX 12', 'OPEN CHARGER']]);
  withHeader[1][0] = `${box12[0]}\u200B`;
  assert.equal(detectChargerExcelHeaderRow(withHeader).hasHeaderRow, true);
  const colsA = parseChargerExcelColumns(withHeader);
  assert.equal(colsA.length, 2);
  assert.equal(colsA[0].boxName, 'BOX 12');
  assert.equal(colsA[0].serialRows.length, 30);
  assert.equal(colsA[1].boxName, 'OPEN CHARGER');
  assert.equal(colsA[1].serialRows.length, 22);
  const partA = partitionColumnGroupsIntoBoxes(
    colsA.map((c) => ({ boxName: c.boxName, serialNos: c.serialRows.map((r) => String(r.value)) })),
    true,
    CHARGER_BOX_CAPACITY
  );
  assert.equal(partA.boxChunks.length, 1);
  assert.equal(partA.boxChunks[0].boxName, 'BOX 12');
  assert.equal(partA.boxChunks[0].serialNos.length, 30);
  assert.equal(partA.looseSerials.length, 22);

  // Case B: NO header row — serials start directly in Row 1 (previously gave 29 + 21 = 50 loose!)
  const noHeader = makeRows([]);
  assert.equal(detectChargerExcelHeaderRow(noHeader).hasHeaderRow, false);
  const colsB = parseChargerExcelColumns(noHeader);
  assert.equal(colsB.length, 2);
  assert.equal(colsB[0].serialRows.length, 30);
  assert.equal(colsB[0].serialRows[0].value, 'VEPL723F26A0557');
  assert.equal(colsB[1].serialRows.length, 22);
  assert.equal(colsB[1].serialRows[0].value, 'VEPL723F26A0319');
  const partB = partitionColumnGroupsIntoBoxes(
    colsB.map((c) => ({ boxName: c.boxName, serialNos: c.serialRows.map((r) => String(r.value)) })),
    true,
    CHARGER_BOX_CAPACITY
  );
  assert.equal(partB.boxChunks.length, 1);
  assert.equal(partB.boxChunks[0].serialNos.length, 30);
  assert.equal(partB.looseSerials.length, 22);

  // Case C: Blank Row 1 followed by BOX 12 | OPEN CHARGER in Row 2
  const leadingBlank = makeRows([['', ''], ['BOX 12', 'OPEN CHARGER']]);
  assert.equal(detectChargerExcelHeaderRow(leadingBlank).headerRowIndex, 1);
  const colsC = parseChargerExcelColumns(leadingBlank);
  assert.equal(colsC[0].boxName, 'BOX 12');
  assert.equal(colsC[0].serialRows.length, 30);
  assert.equal(colsC[1].boxName, 'OPEN CHARGER');
  assert.equal(colsC[1].serialRows.length, 22);

  // Case D: Title banner Row 1 followed by BOX 12 | OPEN CHARGER in Row 2
  const titleBanner = makeRows([['CHARGER INWARD SHEET', ''], ['BOX 12', 'OPEN CHARGER']]);
  assert.equal(detectChargerExcelHeaderRow(titleBanner).headerRowIndex, 1);
  const colsD = parseChargerExcelColumns(titleBanner);
  assert.equal(colsD[0].boxName, 'BOX 12');
  assert.equal(colsD[0].serialRows.length, 30);
  assert.equal(colsD[1].boxName, 'OPEN CHARGER');
  assert.equal(colsD[1].serialRows.length, 22);

  // Case E: Explicit bulkInwardChargerExcel stores 1 full box (BOX 12, 30) + 22 loose = 52 total
  setup();
  try {
    const res = await bulkInwardChargerExcel(
      {
        boxGroups: colsA.map((c) => ({
          boxName: c.boxName,
          serialNos: c.serialRows.map((r) => String(r.value)),
        })),
        boxCodes: ['VOLMO-CH-BOX-012'],
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        inwardDate: '29/12/2026',
        autoCreateBoxes: true,
      },
      'master'
    );
    assert.equal(res.createdBoxes.length, 1);
    assert.equal(res.createdBoxes[0].boxCode, 'VOLMO-CH-BOX-012');
    assert.equal(res.createdBoxes[0].boxName, 'BOX 12');
    assert.equal(res.createdBoxes[0].serialNos.length, 30);
    assert.equal(res.looseSerials.length, 22);
    assert.equal(res.totalInwarded, 52);
  } finally {
    teardown();
  }
});
