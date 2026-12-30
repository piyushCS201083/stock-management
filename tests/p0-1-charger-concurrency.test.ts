import test from 'node:test';
import assert from 'node:assert/strict';
import {
  __setDbAdaptersForTesting,
  hashLockKeyToBigInt,
  createAndInwardChargerBox,
  bulkInwardChargerExcel,
  outwardChargerBox,
  saveChargerSerialWithStatus,
  bulkSaveChargerSerialsWithStatus,
  deleteChargerSerial,
  saveChargerLedgerWithStatus,
  createBranchTransfer,
  receiveBranchTransfers,
  getAllChargerSerials,
  getAllChargerLedgers,
  getChargerBoxes,
  getChargerBoxTransactions,
  getBranchTransfers,
} from '../server/db.ts';
import { BRANCHES, DEFAULT_BRANCH_ID, getBatteryRecordKey } from '../src/types/stock.ts';
import type { BatterySerialItem, DayRecord } from '../src/types/stock.ts';

const SECONDARY_BRANCH_ID =
  BRANCHES.find((b) => b.id !== DEFAULT_BRANCH_ID)?.id || 'palghar';

const LOCK_IDS = {
  branchTransfers: hashLockKeyToBigInt('meta:branch_transfers'),
  boxStore: hashLockKeyToBigInt('atomic:charger_box_store'),
  chargerLedgers: hashLockKeyToBigInt('meta:charger_ledgers'),
  chargerSerials: hashLockKeyToBigInt('meta:charger_serials'),
};

const LOCK_NAMES_BY_ID = new Map<string, string>([
  [LOCK_IDS.branchTransfers, 'meta:branch_transfers'],
  [LOCK_IDS.boxStore, 'atomic:charger_box_store'],
  [LOCK_IDS.chargerLedgers, 'meta:charger_ledgers'],
  [LOCK_IDS.chargerSerials, 'meta:charger_serials'],
]);

const CANONICAL_ORDER = [
  'meta:branch_transfers',
  'atomic:charger_box_store',
  'meta:charger_ledgers',
  'meta:charger_serials',
];

function makeSerials(prefix: string, count: number, start = 1): string[] {
  return Array.from(
    { length: count },
    (_, i) => `${prefix}${String(start + i).padStart(3, '0')}`
  );
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function createDeferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

interface DbSnapshot {
  battery_metadata: Map<string, any>;
  stock_records: Map<string, any>;
  battery_serials: Map<string, any>;
  sync_tombstones: Array<any>;
  audit_logs: Array<any>;
  nextTombstoneId: number;
  clientAdvisoryLocks: Set<string>;
}

/**
 * In-memory PostgreSQL transaction simulator modeling:
 * - Separate pool clients per concurrent operation
 * - Cross-client pg_advisory_xact_lock serialization (with FIFO waiters)
 * - BEGIN / COMMIT / ROLLBACK transaction boundaries
 * - SAVEPOINT / ROLLBACK TO SAVEPOINT / RELEASE SAVEPOINT (including lock restoration)
 * - Failure injection on SQL statements
 * - Query instrumentation for lock-order & untracked-lock assertions
 */
class ChargerConcurrencyMockPgPool {
  battery_metadata = new Map<string, any>();
  stock_records = new Map<string, any>();
  battery_serials = new Map<string, any>();
  sync_tombstones: Array<any> = [];
  audit_logs: Array<any> = [];
  nextTombstoneId = 1;

  private activeAdvisoryLocks = new Map<string, number>();
  private lockWaiters = new Map<string, Array<() => void>>();
  private nextClientId = 1;

  checkedOutCount = 0;
  commits = 0;
  rollbacks = 0;
  queryLog: Array<{ clientId: number; sql: string; params?: any[]; inTx: boolean }> = [];
  lockEvents: Array<{ clientId: number; lockKey: string; lockId: string }> = [];
  rawHashtextLockCalls = 0;
  failOnSql?: (sql: string, params?: any[], clientId?: number) => Error | null;
  onBeforeQuery?: (
    sql: string,
    params: any[] | undefined,
    clientId: number,
    inTx: boolean
  ) => Promise<void> | void;

  private cloneState(clientId: number): DbSnapshot {
    const clientAdvisoryLocks = new Set<string>();
    for (const [lockId, owner] of this.activeAdvisoryLocks.entries()) {
      if (owner === clientId) clientAdvisoryLocks.add(lockId);
    }
    return {
      battery_metadata: new Map(
        Array.from(this.battery_metadata.entries()).map(([k, v]) => [k, structuredClone(v)])
      ),
      stock_records: new Map(
        Array.from(this.stock_records.entries()).map(([k, v]) => [k, structuredClone(v)])
      ),
      battery_serials: new Map(
        Array.from(this.battery_serials.entries()).map(([k, v]) => [k, structuredClone(v)])
      ),
      sync_tombstones: structuredClone(this.sync_tombstones),
      audit_logs: structuredClone(this.audit_logs),
      nextTombstoneId: this.nextTombstoneId,
      clientAdvisoryLocks,
    };
  }

  private restoreState(snap: DbSnapshot, clientId: number): void {
    this.battery_metadata = snap.battery_metadata;
    this.stock_records = snap.stock_records;
    this.battery_serials = snap.battery_serials;
    this.sync_tombstones = snap.sync_tombstones;
    this.audit_logs = snap.audit_logs;
    this.nextTombstoneId = snap.nextTombstoneId;
    for (const [lockId, owner] of Array.from(this.activeAdvisoryLocks.entries())) {
      if (owner === clientId && !snap.clientAdvisoryLocks.has(lockId)) {
        this.wakeNextWaiter(lockId);
      }
    }
  }

  private wakeNextWaiter(lockId: string): void {
    this.activeAdvisoryLocks.delete(lockId);
    const waiters = this.lockWaiters.get(lockId);
    if (waiters && waiters.length > 0) {
      const next = waiters.shift()!;
      if (waiters.length === 0) this.lockWaiters.delete(lockId);
      next();
    }
  }

  private async acquireAdvisoryLock(lockId: string, clientId: number): Promise<void> {
    while (true) {
      const owner = this.activeAdvisoryLocks.get(lockId);
      if (owner === undefined || owner === clientId) {
        this.activeAdvisoryLocks.set(lockId, clientId);
        return;
      }
      await new Promise<void>((resolve) => {
        const list = this.lockWaiters.get(lockId) || [];
        list.push(resolve);
        this.lockWaiters.set(lockId, list);
      });
    }
  }

  private releaseLocksForClient(clientId: number): void {
    for (const [lockId, owner] of Array.from(this.activeAdvisoryLocks.entries())) {
      if (owner === clientId) {
        this.wakeNextWaiter(lockId);
      }
    }
  }

  private async executeSql(
    clientId: number,
    inTx: boolean,
    sql: string,
    params?: any[]
  ): Promise<{ rows: any[]; rowCount: number }> {
    const trimmed = sql.trim().replace(/\s+/g, ' ');
    if (this.onBeforeQuery) {
      await this.onBeforeQuery(trimmed, params, clientId, inTx);
    }
    this.queryLog.push({ clientId, sql: trimmed, params, inTx });

    if (/pg_advisory_xact_lock\s*\(\s*hashtext/i.test(trimmed)) {
      this.rawHashtextLockCalls++;
      throw new Error('Forbidden raw hashtext advisory lock detected');
    }

    if (this.failOnSql) {
      const err = this.failOnSql(trimmed, params, clientId);
      if (err) throw err;
    }

    if (/^SELECT pg_advisory_xact_lock\(\$1::bigint\)$/i.test(trimmed)) {
      const lockId = String(params?.[0] ?? '');
      await this.acquireAdvisoryLock(lockId, clientId);
      this.lockEvents.push({
        clientId,
        lockKey: LOCK_NAMES_BY_ID.get(lockId) || lockId,
        lockId,
      });
      return { rows: [{ pg_advisory_xact_lock: '' }], rowCount: 1 };
    }

    if (/^SELECT 1$/i.test(trimmed)) {
      return { rows: [{ '?column?': 1 }], rowCount: 1 };
    }

    // battery_metadata multi-key SELECT (including FOR UPDATE)
    if (/^SELECT key, data FROM battery_metadata WHERE key = ANY\(\$1::text\[\]\)/i.test(trimmed)) {
      const keys = Array.isArray(params?.[0]) ? params![0] : [];
      const rows: any[] = [];
      for (const k of keys) {
        if (this.battery_metadata.has(k)) {
          rows.push({ key: k, data: structuredClone(this.battery_metadata.get(k)) });
        }
      }
      return { rows, rowCount: rows.length };
    }

    // battery_metadata single-key SELECT
    const singleMetaMatch = trimmed.match(/^SELECT data FROM battery_metadata WHERE key = '([^']+)'$/i);
    if (singleMetaMatch) {
      const key = singleMetaMatch[1];
      if (!this.battery_metadata.has(key)) return { rows: [], rowCount: 0 };
      return { rows: [{ data: structuredClone(this.battery_metadata.get(key)) }], rowCount: 1 };
    }

    if (/^SELECT data FROM battery_metadata WHERE key = \$1$/i.test(trimmed)) {
      const key = String(params?.[0] ?? '');
      if (!this.battery_metadata.has(key)) return { rows: [], rowCount: 0 };
      return { rows: [{ data: structuredClone(this.battery_metadata.get(key)) }], rowCount: 1 };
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

    // battery_metadata conditional UPDATE
    if (/^UPDATE battery_metadata SET data = \$2(?:::jsonb)?, updated_at = NOW\(\) WHERE key = \$1/i.test(trimmed)) {
      const key = String(params?.[0] ?? '');
      if (!this.battery_metadata.has(key)) return { rows: [], rowCount: 0 };
      const cur = this.battery_metadata.get(key);
      if (/IS NOT DISTINCT FROM \$3/i.test(trimmed)) {
        const exp = typeof params?.[2] === 'string' ? JSON.parse(params[2]) : params?.[2];
        if (canonicalJson(cur) !== canonicalJson(exp)) return { rows: [], rowCount: 0 };
      }
      const next = typeof params?.[1] === 'string' ? JSON.parse(params[1]) : params?.[1];
      this.battery_metadata.set(key, structuredClone(next));
      return { rows: [{ key }], rowCount: 1 };
    }

    // battery_metadata INSERT / UPSERT
    if (/^INSERT INTO battery_metadata \(key, data, updated_at\)/i.test(trimmed)) {
      const key = String(params?.[0] ?? '');
      const rawData = params?.[1];
      const parsed = typeof rawData === 'string' ? JSON.parse(rawData) : rawData;
      if (/DO NOTHING/i.test(trimmed) && this.battery_metadata.has(key)) {
        return { rows: [], rowCount: 0 };
      }
      this.battery_metadata.set(key, structuredClone(parsed));
      return { rows: [{ key }], rowCount: 1 };
    }

    // audit_logs
    if (/^INSERT INTO audit_logs/i.test(trimmed)) {
      this.audit_logs.push({ sql: trimmed, params: params ? structuredClone(params) : [] });
      return { rows: [], rowCount: 1 };
    }

    // sync_tombstones
    if (/^SELECT to_regclass/i.test(trimmed)) {
      return { rows: [{ tbl: 'sync_tombstones' }], rowCount: 1 };
    }
    if (/^INSERT INTO sync_tombstones/i.test(trimmed)) {
      const row = {
        id: this.nextTombstoneId++,
        entity_type: params?.[0],
        entity_id: params?.[1],
        branch_id: params?.[2] ?? null,
        category: params?.[3] ?? null,
        deleted_at: new Date().toISOString(),
      };
      this.sync_tombstones.push(row);
      return { rows: [row], rowCount: 1 };
    }

    // Ignore unknown read probes safely with empty result
    if (/^SELECT /i.test(trimmed)) {
      return { rows: [], rowCount: 0 };
    }

    return { rows: [], rowCount: 1 };
  }

  async query(sql: string, params?: any[]): Promise<{ rows: any[]; rowCount: number }> {
    return this.executeSql(0, false, sql, params);
  }

  async connect() {
    const clientId = this.nextClientId++;
    this.checkedOutCount++;
    let inTx = false;
    let txStartSnap: DbSnapshot | null = null;
    const savepoints = new Map<string, DbSnapshot>();

    return {
      query: async (sql: string, params?: any[]) => {
        const trimmed = sql.trim().replace(/\s+/g, ' ');
        if (/^BEGIN$/i.test(trimmed)) {
          inTx = true;
          txStartSnap = this.cloneState(clientId);
          savepoints.clear();
          this.queryLog.push({ clientId, sql: 'BEGIN', inTx: true });
          return { rows: [], rowCount: 0 };
        }
        if (/^COMMIT$/i.test(trimmed)) {
          inTx = false;
          txStartSnap = null;
          savepoints.clear();
          this.commits++;
          this.releaseLocksForClient(clientId);
          this.queryLog.push({ clientId, sql: 'COMMIT', inTx: false });
          return { rows: [], rowCount: 0 };
        }
        if (/^ROLLBACK$/i.test(trimmed)) {
          if (txStartSnap) {
            this.restoreState(txStartSnap, clientId);
          }
          inTx = false;
          txStartSnap = null;
          savepoints.clear();
          this.rollbacks++;
          this.releaseLocksForClient(clientId);
          this.queryLog.push({ clientId, sql: 'ROLLBACK', inTx: false });
          return { rows: [], rowCount: 0 };
        }
        const spMatch = trimmed.match(/^SAVEPOINT (\S+)$/i);
        if (spMatch) {
          savepoints.set(spMatch[1], this.cloneState(clientId));
          this.queryLog.push({ clientId, sql: trimmed, inTx });
          return { rows: [], rowCount: 0 };
        }
        const rSpMatch = trimmed.match(/^ROLLBACK TO SAVEPOINT (\S+)$/i);
        if (rSpMatch) {
          const snap = savepoints.get(rSpMatch[1]);
          if (snap) this.restoreState(snap, clientId);
          this.queryLog.push({ clientId, sql: trimmed, inTx });
          return { rows: [], rowCount: 0 };
        }
        const relSpMatch = trimmed.match(/^RELEASE SAVEPOINT (\S+)$/i);
        if (relSpMatch) {
          savepoints.delete(relSpMatch[1]);
          this.queryLog.push({ clientId, sql: trimmed, inTx });
          return { rows: [], rowCount: 0 };
        }
        return this.executeSql(clientId, inTx, sql, params);
      },
      release: () => {
        if (inTx) {
          if (txStartSnap) this.restoreState(txStartSnap, clientId);
          inTx = false;
          txStartSnap = null;
          savepoints.clear();
          this.releaseLocksForClient(clientId);
        }
        this.checkedOutCount--;
      },
    };
  }

  getClientLockOrder(clientId: number): string[] {
    return this.lockEvents.filter((e) => e.clientId === clientId).map((e) => e.lockKey);
  }

  assertAllClientsFollowCanonicalOrder(): void {
    const byClient = new Map<number, string[]>();
    for (const ev of this.lockEvents) {
      const list = byClient.get(ev.clientId) || [];
      list.push(ev.lockKey);
      byClient.set(ev.clientId, list);
    }
    for (const [clientId, seq] of byClient.entries()) {
      let lastRank = -1;
      for (const key of seq) {
        const rank = CANONICAL_ORDER.indexOf(key);
        if (rank !== -1) {
          assert.ok(
            rank >= lastRank,
            `Client ${clientId} acquired charger lock "${key}" (rank ${rank}) out of canonical order after rank ${lastRank}: [${seq.join(' -> ')}]`
          );
          lastRank = rank;
        }
      }
    }
    assert.equal(this.rawHashtextLockCalls, 0, 'No raw hashtext advisory locks may be executed');
  }

  getActiveLockCount(): number {
    return this.activeAdvisoryLocks.size;
  }
}

let prevDbUrl: string | undefined;
let prevSupabaseUrl: string | undefined;
let prevNodeEnv: string | undefined;

function setupPgMock(): ChargerConcurrencyMockPgPool {
  prevDbUrl = process.env.DATABASE_URL;
  prevSupabaseUrl = process.env.SUPABASE_DB_URL;
  prevNodeEnv = process.env.NODE_ENV;
  process.env.DATABASE_URL = 'postgresql://test:test@localhost:5432/volmo_test';
  delete process.env.SUPABASE_DB_URL;
  process.env.NODE_ENV = 'test';

  const pool = new ChargerConcurrencyMockPgPool();
  pool.battery_metadata.set('charger_boxes', {});
  pool.battery_metadata.set('charger_box_transactions', []);
  pool.battery_metadata.set('charger_serials', {});
  pool.battery_metadata.set('charger_ledgers', {});
  pool.battery_metadata.set('charger_columns', [
    { id: 'chg_48v', name: '48V Standard Charger', capacity: '48V' },
    { id: 'chg_60v', name: '60V Fast Charger', capacity: '60V' },
  ]);
  pool.battery_metadata.set('branch_transfers', []);

  __setDbAdaptersForTesting({
    pgPool: pool,
    isPostgresConnected: true,
    supabaseClient: null,
    isSupabaseReady: false,
    tombstonesTableAvailable: true,
    resetTombstoneCache: true,
  });

  return pool;
}

function teardownPgMock(): void {
  __setDbAdaptersForTesting({
    pgPool: null,
    isPostgresConnected: false,
    supabaseClient: null,
    isSupabaseReady: false,
    tombstonesTableAvailable: null,
    resetTombstoneCache: true,
  });
  if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = prevDbUrl;
  if (prevSupabaseUrl === undefined) delete process.env.SUPABASE_DB_URL;
  else process.env.SUPABASE_DB_URL = prevSupabaseUrl;
  if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = prevNodeEnv;
}

function makeLedgerRecord(date: string, branchId: string, qty: number): DayRecord {
  return {
    date,
    branchId,
    stock: {},
    inStock: { chg_48v: qty },
    inCause: {},
    outStock: {},
    outCause: {},
    transactions: [],
    lastModified: new Date().toISOString(),
  };
}

test('P0-1 Test A: Concurrent box inward preserves all 60 serials, both boxes, and ledger total', async () => {
  const pool = setupPgMock();
  try {
    const firstEntered = createDeferred();
    const allowFirstContinue = createDeferred();
    let firstClientId: number | null = null;
    let paused = false;

    // Deterministic barrier: pause first inward after acquiring locks & reading charger_boxes
    pool.onBeforeQuery = async (sql, _params, clientId) => {
      if (
        !paused &&
        sql.includes('SELECT key, data FROM battery_metadata WHERE key = ANY')
      ) {
        paused = true;
        firstClientId = clientId;
        firstEntered.resolve();
        await allowFirstContinue.promise;
      }
    };

    const p1 = createAndInwardChargerBox(
      {
        boxCode: 'CONC-BOX-A',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('CA-', 30),
        inwardDate: '26/12/2026',
      },
      'user1'
    );

    await firstEntered.promise;

    const p2 = createAndInwardChargerBox(
      {
        boxCode: 'CONC-BOX-B',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('CB-', 30),
        inwardDate: '26/12/2026',
      },
      'user2'
    );

    // Yield microtasks so p2 enters lock wait queue behind p1
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(firstClientId !== null);
    allowFirstContinue.resolve();

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.notEqual(r1.box.boxCode, r2.box.boxCode);

    const [boxes, serials, ledgers] = await Promise.all([
      getChargerBoxes(),
      getAllChargerSerials(),
      getAllChargerLedgers(),
    ]);

    assert.equal(Object.keys(boxes).length, 2);
    assert.equal(Object.keys(serials).length, 60);
    const ledgerKey = getBatteryRecordKey(DEFAULT_BRANCH_ID, '26-12-2026');
    const savedLedger = ledgers[ledgerKey] || ledgers[getBatteryRecordKey(DEFAULT_BRANCH_ID, '26/12/2026')];
    assert.ok(savedLedger, `Expected ledger key in [${Object.keys(ledgers).join(', ')}]`);
    assert.equal(savedLedger.inStock.chg_48v, 60);
    assert.equal(pool.getActiveLockCount(), 0);
    assert.equal(pool.checkedOutCount, 0);
    pool.assertAllClientsFollowCanonicalOrder();
  } finally {
    teardownPgMock();
  }
});

test('P0-1 Test B: Concurrent box outward and individual serial update serialize cleanly with no lost updates', async () => {
  const pool = setupPgMock();
  try {
    const boxA = await createAndInwardChargerBox(
      {
        boxCode: 'CONC-OUT-A',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('BA-', 30),
        inwardDate: '26/12/2026',
      },
      'master'
    );
    const boxB = await createAndInwardChargerBox(
      {
        boxCode: 'CONC-OUT-B',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('BB-', 30),
        inwardDate: '26/12/2026',
      },
      'master'
    );

    const targetSerial = (await getAllChargerSerials())['BB-001'];
    assert.ok(targetSerial);

    const serialDispatched: BatterySerialItem = {
      ...targetSerial,
      status: 'dispatched',
      outwardDate: '26/12/2026',
      outwardCause: 'Dealer Sale',
      outwardPartner: 'Acme EV',
      history: [
        ...(targetSerial.history || []),
        {
          id: 'evt_ind_out_1',
          timestamp: '2026-12-26T08:00:00.000Z',
          date: '26/12/2026',
          type: 'out',
          cause: 'Dealer Sale',
          partner: 'Acme EV',
          branchId: DEFAULT_BRANCH_ID,
          performedBy: 'user_ind',
        },
      ],
    };

    const [outRes, serRes] = await Promise.all([
      outwardChargerBox(
        {
          boxId: boxA.box.id,
          sourceBranchId: DEFAULT_BRANCH_ID,
          mode: 'dispatch',
          date: '26/12/2026',
          partner: 'Customer X',
          purpose: 'Full Box Dispatch',
        },
        'user_box'
      ),
      saveChargerSerialWithStatus(serialDispatched, 'user_ind'),
    ]);

    assert.equal(outRes.persistedToRemote, true);
    assert.equal(serRes.persistedToRemote, true);

    const [boxes, serials, boxTxs] = await Promise.all([
      getChargerBoxes(),
      getAllChargerSerials(),
      getChargerBoxTransactions(),
    ]);

    assert.equal(boxes[boxA.box.id], undefined, 'Fully dispatched empty box must be removed from active boxes');
    assert.equal(boxes[boxB.box.id].status, 'partial');
    assert.equal(serials['BB-001'].status, 'dispatched');
    assert.equal(serials['BA-001'].status, 'dispatched');
    assert.ok(
      boxTxs.some((t) => t.boxId === boxB.box.id && t.transactionType === 'individual_outward'),
      'Individual outward box transaction must not be lost'
    );
    assert.ok(
      boxTxs.some((t) => t.boxId === boxA.box.id && t.transactionType === 'box_outward'),
      'Full box outward transaction must not be lost'
    );
    assert.ok(
      boxTxs.some((t) => t.boxId === boxA.box.id && t.transactionType === 'box_removed'),
      'box_removed audit transaction must be recorded when empty box is removed'
    );
    assert.equal(pool.getActiveLockCount(), 0);
    pool.assertAllClientsFollowCanonicalOrder();
  } finally {
    teardownPgMock();
  }
});

test('P0-1 Test C: Concurrent full-box transfer and normal charger transfer receipt preserve both transfers', async () => {
  const pool = setupPgMock();
  try {
    // Seed a box to transfer and a separate loose charger serial for a normal branch transfer
    const box = await createAndInwardChargerBox(
      {
        boxCode: 'CONC-TRF-BOX',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('TFB-', 30),
        inwardDate: '26/12/2026',
      },
      'master'
    );

    const looseSn = 'LOOSE-TRF-001';
    await saveChargerSerialWithStatus(
      {
        serialNo: looseSn,
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        status: 'in_stock',
        inwardDate: '26/12/2026',
        history: [
          {
            id: 'evt_loose_in',
            timestamp: '2026-12-26T06:00:00.000Z',
            date: '26/12/2026',
            type: 'in',
            cause: 'Initial Stock',
            branchId: DEFAULT_BRANCH_ID,
            performedBy: 'master',
          },
        ],
      },
      'master'
    );

    const normalTrf = await createBranchTransfer(
      {
        fromBranchId: DEFAULT_BRANCH_ID,
        toBranchId: SECONDARY_BRANCH_ID,
        date: '26/12/2026',
        category: 'charger',
        items: [
          {
            modelId: 'chg_48v',
            modelName: '48V Standard Charger',
            quantity: 1,
            serialNos: [looseSn],
          },
        ],
      },
      'master'
    );

    // Run full-box transfer AND normal charger transfer receipt concurrently
    const [boxTrfRes, rcvRes] = await Promise.all([
      outwardChargerBox(
        {
          boxId: box.box.id,
          sourceBranchId: DEFAULT_BRANCH_ID,
          mode: 'transfer',
          destinationBranchId: SECONDARY_BRANCH_ID,
          date: '26/12/2026',
          remarks: 'Box transfer',
        },
        'sender'
      ),
      receiveBranchTransfers(
        [{ transferId: normalTrf.created.id }],
        'Receiver User',
        'receiver'
      ),
    ]);

    assert.equal(boxTrfRes.persistedToRemote, true);
    assert.equal(rcvRes.persistedToRemote, true);
    assert.ok(boxTrfRes.createdTransfer?.id);

    const transfers = await getBranchTransfers();
    const savedNormal = transfers.find((t) => t.id === normalTrf.created.id);
    const savedBoxTrf = transfers.find((t) => t.id === boxTrfRes.createdTransfer!.id);

    assert.ok(savedNormal, 'Normal charger transfer record must exist');
    assert.equal(savedNormal.status, 'received');
    assert.ok(savedBoxTrf, 'Full-box charger transfer record must exist');
    assert.equal(savedBoxTrf.status, 'pending');
    assert.equal((await getChargerBoxes())[box.box.id].status, 'in_transit');
    assert.equal(pool.getActiveLockCount(), 0);
    pool.assertAllClientsFollowCanonicalOrder();
  } finally {
    teardownPgMock();
  }
});

test('P0-1 Test D: Concurrent Excel bulk inward and normal box inward preserve all serials, boxes, and ledger qty', async () => {
  const pool = setupPgMock();
  try {
    const [excelRes, boxRes] = await Promise.all([
      bulkInwardChargerExcel(
        {
          serialNos: makeSerials('EX-', 35),
          boxCodes: ['CONC-EX-BOX-1'],
          modelId: 'chg_48v',
          modelName: '48V Standard Charger',
          branchId: DEFAULT_BRANCH_ID,
          inwardDate: '26/12/2026',
        },
        'excel_user'
      ),
      createAndInwardChargerBox(
        {
          boxCode: 'CONC-NB-BOX-1',
          modelId: 'chg_48v',
          modelName: '48V Standard Charger',
          branchId: DEFAULT_BRANCH_ID,
          serialNos: makeSerials('NB-', 30),
          inwardDate: '26/12/2026',
        },
        'box_user'
      ),
    ]);

    assert.equal(excelRes.persistedToRemote, true);
    assert.equal(boxRes.persistedToRemote, true);

    const [boxes, serials, ledgers] = await Promise.all([
      getChargerBoxes(),
      getAllChargerSerials(),
      getAllChargerLedgers(),
    ]);

    assert.equal(Object.keys(boxes).length, 2);
    assert.equal(Object.keys(serials).length, 65);
    const ledgerKey = getBatteryRecordKey(DEFAULT_BRANCH_ID, '26-12-2026');
    const savedLedger = ledgers[ledgerKey] || ledgers[getBatteryRecordKey(DEFAULT_BRANCH_ID, '26/12/2026')];
    assert.ok(savedLedger, `Expected ledger key in [${Object.keys(ledgers).join(', ')}]`);
    assert.equal(savedLedger.inStock.chg_48v, 65);
    assert.equal(pool.getActiveLockCount(), 0);
    pool.assertAllClientsFollowCanonicalOrder();
  } finally {
    teardownPgMock();
  }
});

test('P0-1 Test E: Concurrent same-ledger updates serialize and preserve both committed deltas', async () => {
  const pool = setupPgMock();
  try {
    const ledgerKey = getBatteryRecordKey(DEFAULT_BRANCH_ID, '26-12-2026');
    const existing = makeLedgerRecord('26-12-2026', DEFAULT_BRANCH_ID, 10);
    existing.transactions = [
      {
        id: 'tx_seed_10',
        timestamp: '2026-12-26T05:00:00.000Z',
        date: '26-12-2026',
        branchId: DEFAULT_BRANCH_ID,
        category: 'charger',
        action: 'in',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        quantity: 10,
        performedBy: 'seed',
      },
    ];
    pool.battery_metadata.set('charger_ledgers', { [ledgerKey]: existing });

    const manualUpdate: DayRecord = {
      ...structuredClone(existing),
      inStock: { chg_48v: 10, chg_60v: 5 },
      transactions: [
        ...existing.transactions,
        {
          id: 'tx_manual_60v_5',
          timestamp: '2026-12-26T07:00:00.000Z',
          date: '26-12-2026',
          branchId: DEFAULT_BRANCH_ID,
          category: 'charger',
          action: 'in',
          modelId: 'chg_60v',
          modelName: '60V Fast Charger',
          quantity: 5,
          performedBy: 'manual_user',
        },
      ],
    };

    const [ledgerRes, boxRes] = await Promise.all([
      saveChargerLedgerWithStatus(manualUpdate, 'manual_user'),
      createAndInwardChargerBox(
        {
          boxCode: 'CONC-LG-BOX-1',
          modelId: 'chg_48v',
          modelName: '48V Standard Charger',
          branchId: DEFAULT_BRANCH_ID,
          serialNos: makeSerials('LG-', 30),
          inwardDate: '26-12-2026',
        },
        'box_user'
      ),
    ]);

    assert.equal(ledgerRes.persistedToRemote, true);
    assert.equal(boxRes.persistedToRemote, true);

    const saved = (await getAllChargerLedgers())[ledgerKey];
    assert.ok(saved);
    assert.equal(saved.inStock.chg_48v, 40, '10 seed + 30 box inward must both be preserved');
    assert.equal(saved.inStock.chg_60v, 5, 'Manual 60V ledger delta must not be overwritten');
    assert.ok(saved.transactions?.some((t) => t.id === 'tx_manual_60v_5'));
    assert.ok(saved.transactions?.some((t) => t.quantity === 30 && t.modelId === 'chg_48v'));
    assert.equal(pool.getActiveLockCount(), 0);
    pool.assertAllClientsFollowCanonicalOrder();
  } finally {
    teardownPgMock();
  }
});

test('P0-1 Test F: Duplicate serial race allows exactly one box inward to commit', async () => {
  const pool = setupPgMock();
  try {
    const sharedSerials = makeSerials('DUPRACE-', 30);

    const settled = await Promise.allSettled([
      createAndInwardChargerBox(
        {
          boxCode: 'CONC-DUP-A',
          modelId: 'chg_48v',
          modelName: '48V Standard Charger',
          branchId: DEFAULT_BRANCH_ID,
          serialNos: sharedSerials,
          inwardDate: '26/12/2026',
        },
        'race_a'
      ),
      createAndInwardChargerBox(
        {
          boxCode: 'CONC-DUP-B',
          modelId: 'chg_48v',
          modelName: '48V Standard Charger',
          branchId: DEFAULT_BRANCH_ID,
          serialNos: sharedSerials,
          inwardDate: '26/12/2026',
        },
        'race_b'
      ),
    ]);

    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    const rejected = settled.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1, 'Exactly one concurrent duplicate inward must succeed');
    assert.equal(rejected.length, 1, 'Exactly one concurrent duplicate inward must reject');

    const [boxes, serials, ledgers] = await Promise.all([
      getChargerBoxes(),
      getAllChargerSerials(),
      getAllChargerLedgers(),
    ]);
    assert.equal(Object.keys(boxes).length, 1);
    assert.equal(Object.keys(serials).length, 30);
    const ledgerKey = getBatteryRecordKey(DEFAULT_BRANCH_ID, '26-12-2026');
    const savedLedger = ledgers[ledgerKey] || ledgers[getBatteryRecordKey(DEFAULT_BRANCH_ID, '26/12/2026')];
    assert.ok(savedLedger, `Expected ledger key in [${Object.keys(ledgers).join(', ')}]`);
    assert.equal(savedLedger.inStock.chg_48v, 30);
    assert.equal(pool.getActiveLockCount(), 0);
    pool.assertAllClientsFollowCanonicalOrder();
  } finally {
    teardownPgMock();
  }
});

test('P0-1 Test G: Failures during box sync or box transfer roll back ALL writes atomically', async () => {
  const pool = setupPgMock();
  try {
    const box = await createAndInwardChargerBox(
      {
        boxCode: 'CONC-RB-BOX-1',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('RB-', 30),
        inwardDate: '26/12/2026',
      },
      'master'
    );

    // G1: Forced PG failure while syncing charger_boxes during individual serial dispatch
    const preSyncSerials = structuredClone(await getAllChargerSerials());
    const preSyncBoxes = structuredClone(await getChargerBoxes());
    const preSyncTxs = structuredClone(await getChargerBoxTransactions());
    const targetSn = preSyncSerials['RB-001'];

    pool.failOnSql = (sql, params) => {
      if (/(?:INSERT INTO|UPDATE)\s+battery_metadata/i.test(sql) && params?.[0] === 'charger_boxes') {
        return new Error('Simulated PostgreSQL failure syncing charger_boxes');
      }
      return null;
    };

    const rollbacksBeforeG1 = pool.rollbacks;
    await assert.rejects(
      () =>
        saveChargerSerialWithStatus(
          {
            ...targetSn,
            status: 'dispatched',
            outwardDate: '26/12/2026',
            outwardCause: 'Should Rollback',
          },
          'user_fail'
        ),
      /charger_boxes|synchronize/i
    );

    assert.ok(pool.rollbacks > rollbacksBeforeG1, 'Transaction must roll back on box sync error');
    assert.equal((await getAllChargerSerials())['RB-001'].status, 'in_stock');
    assert.deepEqual(await getChargerBoxes(), preSyncBoxes);
    assert.equal((await getChargerBoxTransactions()).length, preSyncTxs.length);

    // G2: Forced PG failure during bulkSaveChargerSerialsWithStatus box sync
    const rollbacksBeforeG2 = pool.rollbacks;
    await assert.rejects(
      () =>
        bulkSaveChargerSerialsWithStatus(
          [
            {
              ...preSyncSerials['RB-002'],
              status: 'dispatched',
              outwardDate: '26/12/2026',
              outwardCause: 'Bulk Should Rollback',
            },
          ],
          'user_fail'
        ),
      /charger_boxes|synchronize/i
    );
    assert.ok(pool.rollbacks > rollbacksBeforeG2, 'Bulk transaction must roll back on box sync error');
    assert.equal((await getAllChargerSerials())['RB-002'].status, 'in_stock');

    // G3: Forced PG failure while writing branch_transfers during full-box transfer
    pool.failOnSql = (sql, params) => {
      if (/(?:INSERT INTO|UPDATE)\s+battery_metadata/i.test(sql) && params?.[0] === 'branch_transfers') {
        return new Error('Simulated PostgreSQL failure writing branch_transfers');
      }
      return null;
    };
    const rollbacksBeforeG3 = pool.rollbacks;
    await assert.rejects(
      () =>
        outwardChargerBox(
          {
            boxId: box.box.id,
            sourceBranchId: DEFAULT_BRANCH_ID,
            mode: 'transfer',
            destinationBranchId: SECONDARY_BRANCH_ID,
            date: '26/12/2026',
          },
          'user_fail'
        ),
      /branch_transfers/i
    );
    assert.ok(pool.rollbacks > rollbacksBeforeG3);
    assert.equal((await getChargerBoxes())[box.box.id].status, 'full');
    assert.equal((await getAllChargerSerials())['RB-001'].status, 'in_stock');
    assert.equal((await getBranchTransfers()).length, 0);

    // G4: Verify deleteChargerSerial also follows canonical lock order
    pool.failOnSql = undefined;
    const delRes = await deleteChargerSerial('RB-030');
    assert.equal(delRes.success, true);

    assert.equal(pool.getActiveLockCount(), 0);
    assert.equal(pool.checkedOutCount, 0);
    pool.assertAllClientsFollowCanonicalOrder();
  } finally {
    teardownPgMock();
  }
});
