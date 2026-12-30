import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import express from 'express';
import {
  __setDbAdaptersForTesting,
  hashLockKeyToBigInt,
  deleteBranchTransfer,
  adminDeleteBranchTransferWithUndo,
  createAndInwardChargerBox,
  outwardChargerBox,
  receiveBranchTransfers,
  discardBranchTransfers,
  getBranchTransfers,
  getAllChargerSerials,
  getAllChargerLedgers,
  getChargerBoxes,
  getChargerBoxTransactions,
  type DeleteBranchTransferActor,
} from '../server/db.ts';
import { BRANCHES, DEFAULT_BRANCH_ID, getBatteryRecordKey } from '../src/types/stock.ts';
import type { BranchTransfer, DayRecord } from '../src/types/stock.ts';

const SECONDARY_BRANCH_ID =
  BRANCHES.find((b) => b.id !== DEFAULT_BRANCH_ID)?.id || 'morar';
const THIRD_BRANCH_ID =
  BRANCHES.find((b) => b.id !== DEFAULT_BRANCH_ID && b.id !== SECONDARY_BRANCH_ID)?.id ||
  'thatipur';

const CANONICAL_ORDER = [
  'meta:branch_transfers',
  'atomic:charger_box_store',
  'meta:charger_ledgers',
  'meta:charger_serials',
];

const LOCK_NAMES_BY_ID = new Map<string, string>([
  [hashLockKeyToBigInt('meta:branch_transfers'), 'meta:branch_transfers'],
  [hashLockKeyToBigInt('atomic:charger_box_store'), 'atomic:charger_box_store'],
  [hashLockKeyToBigInt('meta:charger_ledgers'), 'meta:charger_ledgers'],
  [hashLockKeyToBigInt('meta:charger_serials'), 'meta:charger_serials'],
]);

function makeSerials(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => `${prefix}${String(i + 1).padStart(3, '0')}`);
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

class TransferDeleteMockPgPool {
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
  lockEvents: Array<{ clientId: number; lockKey: string }> = [];
  failOnSql?: (sql: string, params?: any[]) => Error | null;
  onBeforeQuery?: (sql: string, params: any[] | undefined, clientId: number) => Promise<void> | void;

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
      if (owner === clientId) this.wakeNextWaiter(lockId);
    }
  }

  private async executeSql(
    clientId: number,
    sql: string,
    params?: any[]
  ): Promise<{ rows: any[]; rowCount: number }> {
    const trimmed = sql.trim().replace(/\s+/g, ' ');
    if (this.onBeforeQuery) {
      await this.onBeforeQuery(trimmed, params, clientId);
    }
    if (this.failOnSql) {
      const err = this.failOnSql(trimmed, params);
      if (err) throw err;
    }

    if (/^SELECT pg_advisory_xact_lock\(\$1::bigint\)$/i.test(trimmed)) {
      const lockId = String(params?.[0] ?? '');
      await this.acquireAdvisoryLock(lockId, clientId);
      this.lockEvents.push({
        clientId,
        lockKey: LOCK_NAMES_BY_ID.get(lockId) || lockId,
      });
      return { rows: [{ pg_advisory_xact_lock: '' }], rowCount: 1 };
    }
    if (/^SELECT 1$/i.test(trimmed)) {
      return { rows: [{ '?column?': 1 }], rowCount: 1 };
    }
    if (/^SELECT key, data FROM battery_metadata WHERE key = ANY\(\$1::text\[\]\)/i.test(trimmed)) {
      const keys = Array.isArray(params?.[0]) ? params![0] : [];
      const rows = keys
        .filter((k: string) => this.battery_metadata.has(k))
        .map((k: string) => ({ key: k, data: structuredClone(this.battery_metadata.get(k)) }));
      return { rows, rowCount: rows.length };
    }
    const singleMeta = trimmed.match(/^SELECT data FROM battery_metadata WHERE key = '([^']+)'$/i);
    if (singleMeta) {
      const key = singleMeta[1];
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
    if (/^UPDATE battery_metadata SET data = \$2(?:::jsonb)?, updated_at = NOW\(\) WHERE key = \$1/i.test(trimmed)) {
      const key = String(params?.[0] ?? '');
      if (!this.battery_metadata.has(key)) return { rows: [], rowCount: 0 };
      if (/IS NOT DISTINCT FROM \$3/i.test(trimmed)) {
        const exp = typeof params?.[2] === 'string' ? JSON.parse(params[2]) : params?.[2];
        if (canonicalJson(this.battery_metadata.get(key)) !== canonicalJson(exp)) {
          return { rows: [], rowCount: 0 };
        }
      }
      const parsed = typeof params?.[1] === 'string' ? JSON.parse(params[1]) : params?.[1];
      this.battery_metadata.set(key, structuredClone(parsed));
      return { rows: [{ key }], rowCount: 1 };
    }
    if (/^INSERT INTO battery_metadata \(key, data, updated_at\)/i.test(trimmed)) {
      const key = String(params?.[0] ?? '');
      const parsed = typeof params?.[1] === 'string' ? JSON.parse(params[1]) : params?.[1];
      if (/DO NOTHING/i.test(trimmed) && this.battery_metadata.has(key)) {
        return { rows: [], rowCount: 0 };
      }
      this.battery_metadata.set(key, structuredClone(parsed));
      return { rows: [{ key }], rowCount: 1 };
    }
    if (/^SELECT data FROM stock_records WHERE date = \$1$/i.test(trimmed)) {
      const date = String(params?.[0] ?? '');
      if (!this.stock_records.has(date)) return { rows: [], rowCount: 0 };
      return { rows: [{ data: structuredClone(this.stock_records.get(date)) }], rowCount: 1 };
    }
    if (/^SELECT (date, )?data FROM stock_records/i.test(trimmed)) {
      const rows = Array.from(this.stock_records.entries()).map(([date, v]) => ({
        date,
        data: structuredClone(v),
      }));
      return { rows, rowCount: rows.length };
    }
    if (/^SELECT data FROM battery_serials/i.test(trimmed)) {
      const rows = Array.from(this.battery_serials.values()).map((v) => ({ data: structuredClone(v) }));
      return { rows, rowCount: rows.length };
    }
    if (/^UPDATE stock_records SET data = \$2(?:::jsonb)?, updated_at = NOW\(\) WHERE date = \$1/i.test(trimmed)) {
      const date = String(params?.[0] ?? '');
      if (!this.stock_records.has(date)) return { rows: [], rowCount: 0 };
      if (/IS NOT DISTINCT FROM \$3/i.test(trimmed)) {
        const exp = typeof params?.[2] === 'string' ? JSON.parse(params[2]) : params?.[2];
        if (canonicalJson(this.stock_records.get(date)) !== canonicalJson(exp)) {
          return { rows: [], rowCount: 0 };
        }
      }
      const parsed = typeof params?.[1] === 'string' ? JSON.parse(params[1]) : params?.[1];
      this.stock_records.set(date, structuredClone(parsed));
      return { rows: [{ date }], rowCount: 1 };
    }
    if (/^INSERT INTO stock_records/i.test(trimmed)) {
      const date = String(params?.[0] ?? '');
      const parsed = typeof params?.[1] === 'string' ? JSON.parse(params[1]) : params?.[1];
      if (/DO NOTHING/i.test(trimmed) && this.stock_records.has(date)) {
        return { rows: [], rowCount: 0 };
      }
      this.stock_records.set(date, structuredClone(parsed));
      return { rows: [{ date }], rowCount: 1 };
    }
    if (/^UPDATE battery_serials SET data = \$2(?:::jsonb)?, updated_at = NOW\(\) WHERE serial_no = \$1/i.test(trimmed)) {
      const sn = String(params?.[0] ?? '');
      if (!this.battery_serials.has(sn)) return { rows: [], rowCount: 0 };
      if (/IS NOT DISTINCT FROM \$3/i.test(trimmed)) {
        const exp = typeof params?.[2] === 'string' ? JSON.parse(params[2]) : params?.[2];
        if (canonicalJson(this.battery_serials.get(sn)) !== canonicalJson(exp)) {
          return { rows: [], rowCount: 0 };
        }
      }
      const parsed = typeof params?.[1] === 'string' ? JSON.parse(params[1]) : params?.[1];
      this.battery_serials.set(sn, structuredClone(parsed));
      return { rows: [{ serial_no: sn }], rowCount: 1 };
    }
    if (/^INSERT INTO battery_serials/i.test(trimmed)) {
      const serialNo = String(params?.[0] ?? '');
      const parsed = typeof params?.[1] === 'string' ? JSON.parse(params[1]) : params?.[1];
      if (/DO NOTHING/i.test(trimmed) && this.battery_serials.has(serialNo)) {
        return { rows: [], rowCount: 0 };
      }
      this.battery_serials.set(serialNo, structuredClone(parsed));
      return { rows: [{ serial_no: serialNo }], rowCount: 1 };
    }
    if (/^DELETE FROM battery_serials WHERE serial_no = \$1/i.test(trimmed)) {
      const sn = String(params?.[0] ?? '');
      if (!this.battery_serials.has(sn)) return { rows: [], rowCount: 0 };
      if (/IS NOT DISTINCT FROM \$2/i.test(trimmed)) {
        const exp = typeof params?.[1] === 'string' ? JSON.parse(params[1]) : params?.[1];
        if (canonicalJson(this.battery_serials.get(sn)) !== canonicalJson(exp)) {
          return { rows: [], rowCount: 0 };
        }
      }
      this.battery_serials.delete(sn);
      return { rows: [{ serial_no: sn }], rowCount: 1 };
    }
    if (/^SELECT to_regclass/i.test(trimmed)) {
      return { rows: [{ tbl: 'sync_tombstones' }], rowCount: 1 };
    }
    if (/^INSERT INTO sync_tombstones/i.test(trimmed)) {
      const row = {
        id: this.nextTombstoneId++,
        entity_type: params?.[0],
        entity_key: params?.[1],
        branch_id: params?.[2] ?? null,
        category: params?.[3] ?? null,
        deleted_at: new Date().toISOString(),
      };
      this.sync_tombstones.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (/^INSERT INTO audit_logs/i.test(trimmed)) {
      this.audit_logs.push({ sql: trimmed, params: params ? structuredClone(params) : [] });
      return { rows: [], rowCount: 1 };
    }
    if (/^SELECT /i.test(trimmed)) {
      return { rows: [], rowCount: 0 };
    }
    return { rows: [], rowCount: 1 };
  }

  async query(sql: string, params?: any[]) {
    return this.executeSql(0, sql, params);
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
          return { rows: [], rowCount: 0 };
        }
        if (/^COMMIT$/i.test(trimmed)) {
          inTx = false;
          txStartSnap = null;
          savepoints.clear();
          this.commits++;
          this.releaseLocksForClient(clientId);
          return { rows: [], rowCount: 0 };
        }
        if (/^ROLLBACK$/i.test(trimmed)) {
          if (txStartSnap) this.restoreState(txStartSnap, clientId);
          inTx = false;
          txStartSnap = null;
          savepoints.clear();
          this.rollbacks++;
          this.releaseLocksForClient(clientId);
          return { rows: [], rowCount: 0 };
        }
        const sp = trimmed.match(/^SAVEPOINT (\S+)$/i);
        if (sp) {
          savepoints.set(sp[1], this.cloneState(clientId));
          return { rows: [], rowCount: 0 };
        }
        const rsp = trimmed.match(/^ROLLBACK TO SAVEPOINT (\S+)$/i);
        if (rsp) {
          const snap = savepoints.get(rsp[1]);
          if (snap) this.restoreState(snap, clientId);
          return { rows: [], rowCount: 0 };
        }
        const rel = trimmed.match(/^RELEASE SAVEPOINT (\S+)$/i);
        if (rel) {
          savepoints.delete(rel[1]);
          return { rows: [], rowCount: 0 };
        }
        return this.executeSql(clientId, sql, params);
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

  assertCanonicalLockOrder(): void {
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
            `Client ${clientId} violated canonical lock order: [${seq.join(' -> ')}]`
          );
          lastRank = rank;
        }
      }
    }
  }
}

let prevDbUrl: string | undefined;
let prevSupaUrl: string | undefined;
let prevNodeEnv: string | undefined;

function setupPgMock(): TransferDeleteMockPgPool {
  prevDbUrl = process.env.DATABASE_URL;
  prevSupaUrl = process.env.SUPABASE_DB_URL;
  prevNodeEnv = process.env.NODE_ENV;
  process.env.DATABASE_URL = 'postgresql://test:test@localhost:5432/volmo_test';
  delete process.env.SUPABASE_DB_URL;
  process.env.NODE_ENV = 'test';

  const pool = new TransferDeleteMockPgPool();
  pool.battery_metadata.set('branch_transfers', []);
  pool.battery_metadata.set('charger_boxes', {});
  pool.battery_metadata.set('charger_box_transactions', []);
  pool.battery_metadata.set('charger_serials', {});
  pool.battery_metadata.set('charger_ledgers', {});
  pool.battery_metadata.set('charger_columns', [
    { id: 'chg_48v', name: '48V Standard Charger', capacity: '48V' },
  ]);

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
  if (prevSupaUrl === undefined) delete process.env.SUPABASE_DB_URL;
  else process.env.SUPABASE_DB_URL = prevSupaUrl;
  if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = prevNodeEnv;
}

function senderActor(
  branchId = DEFAULT_BRANCH_ID,
  categories: Array<any> = ['battery', 'charger', 'vehicle']
): DeleteBranchTransferActor {
  return {
    loginId: `user_${branchId}`,
    role: 'branch',
    allowedBranchIds: [branchId],
    allowedCategories: categories,
  };
}

function masterActor(): DeleteBranchTransferActor {
  return {
    loginId: 'master_user',
    role: 'master',
    allowedBranchIds: BRANCHES.map((b) => b.id),
    allowedCategories: ['battery', 'charger', 'vehicle', 'chassis', 'motor', 'controller'],
  };
}

function makeTransfer(overrides: Partial<BranchTransfer> = {}): BranchTransfer {
  return {
    id: overrides.id || 'trf_p02_1',
    fromBranchId: overrides.fromBranchId || DEFAULT_BRANCH_ID,
    fromBranchName: overrides.fromBranchName || 'Main Branch',
    toBranchId: overrides.toBranchId || SECONDARY_BRANCH_ID,
    toBranchName: overrides.toBranchName || 'Secondary Branch',
    date: overrides.date || '26-12-2026',
    category: overrides.category || 'battery',
    status: overrides.status || 'pending',
    createdAt: overrides.createdAt || '2026-12-26T06:00:00.000Z',
    items: overrides.items || [
      {
        id: 'item_1',
        modelId: 'm1',
        modelName: 'Model 1',
        quantity: 1,
        serialNos: ['BAT-P02-001'],
        received: false,
      },
    ],
    ...overrides,
  };
}

async function withTestHttpServer(
  setupRoutes: (app: express.Express) => void,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const app = express();
  app.use(express.json());
  setupRoutes(app);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  try {
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

test('P0-2 (1-6): HTTP status codes & strict role/branch/category authorization on transfer delete routes', async () => {
  const pool = setupPgMock();
  try {
    pool.battery_metadata.set('branch_transfers', [
      makeTransfer({
        id: 'trf_auth_pending',
        fromBranchId: DEFAULT_BRANCH_ID,
        toBranchId: SECONDARY_BRANCH_ID,
        category: 'battery',
        status: 'pending',
      }),
    ]);

    // Verify real server.ts routes preserve requireAdmin, requireBranchAccess, no TOCTOU pre-read, and no duplicate tombstone
    const serverSrc = fs.readFileSync('server.ts', 'utf-8');
    const adminStart = serverSrc.indexOf("app.delete('/api/admin/transfers/:id'");
    const adminEnd = serverSrc.indexOf("app.get('/api/admin/reconcile-serial-stock/dry-run'", adminStart);
    const adminRoute = serverSrc.slice(adminStart, adminEnd);
    assert.ok(adminRoute.includes('requireAdmin'), 'admin delete must remain protected by requireAdmin');
    assert.equal(adminRoute.includes('recordSyncTombstone('), false);

    const branchStart = serverSrc.indexOf("app.delete('/api/transfers/:id'");
    const branchEnd = serverSrc.indexOf("app.post('/api/backup-permanent'", branchStart);
    const branchRoute = serverSrc.slice(branchStart, branchEnd);
    assert.ok(branchRoute.includes('requireBranchAccess'));
    assert.equal(branchRoute.includes('getBranchTransfers()'), false, 'must not pre-read transfers outside lock');
    assert.ok(branchRoute.includes('requireExisting: true'));
    assert.ok(branchRoute.includes('filteredTransfers'));

    // Mount real handler contracts behind auth middleware checking 401/403/404/200
    await withTestHttpServer(
      (app) => {
        const fakeBranchAuth: express.RequestHandler = (req: any, res, next) => {
          const auth = req.headers.authorization;
          if (!auth) return res.status(401).json({ success: false, error: 'Branch or master login required' });
          if (auth === 'Bearer sender') req.branchAccess = senderActor(DEFAULT_BRANCH_ID);
          else if (auth === 'Bearer receiver') req.branchAccess = senderActor(SECONDARY_BRANCH_ID);
          else if (auth === 'Bearer other') req.branchAccess = senderActor(THIRD_BRANCH_ID);
          else if (auth === 'Bearer wrongcat') req.branchAccess = senderActor(DEFAULT_BRANCH_ID, ['charger']);
          else if (auth === 'Bearer master') req.branchAccess = masterActor();
          else return res.status(401).json({ success: false, error: 'Invalid token' });
          next();
        };
        const fakeAdminAuth: express.RequestHandler = (req, res, next) => {
          if (req.headers.authorization !== 'Bearer admin') {
            return res.status(401).json({ success: false, error: 'Admin authentication required' });
          }
          next();
        };

        app.delete('/api/transfers/:id', fakeBranchAuth, async (req: any, res) => {
          try {
            const delRes = await deleteBranchTransfer(String(req.params.id || '').trim(), {
              actor: req.branchAccess,
              requireExisting: true,
            });
            res.json({ success: true, data: delRes.transfers });
          } catch (err: any) {
            const status = [400, 403, 404, 409, 503].includes(err?.statusCode) ? err.statusCode : 500;
            res.status(status).json({ success: false, error: err.message });
          }
        });

        app.delete('/api/admin/transfers/:id', fakeAdminAuth, async (req, res) => {
          try {
            const delRes = await adminDeleteBranchTransferWithUndo(String(req.params.id || '').trim(), 'admin_test');
            res.json({ success: true, updatedRecordsCount: delRes.updatedRecords.length });
          } catch (err: any) {
            const status = [400, 403, 404, 409, 503].includes(err?.statusCode) ? err.statusCode : 500;
            res.status(status).json({ success: false, error: err.message });
          }
        });
      },
      async (baseUrl) => {
        // 1. Unknown transfer ID returns 404
        const r404 = await fetch(`${baseUrl}/api/transfers/does-not-exist`, {
          method: 'DELETE',
          headers: { Authorization: 'Bearer sender' },
        });
        assert.equal(r404.status, 404);

        // 2. Unauthenticated deletion returns 401
        const r401 = await fetch(`${baseUrl}/api/transfers/trf_auth_pending`, { method: 'DELETE' });
        assert.equal(r401.status, 401);

        // 3. Invalid token cannot delete a transfer
        const rInvalid = await fetch(`${baseUrl}/api/transfers/trf_auth_pending`, {
          method: 'DELETE',
          headers: { Authorization: 'Bearer forged-token' },
        });
        assert.equal(rInvalid.status, 401);

        // 4. Cross-branch & receiver-only & wrong-category users get generic 403 without leaking transfer data
        for (const token of ['receiver', 'other', 'wrongcat']) {
          const r403 = await fetch(`${baseUrl}/api/transfers/trf_auth_pending`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` },
          });
          assert.equal(r403.status, 403, `token ${token} must receive 403`);
          const body = (await r403.json()) as any;
          assert.equal(body.error, 'Access denied for this transfer');
          assert.equal(JSON.stringify(body).includes('BAT-P02-001'), false);
          assert.equal(JSON.stringify(body).includes(DEFAULT_BRANCH_ID), false);
        }

        // 5. Branch user cannot invoke admin undo
        const rAdminDeny = await fetch(`${baseUrl}/api/admin/transfers/trf_auth_pending`, {
          method: 'DELETE',
          headers: { Authorization: 'Bearer sender' },
        });
        assert.equal(rAdminDeny.status, 401);

        // Transfer must still exist intact after all rejected attempts
        assert.equal((await getBranchTransfers()).length, 1);

        // 6. Authorized admin undo returns 200 and deletes the transfer
        const rAdminOk = await fetch(`${baseUrl}/api/admin/transfers/trf_auth_pending`, {
          method: 'DELETE',
          headers: { Authorization: 'Bearer admin' },
        });
        assert.equal(rAdminOk.status, 200);
        assert.equal((await getBranchTransfers()).length, 0);

        // Unknown admin delete returns 404
        const rAdmin404 = await fetch(`${baseUrl}/api/admin/transfers/trf_auth_pending`, {
          method: 'DELETE',
          headers: { Authorization: 'Bearer admin' },
        });
        assert.equal(rAdmin404.status, 404);
      }
    );

    assert.equal(pool.checkedOutCount, 0);
  } finally {
    teardownPgMock();
  }
});

test('P0-2 (7, 8, 10, 11): Lifecycle safety, pending sender delete, associated ledger guard, and no double reversal', async () => {
  const pool = setupPgMock();
  try {
    const ledgerKey = getBatteryRecordKey(DEFAULT_BRANCH_ID, '26-12-2026');
    const ledger: DayRecord = {
      date: '26-12-2026',
      branchId: DEFAULT_BRANCH_ID,
      stock: { m1: 5 },
      inStock: {},
      inCause: {},
      outStock: { m1: -1 },
      outCause: { m1: 'Transfer trf_with_ledger' },
      transactions: [
        {
          id: 'tx_out_trf_with_ledger',
          timestamp: '2026-12-26T06:00:05.000Z',
          date: '26-12-26',
          branchId: DEFAULT_BRANCH_ID,
          category: 'battery',
          action: 'out',
          modelId: 'm1',
          modelName: 'Model 1',
          quantity: -1,
          cause: 'Sent via trf_with_ledger',
          serialNos: ['BAT-LDG-001'],
          performedBy: 'sender',
        },
      ],
      lastModified: '2026-12-26T06:00:05.000Z',
    };
    pool.stock_records.set(ledgerKey, ledger);

    pool.battery_metadata.set('branch_transfers', [
      makeTransfer({
        id: 'trf_received',
        status: 'received',
        items: [{ id: 'i1', modelId: 'm1', modelName: 'Model 1', quantity: 1, serialNos: ['BAT-RCV-1'], received: true }],
      }),
      makeTransfer({
        id: 'trf_partial',
        status: 'partial',
        items: [{ id: 'i2', modelId: 'm1', modelName: 'Model 1', quantity: 1, serialNos: ['BAT-PRT-1'], received: true }],
      }),
      makeTransfer({
        id: 'trf_discard_return',
        status: 'pending',
        isDiscardReturn: true,
        returnedFromTransferId: 'trf_orig',
      }),
      makeTransfer({
        id: 'trf_with_ledger',
        status: 'pending',
        items: [{ id: 'i3', modelId: 'm1', modelName: 'Model 1', quantity: 1, serialNos: ['BAT-LDG-001'], received: false }],
      }),
      makeTransfer({
        id: 'trf_clean_pending',
        status: 'pending',
        items: [{ id: 'i4', modelId: 'm1', modelName: 'Model 1', quantity: 1, serialNos: ['BAT-CLN-001'], received: false }],
      }),
    ]);

    // 7. Received, partial, and discard-return transfers are blocked on direct delete (even for master!)
    for (const id of ['trf_received', 'trf_partial', 'trf_discard_return']) {
      await assert.rejects(
        () => deleteBranchTransfer(id, { actor: masterActor(), requireExisting: true }),
        (err: any) => err?.statusCode === 409
      );
    }

    // 10. Pending transfer with associated ledger outward transaction is blocked on direct delete
    await assert.rejects(
      () => deleteBranchTransfer('trf_with_ledger', { actor: senderActor(), requireExisting: true }),
      (err: any) => err?.statusCode === 409
    );

    // Verify none of the protected transfers were deleted
    assert.equal((await getBranchTransfers()).length, 5);

    // 8. Clean pending transfer can be deleted by authorized sender
    const delOk = await deleteBranchTransfer('trf_clean_pending', {
      actor: senderActor(),
      requireExisting: true,
    });
    assert.equal(delOk.persistedToRemote, true);
    assert.equal(delOk.deleted?.id, 'trf_clean_pending');
    assert.equal((await getBranchTransfers()).length, 4);
    assert.equal(
      pool.sync_tombstones.filter((t) => t.entity_type === 'transfer' && t.entity_key === 'trf_clean_pending').length,
      1
    );

    // 11. Repeated deletion throws 404 and does NOT emit duplicate tombstones or ledger adjustments
    await assert.rejects(
      () => deleteBranchTransfer('trf_clean_pending', { actor: senderActor(), requireExisting: true }),
      (err: any) => err?.statusCode === 404
    );
    assert.equal(
      pool.sync_tombstones.filter((t) => t.entity_type === 'transfer' && t.entity_key === 'trf_clean_pending').length,
      1
    );

    // Repeated admin undo on trf_with_ledger reverses ledger ONCE and rejects second call with 404
    const undo1 = await adminDeleteBranchTransferWithUndo('trf_with_ledger', 'superadmin');
    assert.equal(undo1.persistedToRemote, true);
    assert.equal(pool.stock_records.get(ledgerKey).outStock.m1, 0);
    await assert.rejects(
      () => adminDeleteBranchTransferWithUndo('trf_with_ledger', 'superadmin'),
      (err: any) => err?.statusCode === 404
    );
    assert.equal(pool.stock_records.get(ledgerKey).outStock.m1, 0, 'second undo must NOT double-reverse');
    assert.equal(pool.checkedOutCount, 0);
  } finally {
    teardownPgMock();
  }
});

test('P0-2 (9): Full charger box transfer deletion preserves box, serial, transaction history, and ledger consistency', async () => {
  const pool = setupPgMock();
  try {
    const box = await createAndInwardChargerBox(
      {
        boxCode: 'P02-FBX-BOX-1',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('FBX-', 30),
        inwardDate: '26-12-2026',
      },
      'master'
    );

    const trfOut = await outwardChargerBox(
      {
        boxId: box.box.id,
        sourceBranchId: DEFAULT_BRANCH_ID,
        mode: 'transfer',
        destinationBranchId: SECONDARY_BRANCH_ID,
        date: '26-12-2026',
      },
      'sender'
    );
    const boxTransferId = trfOut.createdTransfer!.id;
    assert.equal((await getChargerBoxes())[box.box.id].status, 'in_transit');

    // Direct branch/master delete on full-box transfer MUST fail with 409
    await assert.rejects(
      () => deleteBranchTransfer(boxTransferId, { actor: masterActor(), requireExisting: true }),
      (err: any) => err?.statusCode === 409
    );
    assert.equal((await getChargerBoxes())[box.box.id].status, 'in_transit');

    // Pending full-box admin undo atomically restores box, all 30 serials, ledger, AND preserves box tx history
    const preUndoTxCount = (await getChargerBoxTransactions()).length;
    const undoRes = await adminDeleteBranchTransferWithUndo(boxTransferId, 'admin_box_undo');
    assert.equal(undoRes.persistedToRemote, true);

    const boxesAfter = await getChargerBoxes();
    assert.equal(boxesAfter[box.box.id].status, 'full');
    assert.equal(boxesAfter[box.box.id].activeTransferId, undefined);

    const serialsAfter = await getAllChargerSerials();
    for (const sn of makeSerials('FBX-', 30)) {
      assert.equal(serialsAfter[sn].status, 'in_stock');
      assert.equal(serialsAfter[sn].branchId, DEFAULT_BRANCH_ID);
      assert.ok((serialsAfter[sn].history || []).length >= 3, 'prior serial history must be preserved');
    }

    const txsAfter = await getChargerBoxTransactions();
    assert.equal(txsAfter.length, preUndoTxCount + 1, 'box transaction history must be appended, never deleted');
    assert.equal(txsAfter[0].transactionType, 'box_transfer_reject');

    const ledgersAfter = await getAllChargerLedgers();
    const lKey = getBatteryRecordKey(DEFAULT_BRANCH_ID, '26-12-2026');
    assert.equal(ledgersAfter[lKey].outStock.chg_48v, 0, 'source ledger outward delta must be reversed');

    // Create another full-box transfer, RECEIVE it, and verify admin undo refuses (409)
    const trfOut2 = await outwardChargerBox(
      {
        boxId: box.box.id,
        sourceBranchId: DEFAULT_BRANCH_ID,
        mode: 'transfer',
        destinationBranchId: SECONDARY_BRANCH_ID,
        date: '26-12-2026',
      },
      'sender'
    );
    const boxTransferId2 = trfOut2.createdTransfer!.id;
    await receiveBranchTransfers([{ transferId: boxTransferId2 }], 'Receiver', 'receiver');

    await assert.rejects(
      () => adminDeleteBranchTransferWithUndo(boxTransferId2, 'admin_box_undo'),
      (err: any) => err?.statusCode === 409
    );
    assert.equal((await getBranchTransfers()).some((t) => t.id === boxTransferId2), true);

    pool.assertCanonicalLockOrder();
    assert.equal(pool.checkedOutCount, 0);
  } finally {
    teardownPgMock();
  }
});

test('P0-2 (12, 13): Concurrent delete vs receive and delete vs discard cannot corrupt transfer state', async () => {
  const pool = setupPgMock();
  try {
    // 12. Concurrent delete vs receive (receive enters lock first)
    pool.battery_metadata.set('branch_transfers', [
      makeTransfer({
        id: 'trf_race_rcv',
        fromBranchId: DEFAULT_BRANCH_ID,
        toBranchId: SECONDARY_BRANCH_ID,
        status: 'pending',
      }),
      makeTransfer({
        id: 'trf_race_disc',
        fromBranchId: DEFAULT_BRANCH_ID,
        toBranchId: SECONDARY_BRANCH_ID,
        status: 'pending',
      }),
    ]);

    const rcvEntered = createDeferred();
    const allowRcvFinish = createDeferred();
    let paused = false;
    pool.onBeforeQuery = async (sql) => {
      if (!paused && sql.includes("SELECT data FROM battery_metadata WHERE key = 'branch_transfers'")) {
        paused = true;
        rcvEntered.resolve();
        await allowRcvFinish.promise;
      }
    };

    const pReceive = receiveBranchTransfers([{ transferId: 'trf_race_rcv' }], 'Rcv', 'receiver');
    await rcvEntered.promise;
    const pDeleteAfterRcv = deleteBranchTransfer('trf_race_rcv', {
      actor: senderActor(),
      requireExisting: true,
    });
    await Promise.resolve();
    allowRcvFinish.resolve();

    const [rcvOut, delOut] = await Promise.allSettled([pReceive, pDeleteAfterRcv]);
    assert.equal(rcvOut.status, 'fulfilled');
    assert.equal(delOut.status, 'rejected');
    assert.equal((delOut as PromiseRejectedResult).reason?.statusCode, 409);

    const savedRcv = (await getBranchTransfers()).find((t) => t.id === 'trf_race_rcv');
    assert.equal(savedRcv?.status, 'received', 'received transfer must survive racing delete');

    // 13. Concurrent delete vs discard (discard enters lock first)
    pool.onBeforeQuery = undefined;
    const discEntered = createDeferred();
    const allowDiscFinish = createDeferred();
    let pausedDisc = false;
    pool.onBeforeQuery = async (sql) => {
      if (!pausedDisc && sql.includes("SELECT data FROM battery_metadata WHERE key = 'branch_transfers'")) {
        pausedDisc = true;
        discEntered.resolve();
        await allowDiscFinish.promise;
      }
    };

    const pDiscard = discardBranchTransfers(
      [{ transferId: 'trf_race_disc' }],
      'Disc',
      'Damaged',
      'receiver'
    );
    await discEntered.promise;
    const pDeleteAfterDisc = deleteBranchTransfer('trf_race_disc', {
      actor: senderActor(),
      requireExisting: true,
    });
    await Promise.resolve();
    allowDiscFinish.resolve();

    const [discOut, delAfterDisc] = await Promise.allSettled([pDiscard, pDeleteAfterDisc]);
    assert.equal(discOut.status, 'fulfilled');
    assert.equal(delAfterDisc.status, 'rejected');
    assert.equal((delAfterDisc as PromiseRejectedResult).reason?.statusCode, 409);

    const savedDisc = (await getBranchTransfers()).find((t) => t.id === 'trf_race_disc');
    assert.ok(savedDisc, 'discarded transfer must survive racing delete');
    assert.equal(savedDisc.items[0].discarded, true);

    pool.assertCanonicalLockOrder();
    assert.equal(pool.checkedOutCount, 0);
  } finally {
    teardownPgMock();
  }
});

test('P0-2 (14): Failure during deletion or pending full-box undo rolls back ALL writes atomically', async () => {
  const pool = setupPgMock();
  try {
    // A. Tombstone failure during normal pending transfer delete rolls back transfer deletion
    pool.battery_metadata.set('branch_transfers', [
      makeTransfer({ id: 'trf_rb_pending', status: 'pending' }),
    ]);
    pool.failOnSql = (sql) =>
      /^INSERT INTO sync_tombstones/i.test(sql) ? new Error('Simulated tombstone write failure') : null;

    const failDel = await deleteBranchTransfer('trf_rb_pending', {
      actor: senderActor(),
      requireExisting: true,
    });
    assert.equal(failDel.persistedToRemote, false);
    assert.equal((await getBranchTransfers()).some((t) => t.id === 'trf_rb_pending'), true);

    // B. Tombstone failure during pending full-box undo rolls back box, serials, box tx, ledger, and transfer
    pool.failOnSql = undefined;
    const box = await createAndInwardChargerBox(
      {
        boxCode: 'P02-RBF-BOX-1',
        modelId: 'chg_48v',
        modelName: '48V Standard Charger',
        branchId: DEFAULT_BRANCH_ID,
        serialNos: makeSerials('RBF-', 30),
        inwardDate: '26-12-2026',
      },
      'master'
    );
    const trfBox = await outwardChargerBox(
      {
        boxId: box.box.id,
        sourceBranchId: DEFAULT_BRANCH_ID,
        mode: 'transfer',
        destinationBranchId: SECONDARY_BRANCH_ID,
        date: '26-12-2026',
      },
      'sender'
    );
    const boxTxCountBefore = (await getChargerBoxTransactions()).length;

    pool.failOnSql = (sql) =>
      /^INSERT INTO sync_tombstones/i.test(sql) ? new Error('Simulated full-box tombstone failure') : null;

    await assert.rejects(
      () => adminDeleteBranchTransferWithUndo(trfBox.createdTransfer!.id, 'admin_rb'),
      (err: any) => err?.code === 'PG_TRANSACTION_ABORTED'
    );
    assert.equal((await getChargerBoxes())[box.box.id].status, 'in_transit');
    assert.equal((await getChargerBoxes())[box.box.id].activeTransferId, trfBox.createdTransfer!.id);
    assert.equal((await getAllChargerSerials())['RBF-001'].status, 'dispatched');
    assert.equal((await getChargerBoxTransactions()).length, boxTxCountBefore);
    assert.equal((await getBranchTransfers()).some((t) => t.id === trfBox.createdTransfer!.id), true);

    pool.assertCanonicalLockOrder();
    assert.equal(pool.checkedOutCount, 0);
  } finally {
    teardownPgMock();
  }
});
