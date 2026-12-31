import test from 'node:test';
import assert from 'node:assert/strict';
import {
  __setDbAdaptersForTesting,
  adminDeleteLedgerTransaction,
  adminDeleteSerialMovement,
  bulkInwardChargerExcel,
  createAndInwardChargerBox,
  deleteChargerSerial,
  getAllChargerLedgers,
  getAllChargerSerials,
  getChargerBoxes,
  getChargerBoxSummaries,
  getChargerBoxTransactions,
  getSyncTombstonesSince,
  reconcileZeroStockAndExcessSerialsServer,
  validateChargerBoxSerials,
} from '../server/db.ts';
import { ChargerBox, DEFAULT_BRANCH_ID, getBatteryRecordKey } from '../src/types/stock.ts';
import { validateChargerSerialBatch } from '../src/utils/chargerBox.ts';
import { mergeSerialsByHistory } from '../src/utils/storage.ts';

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

const EXACT_TARGET_SERIAL = 'VEPL483F26A0035';
const EXACT_BOX_CODE = 'VOLMO-CH-BOX-012';

function makeBox12Serials(): string[] {
  // 30 serials starting with exact reported serial VEPL483F26A0035
  const list = [EXACT_TARGET_SERIAL];
  for (let i = 1; i < 30; i += 1) {
    list.push(`VEPL483F26A${String(1000 + i).padStart(4, '0')}`);
  }
  return list;
}

function createIsolatedChargerSyncMockPool() {
  const metadata = new Map<string, MetaRow>();
  const tombstones: TombstoneRow[] = [];
  const auditLogs: any[] = [];
  let nextTombstoneId = 1;
  let seqMs = Date.parse('2026-12-30T08:00:00.000Z');
  const nextIso = () => {
    seqMs += 10;
    return new Date(seqMs).toISOString();
  };

  let txLock = Promise.resolve();
  let rollbacks = 0;
  let failOnMetaWriteKey: string | null = null;
  let failOnTombstoneInsert = false;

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
      if (failOnTombstoneInsert) {
        throw new Error('Simulated DB failure inserting sync_tombstones');
      }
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
      if (failOnMetaWriteKey && key === failOnMetaWriteKey) {
        throw new Error(`Simulated DB failure updating ${key}`);
      }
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
      if (failOnMetaWriteKey && key === failOnMetaWriteKey) {
        throw new Error(`Simulated DB failure writing ${key}`);
      }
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
      let releaseLock!: () => void;
      let workingMeta: Map<string, MetaRow> | null = null;
      let workingTombstones: TombstoneRow[] | null = null;
      let savepoints = new Map<
        string,
        { meta: Map<string, MetaRow>; tombstones: TombstoneRow[] }
      >();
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
            const snap = savepoints.get(name);
            if (snap) {
              workingMeta = new Map(
                Array.from(snap.meta.entries()).map(([k, v]) => [k, structuredClone(v)])
              );
              workingTombstones = structuredClone(snap.tombstones);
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
              workingMeta.forEach((v, k) => metadata.set(k, v));
              tombstones.length = 0;
              tombstones.push(...workingTombstones);
            }
            inTx = false;
            workingMeta = null;
            workingTombstones = null;
            savepoints.clear();
            releaseLock?.();
            return { rows: [], rowCount: 0 };
          }
          if (q === 'ROLLBACK') {
            rollbacks += 1;
            inTx = false;
            workingMeta = null;
            workingTombstones = null;
            savepoints.clear();
            releaseLock?.();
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
          if (inTx) {
            inTx = false;
            workingMeta = null;
            workingTombstones = null;
            savepoints.clear();
            releaseLock?.();
          }
        },
      };
    },
  };

  metadata.set('charger_columns', {
    key: 'charger_columns',
    data: [{ id: 'chg_48v', name: '48V Standard Charger' }],
    updated_at: nextIso(),
  });

  return {
    pool,
    metadata,
    tombstones,
    auditLogs,
    getRollbacks: () => rollbacks,
    setFailOnMetaWriteKey: (k: string | null) => {
      failOnMetaWriteKey = k;
    },
    setFailOnTombstoneInsert: (v: boolean) => {
      failOnTombstoneInsert = v;
    },
  };
}

function setup() {
  const ctx = createIsolatedChargerSyncMockPool();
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

test('Test 1 & Test 5: Deleting VEPL483F26A0035 from 30-serial VOLMO-CH-BOX-012 detaches from box, updates status/count, preserves historical tx, and emits tombstone', async () => {
  const ctx = setup();
  try {
    const serials = makeBox12Serials();
    const created = await createAndInwardChargerBox(
      {
        boxCode: EXACT_BOX_CODE,
        boxName: 'BOX 12',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: serials,
        inwardDate: '30/12/2026',
      },
      'master'
    );
    const beforeUpdatedAt = created.box.updatedAt;
    const beforeTxCount = (await getChargerBoxTransactions()).length;

    const delRes = await deleteChargerSerial(EXACT_TARGET_SERIAL);
    assert.equal(delRes.success, true);
    assert.equal(delRes.persistedToRemote, true);
    assert.ok(delRes.updatedChargerBoxes?.[EXACT_BOX_CODE]);

    // 1. Absent from charger_serials
    const afterSerials = await getAllChargerSerials();
    assert.equal(afterSerials[EXACT_TARGET_SERIAL], undefined);

    // 2. Absent from VOLMO-CH-BOX-012.serialNos & box recalculated to partial (29/30)
    const afterBoxes = await getChargerBoxes();
    const box12 = afterBoxes[EXACT_BOX_CODE];
    assert.ok(box12);
    assert.equal(box12.serialNos.length, 29);
    assert.equal(box12.serialNos.includes(EXACT_TARGET_SERIAL), false);
    assert.equal(box12.status, 'partial');
    assert.ok(Date.parse(box12.updatedAt) >= Date.parse(beforeUpdatedAt));

    const summaries = await getChargerBoxSummaries();
    const box12Summary = summaries.boxes.find((b) => b.id === EXACT_BOX_CODE)!;
    assert.equal(box12Summary.totalCount, 29);
    assert.equal(box12Summary.availableCount, 29);
    assert.equal(box12Summary.status, 'partial');

    // 3. Historical charger_box_transactions preserved untouched (Test 5)
    const afterTxs = await getChargerBoxTransactions();
    assert.equal(afterTxs.length, beforeTxCount);
    assert.ok(afterTxs.some((tx) => tx.serialNos?.includes(EXACT_TARGET_SERIAL)));

    // 4. Tombstone persisted
    assert.ok(
      ctx.tombstones.some(
        (t) => t.entity_type === 'charger_serial' && t.entity_key === EXACT_TARGET_SERIAL
      )
    );
  } finally {
    teardown();
  }
});

test('Test 2 & Test 3: Re-registering deleted VEPL483F26A0035 succeeds; active serial in VOLMO-CH-BOX-012 still rejected with exists_in_box', async () => {
  setup();
  try {
    const serials = makeBox12Serials();
    const activeSibling = serials[1];
    await createAndInwardChargerBox(
      {
        boxCode: EXACT_BOX_CODE,
        boxName: 'BOX 12',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: serials,
        inwardDate: '30/12/2026',
      },
      'master'
    );

    const delRes = await deleteChargerSerial(EXACT_TARGET_SERIAL);
    assert.equal(delRes.success, true);

    // Test 2: Exact deleted serial (including lowercase/whitespace normalization) accepted with zero issues
    const valReused = await validateChargerBoxSerials({
      serials: [`  ${EXACT_TARGET_SERIAL.toLowerCase()}  `],
      branchId: DEFAULT_BRANCH_ID,
      autoCreateBoxes: true,
    });
    assert.equal(valReused.allIssues.length, 0);
    assert.deepEqual(valReused.validSerials, [EXACT_TARGET_SERIAL]);

    // Test 3: Active sibling serial STILL rejected with exists_in_box referencing VOLMO-CH-BOX-012
    const valActive = await validateChargerBoxSerials({
      serials: [activeSibling, EXACT_TARGET_SERIAL],
      branchId: DEFAULT_BRANCH_ID,
      autoCreateBoxes: true,
    });
    assert.equal(valActive.existingInDb.length, 1);
    assert.equal(valActive.existingInDb[0].reason, 'exists_in_box');
    assert.equal(valActive.existingInDb[0].existingBoxCode, EXACT_BOX_CODE);
    assert.match(valActive.existingInDb[0].message, /already belongs to box VOLMO-CH-BOX-012/i);
    assert.deepEqual(valActive.validSerials, [EXACT_TARGET_SERIAL]);

    // Case-insensitive duplicate within the same Excel batch still rejected
    const valInFileDup = await validateChargerBoxSerials({
      serials: [EXACT_TARGET_SERIAL, EXACT_TARGET_SERIAL.toLowerCase()],
      branchId: DEFAULT_BRANCH_ID,
      autoCreateBoxes: true,
    });
    assert.equal(valInFileDup.duplicateInFile.length, 1);
    assert.equal(valInFileDup.duplicateInFile[0].reason, 'duplicate_in_file');

    // Other-branch active loose charger still rejected
    const currentSerials = await getAllChargerSerials();
    const otherBranchCheck = validateChargerSerialBatch(
      [{ rowNumber: 1, value: 'OTHER-BR-001' }],
      {
        ...currentSerials,
        'OTHER-BR-001': {
          serialNo: 'OTHER-BR-001',
          modelId: 'chg_48v',
          modelName: '48V Standard Charger',
          branchId: 'morar',
          status: 'in_stock',
          inwardDate: '30/12/2026',
          history: [],
        } as any,
      },
      await getChargerBoxes(),
      DEFAULT_BRANCH_ID,
      true
    );
    assert.equal(otherBranchCheck.existingInDb.length, 1);
    assert.equal(otherBranchCheck.existingInDb[0].reason, 'exists_in_other_branch');
  } finally {
    teardown();
  }
});

test('Test 4: 60-serial Excel inward accepts previously deleted serials AND self-heals legacy stale box reference without blocking', async () => {
  const ctx = setup();
  try {
    const oldBoxSerials = makeBox12Serials();
    await createAndInwardChargerBox(
      {
        boxCode: EXACT_BOX_CODE,
        boxName: 'BOX 12',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: oldBoxSerials,
        inwardDate: '30/12/2026',
      },
      'master'
    );

    // Simulate a legacy pre-fix state where VEPL483F26A0035 (and 19 others) were deleted from
    // charger_serials BUT left inside VOLMO-CH-BOX-012.serialNos as stale entries.
    const staleDeleted = oldBoxSerials.slice(0, 20);
    const serialsRow = ctx.metadata.get('charger_serials')!;
    for (const sn of staleDeleted) {
      delete serialsRow.data[sn];
    }

    // Build 60-serial Excel inward (Col A BOX 1: 30 serials incl. all 20 stale deleted + 10 new, Col B BOX 2: 30 new)
    const colA = [...staleDeleted, ...makeSerials('NEW60A-', 10)];
    const colB = makeSerials('NEW60B-', 30);
    assert.equal(colA.length + colB.length, 60);

    // Validation must accept all 60 (zero stale exists_in_box false positives)
    const validation = await validateChargerBoxSerials({
      serials: [...colA, ...colB],
      branchId: DEFAULT_BRANCH_ID,
      autoCreateBoxes: true,
    });
    assert.equal(validation.allIssues.length, 0);
    assert.equal(validation.validSerials.length, 60);

    // Bulk Excel inward must succeed, create 2 full boxes, AND self-heal VOLMO-CH-BOX-012
    const inwardRes = await bulkInwardChargerExcel(
      {
        boxGroups: [
          { boxName: 'BOX 1', serialNos: colA },
          { boxName: 'BOX 2', serialNos: colB },
        ],
        boxCodes: ['VOLMO-CH-BOX-60A', 'VOLMO-CH-BOX-60B'],
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        inwardDate: '30/12/2026',
        autoCreateBoxes: true,
      },
      'master'
    );
    assert.equal(inwardRes.totalInwarded, 60);
    assert.equal(inwardRes.createdBoxes.length, 2);
    assert.equal(inwardRes.looseSerials.length, 0);

    // Old box VOLMO-CH-BOX-012 must no longer claim any of the 20 re-inwarded serials
    const healedOldBox = inwardRes.boxes[EXACT_BOX_CODE];
    assert.equal(healedOldBox.serialNos.length, 10);
    assert.equal(healedOldBox.serialNos.includes(EXACT_TARGET_SERIAL), false);
    assert.equal(healedOldBox.status, 'partial');

    // New box owns VEPL483F26A0035 cleanly
    assert.equal(inwardRes.serialsMap[EXACT_TARGET_SERIAL].boxCode, inwardRes.createdBoxes[0].boxCode);
    assert.equal(inwardRes.serialsMap[EXACT_TARGET_SERIAL].status, 'in_stock');

    // Re-running validation against the newly inwarded active serials must still reject duplicates
    const dupCheck = await validateChargerBoxSerials({
      serials: [EXACT_TARGET_SERIAL],
      branchId: DEFAULT_BRANCH_ID,
      autoCreateBoxes: true,
    });
    assert.equal(dupCheck.existingInDb.length, 1);
    assert.equal(dupCheck.existingInDb[0].reason, 'exists_in_box');
  } finally {
    teardown();
  }
});

test('Test 6: Multi-session sync after deletion suppresses stale local serial and allows legitimate re-registration', async () => {
  setup();
  try {
    const syncStart = '2026-12-30T07:59:00.000Z';
    const serials = makeBox12Serials();
    await createAndInwardChargerBox(
      {
        boxCode: EXACT_BOX_CODE,
        boxName: 'BOX 12',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: serials,
        inwardDate: '30/12/2026',
      },
      'session_a'
    );

    // Session B previously cached all 30 serials locally
    const sessionBCachedSerials = structuredClone(await getAllChargerSerials());
    assert.ok(sessionBCachedSerials[EXACT_TARGET_SERIAL]);

    // Session A deletes VEPL483F26A0035
    const delRes = await deleteChargerSerial(EXACT_TARGET_SERIAL);
    assert.equal(delRes.success, true);

    // Session B fetches latest server serials, boxes, and tombstones
    const [remoteSerials, remoteBoxes, tombstones] = await Promise.all([
      getAllChargerSerials(),
      getChargerBoxes(),
      getSyncTombstonesSince(syncStart, [DEFAULT_BRANCH_ID], ['charger']),
    ]);
    const deletedMap = new Map<string, string>();
    tombstones
      .filter((t) => t.entityType === 'charger_serial')
      .forEach((t) => deletedMap.set(t.entityKey.toUpperCase(), t.deletedAt));
    assert.ok(deletedMap.has(EXACT_TARGET_SERIAL));

    // Merge on Session B must NOT resurrect deleted serial from stale cache
    const merged = mergeSerialsByHistory(sessionBCachedSerials, remoteSerials, new Set(), {
      authoritativeRemote: true,
      deletedTombstones: deletedMap,
      preferServerOnConflict: true,
    }).merged;
    assert.equal(merged[EXACT_TARGET_SERIAL], undefined);

    // Session B Excel validator now allows re-registration of VEPL483F26A0035
    const valB = validateChargerSerialBatch(
      [{ rowNumber: 2, colLabel: 'A', boxName: 'BOX 1', value: EXACT_TARGET_SERIAL }],
      merged,
      remoteBoxes,
      DEFAULT_BRANCH_ID,
      true
    );
    assert.equal(valB.allIssues.length, 0);
    assert.deepEqual(valB.validSerials, [EXACT_TARGET_SERIAL]);
  } finally {
    teardown();
  }
});

test('Test 7: Simulated DB failure updating charger_boxes or tombstone rolls back atomically with no partial delete', async () => {
  const ctx = setup();
  const prevRender = process.env.RENDER;
  const prevDbUrl = process.env.DATABASE_URL;
  try {
    process.env.RENDER = 'true'; // enforce strict remote failure behavior (matches production)
    process.env.DATABASE_URL = 'postgresql://mock:mock@127.0.0.1:5432/mock_test';
    const serials = makeBox12Serials();
    await createAndInwardChargerBox(
      {
        boxCode: EXACT_BOX_CODE,
        boxName: 'BOX 12',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: serials,
        inwardDate: '30/12/2026',
      },
      'master'
    );

    // 7a. Fail while writing charger_boxes inside transaction
    const rollbacksBeforeBoxes = ctx.getRollbacks();
    ctx.setFailOnMetaWriteKey('charger_boxes');
    const resBoxFail = await deleteChargerSerial(EXACT_TARGET_SERIAL);
    assert.equal(resBoxFail.success, false);
    assert.equal(resBoxFail.persistedToRemote, false);
    assert.match(resBoxFail.remoteError || '', /charger_boxes/i);
    assert.ok(ctx.getRollbacks() > rollbacksBeforeBoxes);

    // Neither charger_serials nor charger_boxes may have changed
    ctx.setFailOnMetaWriteKey(null);
    assert.ok((await getAllChargerSerials())[EXACT_TARGET_SERIAL]);
    assert.equal((await getChargerBoxes())[EXACT_BOX_CODE].serialNos.length, 30);
    assert.equal(ctx.tombstones.length, 0);

    // 7b. Fail while inserting tombstone inside transaction
    const rollbacksBeforeTb = ctx.getRollbacks();
    ctx.setFailOnTombstoneInsert(true);
    const resTbFail = await deleteChargerSerial(EXACT_TARGET_SERIAL);
    assert.equal(resTbFail.success, false);
    assert.equal(resTbFail.persistedToRemote, false);
    assert.ok(ctx.getRollbacks() > rollbacksBeforeTb);

    ctx.setFailOnTombstoneInsert(false);
    assert.ok((await getAllChargerSerials())[EXACT_TARGET_SERIAL]);
    assert.equal((await getChargerBoxes())[EXACT_BOX_CODE].serialNos.length, 30);
    assert.equal(ctx.tombstones.length, 0);
  } finally {
    if (prevRender === undefined) delete process.env.RENDER;
    else process.env.RENDER = prevRender;
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    teardown();
  }
});

test('Test 8: Empty-box transition, admin movement/tx deletion, and reconciliation all keep charger_boxes clean', async () => {
  const ctx = setup();
  try {
    // Seed a single-serial box to verify empty transition on deleting the last serial
    const singleSerial = 'LAST-CHG-001';
    const singleBox: ChargerBox = {
      id: 'VOLMO-CH-BOX-099',
      boxCode: 'VOLMO-CH-BOX-099',
      boxName: 'BOX 99',
      productType: 'charger',
      modelId: 'chg_48v',
      modelName: '48V Standard Charger',
      capacity: 30,
      branchId: DEFAULT_BRANCH_ID,
      status: 'partial',
      serialNos: [singleSerial],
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
        [singleSerial]: {
          serialNo: singleSerial,
          modelId: 'chg_48v',
          modelName: '48V Standard Charger',
          branchId: DEFAULT_BRANCH_ID,
          boxId: singleBox.id,
          boxCode: singleBox.boxCode,
          status: 'in_stock',
          inwardDate: '30/12/2026',
          history: [
            {
              id: 'evt_last_1',
              timestamp: '2026-12-30T08:00:00.000Z',
              date: '30/12/2026',
              type: 'in',
              branchId: DEFAULT_BRANCH_ID,
              cause: 'Box inward',
              performedBy: 'master',
            },
          ],
        },
      },
      updated_at: '2026-12-30T08:00:00.000Z',
    });

    // Empty-box transition via adminDeleteSerialMovement
    const movDel = await adminDeleteSerialMovement({
      category: 'charger',
      serialNo: singleSerial,
      eventId: 'evt_last_1',
    });
    assert.equal(movDel.deletedSerial, true);
    assert.equal(
      movDel.updatedChargerBoxes?.[singleBox.id],
      undefined,
      'Emptied box must be removed from active charger_boxes after deleting final serial'
    );
    const txsAfterMovDel = await getChargerBoxTransactions();
    assert.ok(
      txsAfterMovDel.some((t) => t.boxId === singleBox.id && t.transactionType === 'box_removed'),
      'box_removed audit transaction must be recorded when movement deletion empties a box'
    );

    // Re-create a 30-serial box and delete the whole inward tx via adminDeleteLedgerTransaction
    const box2 = await createAndInwardChargerBox(
      {
        boxCode: 'VOLMO-CH-BOX-100',
        boxName: 'BOX 100',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('TXDEL-', 30),
        inwardDate: '30/12/2026',
      },
      'master'
    );
    const ledgers = await getAllChargerLedgers();
    const ledgerKey = getBatteryRecordKey(DEFAULT_BRANCH_ID, '30/12/2026');
    const tx = ledgers[ledgerKey].transactions![0];
    const txDel = await adminDeleteLedgerTransaction({
      category: 'charger',
      branchId: DEFAULT_BRANCH_ID,
      date: '30/12/2026',
      txId: tx.id,
    });
    assert.equal(txDel.serialDeletions.length, 30);
    assert.equal(
      txDel.updatedChargerBoxes?.[box2.box.id],
      undefined,
      'Emptied box must be removed from active charger_boxes after deleting whole inward tx'
    );
    const txsAfterTxDel = await getChargerBoxTransactions();
    assert.ok(
      txsAfterTxDel.some((t) => t.boxId === box2.box.id && t.transactionType === 'box_removed'),
      'box_removed audit transaction must be recorded when ledger tx deletion empties a box'
    );
    assert.ok(
      txsAfterTxDel.some((t) => t.boxId === box2.box.id && t.transactionType === 'box_inward'),
      'Original box_inward historical transaction must remain preserved'
    );

    // Reconciliation removing excess charger serials must also detach them from boxes
    const box3 = await createAndInwardChargerBox(
      {
        boxCode: 'VOLMO-CH-BOX-101',
        boxName: 'BOX 101',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('RECON-', 30),
        inwardDate: '30/12/2026',
      },
      'master'
    );
    // Permanent Inventory Protection: reconciliation MUST preserve active charger serials & box membership
    // even when ledger closing stock drops below active serial count.
    const ledgersNow = ctx.metadata.get('charger_ledgers')!;
    ledgersNow.data[ledgerKey].inStock.chg_48v = 28;
    const recRes = await reconcileZeroStockAndExcessSerialsServer({
      categories: ['charger'],
      branchId: DEFAULT_BRANCH_ID,
      confirmedByAdmin: true,
    });
    assert.equal(recRes.removedCount, 0);
    assert.ok((recRes.flaggedCount ?? 0) >= 1);
    const box3After = (await getChargerBoxes())[box3.box.id];
    assert.equal(box3After.serialNos.length, 30);
    assert.equal(box3After.status, 'full');
  } finally {
    teardown();
  }
});
