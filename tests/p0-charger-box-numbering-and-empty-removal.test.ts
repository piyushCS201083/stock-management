import test from 'node:test';
import assert from 'node:assert/strict';
import {
  __setDbAdaptersForTesting,
  bulkInwardChargerExcel,
  createAndInwardChargerBox,
  deleteChargerSerial,
  getAllChargerSerials,
  getChargerBoxes,
  getChargerBoxSummaries,
  getChargerBoxTransactions,
  getIncrementalSyncDelta,
  getNextChargerBoxCode,
  outwardChargerBox,
  saveChargerSerialWithStatus,
} from '../server/db.ts';
import { ChargerBox, DEFAULT_BRANCH_ID } from '../src/types/stock.ts';
import {
  generateNextChargerBoxCode,
  isChargerBoxActive,
  validateChargerBoxCodeInput,
  validateChargerSerialBatch,
  validateUniqueChargerBoxCodes,
} from '../src/utils/chargerBox.ts';

interface MetaRow {
  key: string;
  data: any;
  updated_at: string;
}

interface TombstoneRow {
  id: number;
  entity_type: string;
  entity_key: string;
  branch_id: string | null;
  category: string | null;
  deleted_at: string;
}

function makeSerials(prefix: string, count: number, start = 1): string[] {
  return Array.from({ length: count }, (_, i) => `${prefix}${String(start + i).padStart(4, '0')}`);
}

function createIsolatedMockPgPool() {
  const metadata = new Map<string, MetaRow>();
  const tombstones: TombstoneRow[] = [];
  const auditLogs: any[] = [];
  let nextTombstoneId = 1;
  let seqMs = Date.parse('2026-12-30T10:00:00.000Z');
  const nextIso = () => {
    seqMs += 10;
    return new Date(seqMs).toISOString();
  };

  let txLock = Promise.resolve();
  let rollbacks = 0;

  const execQuery = async (
    targetMeta: Map<string, MetaRow>,
    targetTombstones: TombstoneRow[],
    sql: string,
    params: any[] = []
  ) => {
    const q = sql.replace(/\s+/g, ' ').trim();

    if (
      q === 'BEGIN' ||
      q === 'COMMIT' ||
      q === 'ROLLBACK' ||
      q.startsWith('SAVEPOINT ') ||
      q.startsWith('RELEASE SAVEPOINT ') ||
      q.startsWith('ROLLBACK TO SAVEPOINT ') ||
      q.includes('pg_advisory_xact_lock')
    ) {
      return { rows: [], rowCount: 0 };
    }

    if (q.includes('INSERT INTO audit_logs')) {
      auditLogs.push(params);
      return { rows: [], rowCount: 1 };
    }

    if (q.includes('INSERT INTO sync_tombstones')) {
      const row: TombstoneRow = {
        id: nextTombstoneId++,
        entity_type: String(params[0]),
        entity_key: String(params[1]),
        branch_id: params[2] ? String(params[2]) : null,
        category: params[3] ? String(params[3]) : null,
        deleted_at: nextIso(),
      };
      targetTombstones.push(row);
      return {
        rows: [{ id: row.id, deleted_at: row.deleted_at, cursor_ts: row.deleted_at }],
        rowCount: 1,
      };
    }

    if (q.includes('FROM sync_tombstones')) {
      const sinceRaw = params[0] ? String(params[0]) : '1970-01-01T00:00:00.000Z';
      const sinceMs = Date.parse(sinceRaw) || 0;
      const rows = targetTombstones
        .filter((t) => Date.parse(t.deleted_at) > sinceMs)
        .map((t) => ({ ...t, cursor_ts: t.deleted_at }));
      return { rows, rowCount: rows.length };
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

    if (q.includes('FROM stock_records') || q.includes('FROM battery_records')) {
      return { rows: [], rowCount: 0 };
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

    return { rows: [], rowCount: 0 };
  };

  const pool = {
    async query(sql: string, params: any[] = []) {
      return execQuery(metadata, tombstones, sql, params);
    },
    async connect() {
      let releaseLock: (() => void) | null = null;
      let workingMeta: Map<string, MetaRow> | null = null;
      let workingTombstones: TombstoneRow[] | null = null;
      const savepoints = new Map<
        string,
        { meta: Map<string, MetaRow>; tombstones: TombstoneRow[] }
      >();
      let inTx = false;

      const release = () => {
        if (releaseLock) {
          const fn = releaseLock;
          releaseLock = null;
          fn();
        }
      };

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
            workingTombstones = structuredClone(tombstones);
            savepoints.clear();
            inTx = true;
            return { rows: [], rowCount: 0 };
          }
          if (q.startsWith('SAVEPOINT ')) {
            const name = q.replace('SAVEPOINT ', '').trim();
            if (inTx && workingMeta && workingTombstones) {
              savepoints.set(name, {
                meta: new Map(
                  Array.from(workingMeta.entries()).map(([k, v]) => [k, structuredClone(v)])
                ),
                tombstones: structuredClone(workingTombstones),
              });
            }
            return { rows: [], rowCount: 0 };
          }
          if (q.startsWith('ROLLBACK TO SAVEPOINT ')) {
            const name = q.replace('ROLLBACK TO SAVEPOINT ', '').trim();
            const sp = savepoints.get(name);
            if (inTx && sp) {
              workingMeta = sp.meta;
              workingTombstones = sp.tombstones;
              savepoints.delete(name);
            }
            return { rows: [], rowCount: 0 };
          }
          if (q.startsWith('RELEASE SAVEPOINT ')) {
            const name = q.replace('RELEASE SAVEPOINT ', '').trim();
            savepoints.delete(name);
            return { rows: [], rowCount: 0 };
          }
          if (q === 'COMMIT') {
            if (inTx && workingMeta && workingTombstones) {
              metadata.clear();
              for (const [k, v] of workingMeta.entries()) {
                metadata.set(k, structuredClone(v));
              }
              tombstones.length = 0;
              tombstones.push(...structuredClone(workingTombstones));
            }
            inTx = false;
            workingMeta = null;
            workingTombstones = null;
            savepoints.clear();
            release();
            return { rows: [], rowCount: 0 };
          }
          if (q === 'ROLLBACK') {
            rollbacks += 1;
            inTx = false;
            workingMeta = null;
            workingTombstones = null;
            savepoints.clear();
            release();
            return { rows: [], rowCount: 0 };
          }
          return execQuery(
            inTx && workingMeta ? workingMeta : metadata,
            inTx && workingTombstones ? workingTombstones : tombstones,
            sql,
            params
          );
        },
        release() {
          release();
        },
      };
    },
  };

  return {
    pool,
    metadata,
    tombstones,
    auditLogs,
    getRollbacks: () => rollbacks,
  };
}

function setup() {
  const ctx = createIsolatedMockPgPool();
  __setDbAdaptersForTesting({
    isPostgresConnected: true,
    pgPool: ctx.pool as any,
    supabaseClient: null,
    isSupabaseReady: false,
  });
  return ctx;
}

function teardown() {
  __setDbAdaptersForTesting({
    isPostgresConnected: false,
    pgPool: null,
    supabaseClient: null,
    isSupabaseReady: false,
  });
}

test('Regression 1: Manual inward requires an explicit user-entered physical box number and disables auto-generation', async () => {
  setup();
  try {
    assert.throws(
      () => generateNextChargerBoxCode({}),
      /disabled|explicit|physical/i,
      'generateNextChargerBoxCode must throw instead of inventing box codes'
    );
    assert.equal(await getNextChargerBoxCode(), '', 'getNextChargerBoxCode must return empty string');

    // Blank and whitespace-only box numbers rejected
    for (const invalidCode of ['', '   ', 'AB\nCD']) {
      await assert.rejects(
        () =>
          createAndInwardChargerBox(
            {
              boxCode: invalidCode,
              modelId: 'chg_48v',
              modelName: '48V Standard Charger',
              branchId: DEFAULT_BRANCH_ID,
              serialNos: makeSerials('MAN-', 30),
              inwardDate: '30/12/2026',
            },
            'master'
          ),
        (err: any) => err?.statusCode === 400
      );
    }

    assert.equal(Object.keys(await getChargerBoxes()).length, 0, 'No box must be created on invalid box number');
    assert.equal(Object.keys(await getAllChargerSerials()).length, 0, 'No serials must be saved on invalid box number');

    // Explicit valid user-entered box number normalized and preserved
    const created = await createAndInwardChargerBox(
      {
        boxCode: '  volmo-ch-box-014  ',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('MAN-', 30),
        inwardDate: '30/12/2026',
      },
      'master'
    );
    assert.equal(created.box.boxCode, 'VOLMO-CH-BOX-014');
    assert.equal(created.box.id, 'VOLMO-CH-BOX-014');
    assert.equal((await getAllChargerSerials())['MAN-0001'].boxCode, 'VOLMO-CH-BOX-014');
  } finally {
    teardown();
  }
});

test('Regression 2: Excel inward requires user-entered physical box numbers for all newly created boxes', async () => {
  setup();
  try {
    // Single-column 60 serials (2 new boxes) with missing boxCodes -> rejected, zero partial save
    await assert.rejects(
      () =>
        bulkInwardChargerExcel(
          {
            serialNos: makeSerials('EX60M-', 60),
            modelId: 'chg_48v',
            modelName: '48V Standard Charger',
            branchId: DEFAULT_BRANCH_ID,
            inwardDate: '30/12/2026',
            autoCreateBoxes: true,
          },
          'master'
        ),
      (err: any) => err?.statusCode === 400 && Array.isArray(err?.boxCodeErrors) && err.boxCodeErrors.length === 2
    );

    // Multi-column 60 serials with only 1 of 2 box numbers provided -> rejected, zero partial save
    await assert.rejects(
      () =>
        bulkInwardChargerExcel(
          {
            boxGroups: [
              { boxName: 'Col A', serialNos: makeSerials('EXA-', 30) },
              { boxName: 'Col B', serialNos: makeSerials('EXB-', 30) },
            ],
            boxCodes: ['VOLMO-CH-BOX-021', ''],
            modelId: 'chg_48v',
            modelName: '48V Standard Charger',
            branchId: DEFAULT_BRANCH_ID,
            inwardDate: '30/12/2026',
            autoCreateBoxes: true,
          },
          'master'
        ),
      (err: any) => err?.statusCode === 400 && Array.isArray(err?.boxCodeErrors) && err.boxCodeErrors.length >= 1
    );

    assert.equal(Object.keys(await getChargerBoxes()).length, 0);
    assert.equal(Object.keys(await getAllChargerSerials()).length, 0);

    // Explicit numbers for both boxes succeed and are stored identically
    const res = await bulkInwardChargerExcel(
      {
        boxGroups: [
          { boxName: 'Col A', serialNos: makeSerials('EXA-', 30) },
          { boxName: 'Col B', serialNos: makeSerials('EXB-', 30) },
        ],
        boxCodes: [' volmo-ch-box-021 ', 'VOLMO-CH-BOX-022'],
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        inwardDate: '30/12/2026',
        autoCreateBoxes: true,
      },
      'master'
    );
    assert.equal(res.createdBoxes.length, 2);
    assert.equal(res.createdBoxes[0].boxCode, 'VOLMO-CH-BOX-021');
    assert.equal(res.createdBoxes[1].boxCode, 'VOLMO-CH-BOX-022');
    assert.equal(res.serialsMap['EXA-0001'].boxCode, 'VOLMO-CH-BOX-021');
    assert.equal(res.serialsMap['EXB-0030'].boxCode, 'VOLMO-CH-BOX-022');
  } finally {
    teardown();
  }
});

test('Regression 3: Two new boxes in the same Excel import cannot use the same number (case-insensitive trimmed)', async () => {
  setup();
  try {
    const clientCheck = validateUniqueChargerBoxCodes(['VOLMO-CH-BOX-030', '  volmo-ch-box-030  '], []);
    assert.ok(clientCheck.errors.length >= 1);

    await assert.rejects(
      () =>
        bulkInwardChargerExcel(
          {
            boxGroups: [
              { boxName: 'Box 1', serialNos: makeSerials('DUP1-', 30) },
              { boxName: 'Box 2', serialNos: makeSerials('DUP2-', 30) },
            ],
            boxCodes: ['VOLMO-CH-BOX-030', '  volmo-ch-box-030 '],
            modelId: 'chg_48v',
            modelName: '48V Standard Charger',
            branchId: DEFAULT_BRANCH_ID,
            inwardDate: '30/12/2026',
            autoCreateBoxes: true,
          },
          'master'
        ),
      (err: any) => err?.statusCode === 400 && /duplicate/i.test(String(err?.message))
    );

    assert.equal(Object.keys(await getChargerBoxes()).length, 0, 'No partial save allowed on duplicate box numbers');
    assert.equal(Object.keys(await getAllChargerSerials()).length, 0);
  } finally {
    teardown();
  }
});

test('Regression 4: Existing active box numbers cannot be reused (case-insensitive trimmed)', async () => {
  setup();
  try {
    await createAndInwardChargerBox(
      {
        boxCode: 'VOLMO-CH-BOX-040',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('ACT-', 30),
        inwardDate: '30/12/2026',
      },
      'master'
    );

    // Manual creation conflict
    await assert.rejects(
      () =>
        createAndInwardChargerBox(
          {
            boxCode: '  volmo-ch-box-040  ',
            modelId: 'chg_48v',
            modelName: '48V Standard Charger',
            branchId: DEFAULT_BRANCH_ID,
            serialNos: makeSerials('ACT2-', 30),
            inwardDate: '30/12/2026',
          },
          'master'
        ),
      (err: any) => err?.statusCode === 409 && /VOLMO-CH-BOX-040/i.test(String(err?.message))
    );

    // Excel inward conflict — entire batch rejected (even the non-conflicting box)
    await assert.rejects(
      () =>
        bulkInwardChargerExcel(
          {
            boxGroups: [
              { boxName: 'Fresh', serialNos: makeSerials('EXF-', 30) },
              { boxName: 'Conflict', serialNos: makeSerials('EXC-', 30) },
            ],
            boxCodes: ['VOLMO-CH-BOX-041', 'volmo-ch-box-040'],
            modelId: 'chg_48v',
            modelName: '48V Standard Charger',
            branchId: DEFAULT_BRANCH_ID,
            inwardDate: '30/12/2026',
            autoCreateBoxes: true,
          },
          'master'
        ),
      (err: any) => err?.statusCode === 409 && /VOLMO-CH-BOX-040/i.test(String(err?.message))
    );

    const boxes = await getChargerBoxes();
    assert.deepEqual(Object.keys(boxes), ['VOLMO-CH-BOX-040']);
    assert.equal(Object.keys(await getAllChargerSerials()).length, 30);
  } finally {
    teardown();
  }
});

test('Regression 5: After deleting the final serial from a box, that box disappears from active inventory', async () => {
  const ctx = setup();
  try {
    const singleBox: ChargerBox = {
      id: 'VOLMO-CH-BOX-050',
      boxCode: 'VOLMO-CH-BOX-050',
      boxName: 'Last Serial Box',
      productType: 'charger',
      modelId: 'chg_48v',
      modelName: '48V Standard Charger',
      capacity: 30,
      branchId: DEFAULT_BRANCH_ID,
      status: 'partial',
      serialNos: ['LAST-SER-0001'],
      inwardDate: '30/12/2026',
      createdBy: 'master',
      createdAt: '2026-12-30T08:00:00.000Z',
      updatedAt: '2026-12-30T08:00:00.000Z',
    };
    ctx.metadata.set('charger_boxes', {
      key: 'charger_boxes',
      data: { [singleBox.id]: singleBox },
      updated_at: '2026-12-30T08:00:00.000Z',
    });
    ctx.metadata.set('charger_serials', {
      key: 'charger_serials',
      data: {
        'LAST-SER-0001': {
          serialNo: 'LAST-SER-0001',
          modelId: 'chg_48v',
          modelName: '48V Standard Charger',
          branchId: DEFAULT_BRANCH_ID,
          boxId: singleBox.id,
          boxCode: singleBox.boxCode,
          status: 'in_stock',
          inwardDate: '30/12/2026',
          history: [],
        },
      },
      updated_at: '2026-12-30T08:00:00.000Z',
    });

    await deleteChargerSerial('LAST-SER-0001');

    const boxesAfter = await getChargerBoxes();
    assert.equal(boxesAfter[singleBox.id], undefined, 'Empty box must be deleted from charger_boxes');
    assert.equal(Object.keys(boxesAfter).length, 0);

    const summaries = await getChargerBoxSummaries();
    assert.equal(summaries.boxes.length, 0);
    assert.ok(
      ctx.tombstones.some((t) => t.entity_type === 'charger_box' && t.entity_key === singleBox.id),
      'Deleting the final serial must emit a charger_box tombstone'
    );
  } finally {
    teardown();
  }
});

test('Regression 6: Empty boxes (including legacy seeded 0-serial boxes) are excluded from total-box counts', async () => {
  const ctx = setup();
  try {
    await createAndInwardChargerBox(
      {
        boxCode: 'VOLMO-CH-BOX-060',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('NONEMP-', 30),
        inwardDate: '30/12/2026',
      },
      'master'
    );

    // Inject a legacy empty box directly into storage
    const boxesRow = ctx.metadata.get('charger_boxes')!;
    boxesRow.data['LEGACY-EMPTY-BOX'] = {
      id: 'LEGACY-EMPTY-BOX',
      boxCode: 'LEGACY-EMPTY-BOX',
      productType: 'charger',
      modelId: 'chg_48v',
      modelName: '48V Standard Charger',
      capacity: 30,
      branchId: DEFAULT_BRANCH_ID,
      status: 'empty',
      serialNos: [],
      inwardDate: '20/12/2026',
      createdBy: 'legacy',
      createdAt: '2026-12-20T08:00:00.000Z',
      updatedAt: '2026-12-20T08:00:00.000Z',
    };

    const summaries = await getChargerBoxSummaries();
    assert.equal(summaries.boxes.length, 1, 'Total active boxes must exclude legacy empty box');
    assert.equal(summaries.boxes[0].boxCode, 'VOLMO-CH-BOX-060');
    assert.equal(isChargerBoxActive(boxesRow.data['LEGACY-EMPTY-BOX']), false);
  } finally {
    teardown();
  }
});

test('Regression 7: Empty boxes do not appear in active search results, summaries, or serial validation lists', async () => {
  const ctx = setup();
  try {
    const emptyBox: ChargerBox = {
      id: 'EMPTY-SEARCH-BOX',
      boxCode: 'EMPTY-SEARCH-BOX',
      boxName: 'Legacy Empty Box',
      productType: 'charger',
      modelId: 'chg_48v',
      modelName: '48V Standard Charger',
      capacity: 30,
      branchId: DEFAULT_BRANCH_ID,
      status: 'empty',
      serialNos: ['GHOST-0001'],
      inwardDate: '20/12/2026',
      createdBy: 'legacy',
      createdAt: '2026-12-20T08:00:00.000Z',
      updatedAt: '2026-12-20T08:00:00.000Z',
    };
    ctx.metadata.set('charger_boxes', {
      key: 'charger_boxes',
      data: { [emptyBox.id]: emptyBox },
      updated_at: '2026-12-20T08:00:00.000Z',
    });

    assert.equal(isChargerBoxActive(emptyBox), false);
    const summaries = await getChargerBoxSummaries();
    assert.equal(summaries.boxes.some((b) => b.boxCode === 'EMPTY-SEARCH-BOX'), false);

    // Serial validation skips inactive/empty boxes
    const validation = validateChargerSerialBatch(
      [{ value: 'GHOST-0001' }],
      {},
      { [emptyBox.id]: emptyBox },
      DEFAULT_BRANCH_ID
    );
    assert.equal(validation.existingInDb.length, 0);
    assert.equal(validation.validSerials.length, 1);

    // Code validation allows reusing code of inactive/empty legacy box
    const codeCheck = validateChargerBoxCodeInput('EMPTY-SEARCH-BOX');
    assert.equal(codeCheck.error, undefined);
    const uniqCheck = validateUniqueChargerBoxCodes(['EMPTY-SEARCH-BOX'], [emptyBox]);
    assert.equal(uniqCheck.errors.length, 0);
  } finally {
    teardown();
  }
});

test('Regression 8: Historical transactions remain accessible after an empty box is removed', async () => {
  setup();
  try {
    const created = await createAndInwardChargerBox(
      {
        boxCode: 'VOLMO-CH-BOX-080',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('HIST-', 30),
        supplier: 'Volmo Supplier',
        referenceNo: 'INV-HIST-80',
        inwardDate: '30/12/2026',
      },
      'master'
    );

    await outwardChargerBox(
      {
        boxId: created.box.id,
        sourceBranchId: DEFAULT_BRANCH_ID,
        mode: 'dispatch',
        purpose: 'Dealer Sale',
        partner: 'Acme Dealer',
        date: '30/12/2026',
      },
      'master'
    );

    assert.equal((await getChargerBoxes())['VOLMO-CH-BOX-080'], undefined);

    const history = await getChargerBoxTransactions();
    const boxHistory = history.filter((t) => t.boxCode === 'VOLMO-CH-BOX-080');
    assert.ok(boxHistory.some((t) => t.transactionType === 'box_inward'), 'box_inward must remain preserved');
    assert.ok(boxHistory.some((t) => t.transactionType === 'box_outward'), 'box_outward must remain preserved');
    assert.ok(boxHistory.some((t) => t.transactionType === 'box_removed'), 'box_removed audit entry must exist');
  } finally {
    teardown();
  }
});

test('Regression 9: A previously released box number can be reused while retaining prior history', async () => {
  setup();
  try {
    const first = await createAndInwardChargerBox(
      {
        boxCode: 'VOLMO-CH-BOX-090',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('REL1-', 30),
        inwardDate: '29/12/2026',
      },
      'master'
    );
    await outwardChargerBox(
      {
        boxId: first.box.id,
        sourceBranchId: DEFAULT_BRANCH_ID,
        mode: 'dispatch',
        purpose: 'Sold Out',
        partner: 'First Buyer',
        date: '29/12/2026',
      },
      'master'
    );
    assert.equal((await getChargerBoxes())['VOLMO-CH-BOX-090'], undefined);

    const second = await createAndInwardChargerBox(
      {
        boxCode: 'volmo-ch-box-090',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('REL2-', 30),
        inwardDate: '30/12/2026',
      },
      'master'
    );
    assert.equal(second.box.boxCode, 'VOLMO-CH-BOX-090');
    assert.equal(second.box.serialNos.length, 30);

    const history = (await getChargerBoxTransactions()).filter((t) => t.boxCode === 'VOLMO-CH-BOX-090');
    assert.equal(history.filter((t) => t.transactionType === 'box_inward').length, 2);
    assert.equal(history.filter((t) => t.transactionType === 'box_removed').length, 1);
  } finally {
    teardown();
  }
});

test('Regression 10: Two users cannot create the same active box number concurrently', async () => {
  setup();
  try {
    const settled = await Promise.allSettled([
      createAndInwardChargerBox(
        {
          boxCode: 'VOLMO-CH-BOX-100',
          modelId: 'chg_48v',
          modelName: '48V Standard Charger',
          branchId: DEFAULT_BRANCH_ID,
          serialNos: makeSerials('RACE1-', 30),
          inwardDate: '30/12/2026',
        },
        'user_a'
      ),
      createAndInwardChargerBox(
        {
          boxCode: '  volmo-ch-box-100 ',
          modelId: 'chg_48v',
          modelName: '48V Standard Charger',
          branchId: DEFAULT_BRANCH_ID,
          serialNos: makeSerials('RACE2-', 30),
          inwardDate: '30/12/2026',
        },
        'user_b'
      ),
    ]);

    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    assert.equal(fulfilled.length, 1, 'Strictly one concurrent create with same box number must succeed');
    assert.equal(rejected.length, 1, 'Second concurrent create must be rejected');
    assert.equal((rejected[0].reason as any)?.statusCode, 409);

    const boxes = await getChargerBoxes();
    assert.deepEqual(Object.keys(boxes), ['VOLMO-CH-BOX-100']);
    assert.equal(Object.keys(await getAllChargerSerials()).length, 30);
  } finally {
    teardown();
  }
});

test('Regression 11: Reloading / incremental sync delta does not bring back an empty removed box', async () => {
  const ctx = setup();
  try {
    const created = await createAndInwardChargerBox(
      {
        boxCode: 'VOLMO-CH-BOX-110',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('SYNC-', 30),
        inwardDate: '30/12/2026',
      },
      'master'
    );
    const syncCursorBeforeRemoval = new Date(Date.parse('2026-12-30T09:59:00.000Z')).toISOString();

    await outwardChargerBox(
      {
        boxId: created.box.id,
        sourceBranchId: DEFAULT_BRANCH_ID,
        mode: 'dispatch',
        purpose: 'Full Dispatch',
        partner: 'Partner Z',
        date: '30/12/2026',
      },
      'master'
    );

    // Also inject a stale legacy empty box to ensure delta filtering strips it too
    ctx.metadata.get('charger_boxes')!.data['STALE-EMPTY-110'] = {
      id: 'STALE-EMPTY-110',
      boxCode: 'STALE-EMPTY-110',
      productType: 'charger',
      modelId: 'chg_48v',
      modelName: '48V Standard Charger',
      capacity: 30,
      branchId: DEFAULT_BRANCH_ID,
      status: 'empty',
      serialNos: [],
      inwardDate: '29/12/2026',
      createdBy: 'legacy',
      createdAt: '2026-12-29T08:00:00.000Z',
      updatedAt: '2026-12-29T08:00:00.000Z',
    };

    const delta = await getIncrementalSyncDelta({
      since: syncCursorBeforeRemoval,
      allowedBranchIds: [DEFAULT_BRANCH_ID],
      allowedCategories: ['charger'],
      isMaster: true,
    });

    assert.equal(delta.chargerBoxes?.['VOLMO-CH-BOX-110'], undefined, 'Removed box must not appear in sync delta');
    assert.equal(delta.chargerBoxes?.['STALE-EMPTY-110'], undefined, 'Legacy empty box must not appear in sync delta');
    assert.ok(
      (delta.tombstones || []).some(
        (t) => t.entityType === 'charger_box' && t.entityKey === 'VOLMO-CH-BOX-110'
      ),
      'Incremental delta must include charger_box tombstone so stale clients purge the removed box'
    );
  } finally {
    teardown();
  }
});

test('Regression 12: Existing non-empty boxes (full, partial, in-transit) and their serial assignments remain unchanged', async () => {
  setup();
  try {
    const fullBox = await createAndInwardChargerBox(
      {
        boxCode: 'KEEP-FULL-01',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('KF-', 30),
        inwardDate: '30/12/2026',
      },
      'master'
    );
    const partialBox = await createAndInwardChargerBox(
      {
        boxCode: 'KEEP-PART-02',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('KP-', 30),
        inwardDate: '30/12/2026',
      },
      'master'
    );
    const transitBox = await createAndInwardChargerBox(
      {
        boxCode: 'KEEP-TRN-03',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('KT-', 30),
        inwardDate: '30/12/2026',
      },
      'master'
    );

    // Dispatch 1 serial from partialBox -> 29/30
    await saveChargerSerialWithStatus(
      {
        serialNo: 'KP-0001',
        status: 'dispatched',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        inwardDate: '30/12/2026',
        outwardDate: '30/12/2026',
        outwardPartner: 'Single Sale',
        history: [],
      },
      'master'
    );

    // Transfer transitBox -> in_transit
    await outwardChargerBox(
      {
        boxId: transitBox.box.id,
        sourceBranchId: DEFAULT_BRANCH_ID,
        mode: 'transfer',
        destinationBranchId: 'morar',
        date: '30/12/2026',
      },
      'master'
    );

    // Create and dispatch a 4th box so empty-box removal runs alongside the 3 existing boxes
    const tempBox = await createAndInwardChargerBox(
      {
        boxCode: 'TEMP-EMPTY-04',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('TMP-', 30),
        inwardDate: '30/12/2026',
      },
      'master'
    );
    await outwardChargerBox(
      {
        boxId: tempBox.box.id,
        sourceBranchId: DEFAULT_BRANCH_ID,
        mode: 'dispatch',
        purpose: 'Clear out',
        partner: 'Buyer',
        date: '30/12/2026',
      },
      'master'
    );

    const summaries = await getChargerBoxSummaries();
    assert.equal(summaries.boxes.length, 3);
    assert.equal(summaries.boxes.find((b) => b.id === fullBox.box.id)?.status, 'full');
    assert.equal(summaries.boxes.find((b) => b.id === fullBox.box.id)?.availableCount, 30);
    assert.equal(summaries.boxes.find((b) => b.id === partialBox.box.id)?.status, 'partial');
    assert.equal(summaries.boxes.find((b) => b.id === partialBox.box.id)?.availableCount, 29);
    assert.equal(summaries.boxes.find((b) => b.id === transitBox.box.id)?.status, 'in_transit');

    const allSerials = await getAllChargerSerials();
    assert.equal(allSerials['KF-0001'].boxCode, 'KEEP-FULL-01');
    assert.equal(allSerials['KP-0002'].boxCode, 'KEEP-PART-02');
    assert.equal(allSerials['KT-0030'].boxCode, 'KEEP-TRN-03');
  } finally {
    teardown();
  }
});
