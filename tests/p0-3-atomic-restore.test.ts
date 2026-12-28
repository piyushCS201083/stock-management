import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  __setDbAdaptersForTesting,
  __setLocalDataFileForTesting,
  __setRestoreAdaptersForTesting,
  hashLockKeyToBigInt,
  restoreFullDatabaseSnapshot,
  saveChargerLedgerWithStatus,
  saveRecordWithStatus,
  writeJsonFileAtomically,
} from '../server/db.ts';
import {
  __setBackupDirForTesting,
  readCloudSpaceSnapshot,
  uploadSnapshotToCloudSpace,
  verifyBackupIntegrity,
  verifySha256Hex,
} from '../server/cloudinary.ts';
import { computeSha256Hex } from '../server/security.ts';

interface TxSnapshot {
  stock_records: Map<string, any>;
  battery_serials: Map<string, any>;
  battery_metadata: Map<string, any>;
  sync_tombstones: Array<any>;
  audit_logs: Array<any>;
  nextTombstoneId: number;
  clientAdvisoryLocks: Set<string>;
}

class TransactionalRestoreMockPgPool {
  stock_records = new Map<string, any>();
  battery_serials = new Map<string, any>();
  battery_metadata = new Map<string, any>();
  sync_tombstones: Array<any> = [];
  audit_logs: Array<any> = [];
  nextTombstoneId = 1;

  private activeAdvisoryLocks = new Map<string, number>();
  private lockWaiters = new Map<string, Array<() => void>>();
  private tableWriteLockOwner: number | null = null;
  private tableWriteWaiters: Array<() => void> = [];

  checkedOutCount = 0;
  totalCheckouts = 0;
  totalReleases = 0;
  commits = 0;
  rollbacks = 0;
  lockTableCalls = 0;
  writeClientIds = new Set<number>();
  queryLog: Array<{ clientId: number; sql: string; params?: any[]; inTx: boolean }> = [];
  failOnSql?: (sql: string, params?: any[]) => Error | null;
  onAfterBegin?: (clientId: number) => void;
  private nextClientId = 1;

  private cloneState(clientId: number): TxSnapshot {
    const clientAdvisoryLocks = new Set<string>();
    for (const [lockId, owner] of this.activeAdvisoryLocks.entries()) {
      if (owner === clientId) clientAdvisoryLocks.add(lockId);
    }
    return {
      stock_records: new Map(Array.from(this.stock_records.entries()).map(([k, v]) => [k, structuredClone(v)])),
      battery_serials: new Map(Array.from(this.battery_serials.entries()).map(([k, v]) => [k, structuredClone(v)])),
      battery_metadata: new Map(Array.from(this.battery_metadata.entries()).map(([k, v]) => [k, structuredClone(v)])),
      sync_tombstones: structuredClone(this.sync_tombstones),
      audit_logs: structuredClone(this.audit_logs),
      nextTombstoneId: this.nextTombstoneId,
      clientAdvisoryLocks,
    };
  }

  private restoreState(snap: TxSnapshot, clientId?: number): void {
    this.stock_records = snap.stock_records;
    this.battery_serials = snap.battery_serials;
    this.battery_metadata = snap.battery_metadata;
    this.sync_tombstones = snap.sync_tombstones;
    this.audit_logs = snap.audit_logs;
    this.nextTombstoneId = snap.nextTombstoneId;
    if (clientId !== undefined) {
      for (const [lockId, owner] of Array.from(this.activeAdvisoryLocks.entries())) {
        if (owner === clientId && !snap.clientAdvisoryLocks.has(lockId)) {
          this.activeAdvisoryLocks.delete(lockId);
          this.wakeLockWaiters(lockId);
        }
      }
    }
  }

  private wakeLockWaiters(lockId: string): void {
    const waiters = this.lockWaiters.get(lockId);
    if (!waiters || waiters.length === 0) return;
    const next = waiters.shift()!;
    if (waiters.length === 0) this.lockWaiters.delete(lockId);
    next();
  }

  private async acquireAdvisoryLock(clientId: number, lockId: string): Promise<void> {
    while (this.activeAdvisoryLocks.has(lockId) && this.activeAdvisoryLocks.get(lockId) !== clientId) {
      await new Promise<void>((resolve) => {
        const list = this.lockWaiters.get(lockId) || [];
        list.push(resolve);
        this.lockWaiters.set(lockId, list);
      });
    }
    this.activeAdvisoryLocks.set(lockId, clientId);
  }

  private releaseAllLocksForClient(clientId: number): void {
    for (const [lockId, owner] of Array.from(this.activeAdvisoryLocks.entries())) {
      if (owner === clientId) {
        this.activeAdvisoryLocks.delete(lockId);
        this.wakeLockWaiters(lockId);
      }
    }
    if (this.tableWriteLockOwner === clientId) {
      this.tableWriteLockOwner = null;
      const waiters = this.tableWriteWaiters.splice(0);
      for (const w of waiters) w();
    }
  }

  private async waitForTableWriteLock(clientId: number): Promise<void> {
    while (this.tableWriteLockOwner !== null && this.tableWriteLockOwner !== clientId) {
      await new Promise<void>((resolve) => {
        this.tableWriteWaiters.push(resolve);
      });
    }
  }

  private execQuery(sql: string, params: any[] = [], clientId: number, inTx: boolean): { rows: any[]; rowCount: number } {
    const trimmed = sql.trim();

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

    if (/^UPDATE\s+stock_records\s+SET\s+data\s*=\s*\$2(?:::jsonb)?,\s*updated_at\s*=\s*NOW\(\)\s+WHERE\s+date\s*=\s*\$1/i.test(trimmed)) {
      this.writeClientIds.add(clientId);
      const key = String(params[0]);
      if (!this.stock_records.has(key)) return { rows: [], rowCount: 0 };
      if (/IS NOT DISTINCT FROM \$3/i.test(trimmed)) {
        const exp = typeof params[2] === 'string' ? JSON.parse(params[2]) : params[2];
        if (canonicalJson(this.stock_records.get(key)) !== canonicalJson(exp)) {
          return { rows: [], rowCount: 0 };
        }
      }
      const data = typeof params[1] === 'string' ? JSON.parse(params[1]) : params[1];
      this.stock_records.set(key, structuredClone(data));
      return { rows: [{ date: key }], rowCount: 1 };
    }
    if (/^INSERT INTO stock_records/i.test(trimmed)) {
      this.writeClientIds.add(clientId);
      const key = String(params[0]);
      if (/DO NOTHING/i.test(trimmed) && this.stock_records.has(key)) {
        return { rows: [], rowCount: 0 };
      }
      const data = typeof params[1] === 'string' ? JSON.parse(params[1]) : params[1];
      this.stock_records.set(key, structuredClone(data));
      return { rows: [{ date: key }], rowCount: 1 };
    }
    if (/^DELETE FROM stock_records$/i.test(trimmed)) {
      this.writeClientIds.add(clientId);
      const count = this.stock_records.size;
      this.stock_records.clear();
      return { rows: [], rowCount: count };
    }
    if (/^SELECT date, data FROM stock_records/i.test(trimmed)) {
      const rows = Array.from(this.stock_records.entries()).map(([date, data]) => ({
        date,
        data: structuredClone(data),
      }));
      return { rows, rowCount: rows.length };
    }
    if (/^SELECT data FROM stock_records WHERE date = \$1/i.test(trimmed)) {
      const val = this.stock_records.get(String(params[0]));
      return val ? { rows: [{ data: structuredClone(val) }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (/^UPDATE\s+battery_serials\s+SET\s+data\s*=\s*\$2(?:::jsonb)?,\s*updated_at\s*=\s*NOW\(\)\s+WHERE\s+serial_no\s*=\s*\$1/i.test(trimmed)) {
      this.writeClientIds.add(clientId);
      const sn = String(params[0]);
      if (!this.battery_serials.has(sn)) return { rows: [], rowCount: 0 };
      if (/IS NOT DISTINCT FROM \$3/i.test(trimmed)) {
        const exp = typeof params[2] === 'string' ? JSON.parse(params[2]) : params[2];
        if (canonicalJson(this.battery_serials.get(sn)) !== canonicalJson(exp)) {
          return { rows: [], rowCount: 0 };
        }
      }
      const data = typeof params[1] === 'string' ? JSON.parse(params[1]) : params[1];
      this.battery_serials.set(sn, structuredClone(data));
      return { rows: [{ serial_no: sn }], rowCount: 1 };
    }
    if (/^INSERT INTO battery_serials/i.test(trimmed)) {
      this.writeClientIds.add(clientId);
      const sn = String(params[0]);
      if (/DO NOTHING/i.test(trimmed) && this.battery_serials.has(sn)) {
        return { rows: [], rowCount: 0 };
      }
      const data = typeof params[1] === 'string' ? JSON.parse(params[1]) : params[1];
      this.battery_serials.set(sn, structuredClone(data));
      return { rows: [{ serial_no: sn }], rowCount: 1 };
    }
    if (/^DELETE FROM battery_serials$/i.test(trimmed)) {
      this.writeClientIds.add(clientId);
      const count = this.battery_serials.size;
      this.battery_serials.clear();
      return { rows: [], rowCount: count };
    }
    if (/^SELECT serial_no, data FROM battery_serials/i.test(trimmed)) {
      const rows = Array.from(this.battery_serials.entries()).map(([serial_no, data]) => ({
        serial_no,
        data: structuredClone(data),
      }));
      return { rows, rowCount: rows.length };
    }
    if (/^UPDATE\s+battery_metadata\s+SET\s+data\s*=\s*\$2(?:::jsonb)?,\s*updated_at\s*=\s*NOW\(\)\s+WHERE\s+key\s*=\s*\$1/i.test(trimmed)) {
      this.writeClientIds.add(clientId);
      const key = String(params[0]);
      if (!this.battery_metadata.has(key)) return { rows: [], rowCount: 0 };
      if (/IS NOT DISTINCT FROM \$3/i.test(trimmed)) {
        const exp = typeof params[2] === 'string' ? JSON.parse(params[2]) : params[2];
        if (canonicalJson(this.battery_metadata.get(key)) !== canonicalJson(exp)) {
          return { rows: [], rowCount: 0 };
        }
      }
      const data = typeof params[1] === 'string' ? JSON.parse(params[1]) : params[1];
      this.battery_metadata.set(key, structuredClone(data));
      return { rows: [{ key }], rowCount: 1 };
    }
    if (/^INSERT INTO battery_metadata/i.test(trimmed)) {
      this.writeClientIds.add(clientId);
      const key = String(params[0]);
      if (/DO NOTHING/i.test(trimmed) && this.battery_metadata.has(key)) {
        return { rows: [], rowCount: 0 };
      }
      const data = typeof params[1] === 'string' ? JSON.parse(params[1]) : params[1];
      this.battery_metadata.set(key, structuredClone(data));
      return { rows: [{ key }], rowCount: 1 };
    }
    if (/^SELECT key, data FROM battery_metadata WHERE key = ANY/i.test(trimmed)) {
      const keys = Array.isArray(params[0]) ? params[0].map(String) : [];
      const rows = keys
        .filter((k) => this.battery_metadata.has(k))
        .map((k) => ({ key: k, data: structuredClone(this.battery_metadata.get(k)) }));
      return { rows, rowCount: rows.length };
    }
    if (/^SELECT data FROM battery_metadata WHERE key = \$1/i.test(trimmed)) {
      const key = String(params[0]);
      if (!this.battery_metadata.has(key)) return { rows: [], rowCount: 0 };
      return { rows: [{ data: structuredClone(this.battery_metadata.get(key)) }], rowCount: 1 };
    }
    if (/^INSERT INTO sync_tombstones/i.test(trimmed)) {
      const row = {
        id: this.nextTombstoneId++,
        entity_type: params[0],
        entity_id: params[1],
        category: params[2],
        branch_id: params[3],
        deleted_at: new Date().toISOString(),
        inTx,
      };
      this.sync_tombstones.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (/^SELECT 1/i.test(trimmed)) {
      return { rows: [{ '?column?': 1 }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }

  async query(sql: string, params: any[] = []): Promise<{ rows: any[]; rowCount: number }> {
    const trimmed = sql.trim();
    const err = this.failOnSql?.(trimmed, params);
    if (err) throw err;
    if (/^(INSERT|UPDATE|DELETE)/i.test(trimmed)) {
      await this.waitForTableWriteLock(-1);
    }
    this.queryLog.push({ clientId: 0, sql: trimmed, params, inTx: false });
    return this.execQuery(trimmed, params, 0, false);
  }

  async connect() {
    const clientId = this.nextClientId++;
    this.checkedOutCount++;
    this.totalCheckouts++;
    let inTx = false;
    let txStartSnap: TxSnapshot | null = null;
    const savepoints = new Map<string, TxSnapshot>();
    let released = false;

    return {
      query: async (sql: string, params: any[] = []) => {
        const trimmed = sql.trim();
        this.queryLog.push({ clientId, sql: trimmed, params, inTx });

        if (trimmed === 'BEGIN') {
          inTx = true;
          txStartSnap = this.cloneState(clientId);
          savepoints.clear();
          this.onAfterBegin?.(clientId);
          return { rows: [], rowCount: 0 };
        }
        if (trimmed === 'COMMIT') {
          inTx = false;
          txStartSnap = null;
          savepoints.clear();
          this.commits++;
          this.releaseAllLocksForClient(clientId);
          return { rows: [], rowCount: 0 };
        }
        if (trimmed === 'ROLLBACK') {
          if (txStartSnap) this.restoreState(txStartSnap);
          inTx = false;
          txStartSnap = null;
          savepoints.clear();
          this.rollbacks++;
          this.releaseAllLocksForClient(clientId);
          return { rows: [], rowCount: 0 };
        }
        const spMatch = trimmed.match(/^SAVEPOINT\s+([a-zA-Z0-9_]+)$/i);
        if (spMatch) {
          savepoints.set(spMatch[1], this.cloneState(clientId));
          return { rows: [], rowCount: 0 };
        }
        const rbSpMatch = trimmed.match(/^ROLLBACK TO SAVEPOINT\s+([a-zA-Z0-9_]+)$/i);
        if (rbSpMatch) {
          const snap = savepoints.get(rbSpMatch[1]);
          if (snap) this.restoreState(snap, clientId);
          return { rows: [], rowCount: 0 };
        }
        const relSpMatch = trimmed.match(/^RELEASE SAVEPOINT\s+([a-zA-Z0-9_]+)$/i);
        if (relSpMatch) {
          savepoints.delete(relSpMatch[1]);
          return { rows: [], rowCount: 0 };
        }
        if (/^LOCK TABLE\s+stock_records,\s*battery_serials,\s*battery_metadata\s+IN SHARE ROW EXCLUSIVE MODE$/i.test(trimmed)) {
          this.lockTableCalls++;
          await this.waitForTableWriteLock(clientId);
          this.tableWriteLockOwner = clientId;
          return { rows: [], rowCount: 0 };
        }
        if (/^SELECT pg_advisory_xact_lock(?:_shared)?\(/i.test(trimmed)) {
          const lockId = String(params[0]);
          if (inTx) {
            await this.acquireAdvisoryLock(clientId, lockId);
          }
          return { rows: [{ pg_advisory_xact_lock: '' }], rowCount: 1 };
        }

        const err = this.failOnSql?.(trimmed, params);
        if (err) throw err;

        if (/^(INSERT|UPDATE|DELETE)/i.test(trimmed)) {
          await this.waitForTableWriteLock(clientId);
        }

        return this.execQuery(trimmed, params, clientId, inTx);
      },
      release: () => {
        if (released) return;
        released = true;
        if (inTx && txStartSnap) {
          this.restoreState(txStartSnap);
          inTx = false;
        }
        this.releaseAllLocksForClient(clientId);
        this.checkedOutCount--;
        this.totalReleases++;
      },
    };
  }
}

function buildFull25Snapshot(tag: string) {
  return {
    version: 1,
    app: 'battery-stock-register',
    reason: `snapshot_${tag}`,
    exportedAt: '2026-12-27T01:00:00.000Z',
    stats: {
      records: 1,
      serials: 1,
      chargerBoxes: 1,
      chargerBoxTransactions: 1,
      transfers: 1,
    },
    state: {
      records: {
        [`27-12-2026_${tag}`]: {
          date: '27-12-2026',
          branchId: 'main_branch',
          stock: { b1: 5 },
          inStock: { b1: 5 },
          outStock: {},
          customUnknownField: `keep_${tag}`,
        },
      },
      columns: [{ id: 'b1', name: 'Battery 1' }],
      teamMembers: [{ id: `tm_${tag}`, name: `Member ${tag}` }],
      serials: {
        [`BAT-${tag}-1`]: {
          serialNo: `BAT-${tag}-1`,
          modelId: 'b1',
          branchId: 'main_branch',
          status: 'in_stock',
          unknownSerialField: `keep_ser_${tag}`,
        },
      },
      chargerLedgers: {
        [`27-12-2026_${tag}`]: { date: '27-12-2026', branchId: 'main_branch', stock: { c1: 2 } },
      },
      chargerColumns: [{ id: 'c1', name: 'Charger 1' }],
      chargerSerials: {
        [`CHG-${tag}-1`]: { serialNo: `CHG-${tag}-1`, modelId: 'c1', branchId: 'main_branch' },
      },
      chargerBoxes: {
        [`box_${tag}_1`]: {
          id: `box_${tag}_1`,
          boxCode: `BX-${tag}-01`,
          branchId: 'main_branch',
          status: 'full',
          activeTransferId: undefined,
          serials: [`CHG-${tag}-1`],
        },
      },
      chargerBoxTransactions: [
        { id: `btx_${tag}_1`, boxId: `box_${tag}_1`, type: 'create', createdAt: '2026-12-27T01:00:00.000Z' },
      ],
      vehicleLedgers: {
        [`27-12-2026_${tag}`]: { date: '27-12-2026', branchId: 'main_branch', stock: { v1: 1 } },
      },
      vehicleColumns: [{ id: 'v1', name: 'Vehicle 1' }],
      vehicleSerials: {
        [`VEH-${tag}-1`]: { serialNo: `VEH-${tag}-1`, modelId: 'v1', branchId: 'main_branch' },
      },
      chassisLedgers: {
        [`27-12-2026_${tag}`]: { date: '27-12-2026', branchId: 'factory', stock: { ch1: 3 } },
      },
      chassisColumns: [{ id: 'ch1', name: 'Chassis 1' }],
      chassisSerials: {
        [`CHS-${tag}-1`]: { serialNo: `CHS-${tag}-1`, modelId: 'ch1', branchId: 'factory' },
      },
      motorLedgers: {
        [`27-12-2026_${tag}`]: { date: '27-12-2026', branchId: 'factory', stock: { m1: 3 } },
      },
      motorColumns: [{ id: 'm1', name: 'Motor 1' }],
      motorSerials: {
        [`MTR-${tag}-1`]: { serialNo: `MTR-${tag}-1`, modelId: 'm1', branchId: 'factory' },
      },
      controllerLedgers: {
        [`27-12-2026_${tag}`]: { date: '27-12-2026', branchId: 'factory', stock: { ct1: 3 } },
      },
      controllerColumns: [{ id: 'ct1', name: 'Controller 1' }],
      controllerSerials: {
        [`CTL-${tag}-1`]: { serialNo: `CTL-${tag}-1`, modelId: 'ct1', branchId: 'factory' },
      },
      manufacturingLogs: {
        [`mfg_${tag}_1`]: { id: `mfg_${tag}_1`, date: '27-12-2026', quantity: 1 },
      },
      chargerRecords: {
        [`cr_${tag}_1`]: { id: `cr_${tag}_1`, model: 'c1' },
      },
      vehicleRecords: {
        [`vr_${tag}_1`]: { id: `vr_${tag}_1`, model: 'v1' },
      },
      branchTransfers: [
        {
          id: `tr_${tag}_1`,
          fromBranchId: 'factory',
          toBranchId: 'main_branch',
          category: 'battery',
          status: 'pending',
        },
      ],
    },
  };
}

function seedExcludedAndLiveState(pool: TransactionalRestoreMockPgPool, liveTag = 'OLD') {
  const live = buildFull25Snapshot(liveTag).state;
  for (const [k, v] of Object.entries(live.records)) pool.stock_records.set(k, v);
  for (const [k, v] of Object.entries(live.serials)) pool.battery_serials.set(k, v);
  const metaPairs: Array<[string, any]> = [
    ['columns', live.columns],
    ['team_members', live.teamMembers],
    ['charger_ledgers', live.chargerLedgers],
    ['charger_columns', live.chargerColumns],
    ['charger_serials', live.chargerSerials],
    ['charger_boxes', live.chargerBoxes],
    ['charger_box_transactions', live.chargerBoxTransactions],
    ['vehicle_ledgers', live.vehicleLedgers],
    ['vehicle_columns', live.vehicleColumns],
    ['vehicle_serials', live.vehicleSerials],
    ['chassis_ledgers', live.chassisLedgers],
    ['chassis_columns', live.chassisColumns],
    ['chassis_serials', live.chassisSerials],
    ['motor_ledgers', live.motorLedgers],
    ['motor_columns', live.motorColumns],
    ['motor_serials', live.motorSerials],
    ['controller_ledgers', live.controllerLedgers],
    ['controller_columns', live.controllerColumns],
    ['controller_serials', live.controllerSerials],
    ['manufacturing_logs', live.manufacturingLogs],
    ['charger_records', live.chargerRecords],
    ['vehicle_records', live.vehicleRecords],
    ['branch_transfers', live.branchTransfers],
    // Protected excluded keys that restore must NEVER delete or overwrite
    ['branch_credentials', { main: { hash: 'keep-branch-hash' } }],
    ['admin_credentials', { hash: 'keep-admin-hash' }],
    ['session_secrets', { adminSecret: 'keep-sec-a', branchSecret: 'keep-sec-b' }],
    ['backup_schedule_meta', { lastFullBackupAt: '2026-12-01T00:00:00.000Z' }],
    ['reset_epoch', { epoch: 'keep-epoch-1' }],
  ];
  for (const [k, v] of metaPairs) pool.battery_metadata.set(k, v);
}

function setupTempBackupEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volmo-p03-test-'));
  const prevEnv = {
    CLOUDINARY_CLOUD_NAME: process.env.CLOUDINARY_CLOUD_NAME,
    CLOUDINARY_API_KEY: process.env.CLOUDINARY_API_KEY,
    CLOUDINARY_API_SECRET: process.env.CLOUDINARY_API_SECRET,
    CLOUDINARY_URL: process.env.CLOUDINARY_URL,
  };
  delete process.env.CLOUDINARY_CLOUD_NAME;
  delete process.env.CLOUDINARY_API_KEY;
  delete process.env.CLOUDINARY_API_SECRET;
  delete process.env.CLOUDINARY_URL;
  __setBackupDirForTesting(dir);
  return {
    dir,
    cleanup: () => {
      __setBackupDirForTesting(null);
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function resetAdapters() {
  __setRestoreAdaptersForTesting({});
  __setDbAdaptersForTesting({
    pgPool: null,
    isPostgresConnected: false,
    supabaseClient: null,
    isSupabaseReady: false,
  });
}

test('P0-3 A: PG replace restore atomically restores all 25 collections on one client and preserves excluded keys', async () => {
  const env = setupTempBackupEnv();
  const pool = new TransactionalRestoreMockPgPool();
  seedExcludedAndLiveState(pool, 'OLD');
  __setDbAdaptersForTesting({ pgPool: pool, isPostgresConnected: true, supabaseClient: null, isSupabaseReady: false });

  try {
    const incoming = buildFull25Snapshot('NEW');
    const res = await restoreFullDatabaseSnapshot(incoming, { mode: 'replace' });

    assert.equal(res.success, true);
    assert.equal(res.atomicity, 'postgresql_transaction');
    assert.equal(res.safetyBackupCreated, true);
    assert.equal(res.safetyBackupVerified, true);
    assert.ok(res.safetyBackupSha256 && /^[0-9a-f]{64}$/.test(res.safetyBackupSha256));
    assert.equal(pool.writeClientIds.size, 1, 'ALL restore writes must execute on ONE PG transaction client');
    assert.equal(pool.lockTableCalls, 1, 'Restore must acquire table-level write barrier inside PG tx');
    assert.equal(pool.commits, 1);
    assert.equal(pool.rollbacks, 0);
    assert.equal(pool.checkedOutCount, 0);

    // Every single one of the 25 collections replaced
    assert.deepEqual(Array.from(pool.stock_records.keys()), ['27-12-2026_NEW']);
    assert.equal(pool.stock_records.get('27-12-2026_NEW').customUnknownField, 'keep_NEW');
    assert.deepEqual(Array.from(pool.battery_serials.keys()), ['BAT-NEW-1']);
    assert.equal(pool.battery_serials.get('BAT-NEW-1').unknownSerialField, 'keep_ser_NEW');
    assert.ok(pool.battery_metadata.get('charger_boxes').box_NEW_1);
    assert.equal(pool.battery_metadata.get('charger_boxes').box_OLD_1, undefined);
    assert.equal(pool.battery_metadata.get('charger_box_transactions')[0].id, 'btx_NEW_1');
    assert.ok(pool.battery_metadata.get('chassis_serials')['CHS-NEW-1']);
    assert.ok(pool.battery_metadata.get('motor_serials')['MTR-NEW-1']);
    assert.ok(pool.battery_metadata.get('controller_serials')['CTL-NEW-1']);
    assert.ok(pool.battery_metadata.get('manufacturing_logs').mfg_NEW_1);
    assert.equal(pool.battery_metadata.get('branch_transfers')[0].id, 'tr_NEW_1');

    // Verified counts cover all collections
    assert.equal(res.verifiedCounts?.chargerBoxes, 1);
    assert.equal(res.verifiedCounts?.chargerBoxTransactions, 1);
    assert.equal(res.verifiedCounts?.chassisSerials, 1);
    assert.equal(res.verifiedCounts?.motorSerials, 1);
    assert.equal(res.verifiedCounts?.controllerSerials, 1);
    assert.equal(res.verifiedCounts?.transfers, 1);

    // Excluded credentials & config keys untouched
    assert.equal(pool.battery_metadata.get('branch_credentials').main.hash, 'keep-branch-hash');
    assert.equal(pool.battery_metadata.get('admin_credentials').hash, 'keep-admin-hash');
    assert.equal(pool.battery_metadata.get('session_secrets').adminSecret, 'keep-sec-a');
    assert.equal(pool.battery_metadata.get('backup_schedule_meta').lastFullBackupAt, '2026-12-01T00:00:00.000Z');
    assert.equal(pool.battery_metadata.get('reset_epoch').epoch, 'keep-epoch-1');
  } finally {
    resetAdapters();
    env.cleanup();
  }
});

test('P0-3 B: PG merge restore merges all collections on one tx client and preserves existing untouched entries', async () => {
  const env = setupTempBackupEnv();
  const pool = new TransactionalRestoreMockPgPool();
  seedExcludedAndLiveState(pool, 'OLD');
  __setDbAdaptersForTesting({ pgPool: pool, isPostgresConnected: true, supabaseClient: null, isSupabaseReady: false });

  try {
    const incoming = buildFull25Snapshot('ADD');
    const res = await restoreFullDatabaseSnapshot(incoming, { mode: 'merge' });

    assert.equal(res.success, true);
    assert.equal(res.atomicity, 'postgresql_transaction');
    assert.equal(pool.writeClientIds.size, 1);
    assert.equal(pool.stock_records.size, 2);
    assert.equal(pool.battery_serials.size, 2);
    assert.equal(Object.keys(pool.battery_metadata.get('charger_boxes')).length, 2);
    assert.equal(pool.battery_metadata.get('charger_box_transactions').length, 2);
    assert.equal(pool.battery_metadata.get('branch_transfers').length, 2);
    assert.equal(res.verifiedCounts?.records, 2);
    assert.equal(res.verifiedCounts?.chargerBoxes, 2);
    assert.equal(res.verifiedCounts?.transfers, 2);
    assert.equal(pool.battery_metadata.get('admin_credentials').hash, 'keep-admin-hash');
  } finally {
    resetAdapters();
    env.cleanup();
  }
});

test('P0-3 C/D/E: Safety backup export, upload, and read-back verification failures abort restore with zero mutations', async () => {
  const env = setupTempBackupEnv();
  const pool = new TransactionalRestoreMockPgPool();
  seedExcludedAndLiveState(pool, 'SAFE');
  __setDbAdaptersForTesting({ pgPool: pool, isPostgresConnected: true, supabaseClient: null, isSupabaseReady: false });
  const incoming = buildFull25Snapshot('NEXT');

  try {
    // C: Export failure
    __setRestoreAdaptersForTesting({
      exportPreRestoreSnapshot: async () => {
        throw new Error('export boom');
      },
    });
    await assert.rejects(() => restoreFullDatabaseSnapshot(incoming, { mode: 'replace' }), /export boom/);
    assert.equal(pool.writeClientIds.size, 0);
    assert.equal(pool.rollbacks, 1);
    assert.ok(pool.stock_records.has('27-12-2026_SAFE'));

    // D: Upload failure (Cloudinary configured but upload failed)
    __setRestoreAdaptersForTesting({
      uploadSafetyBackup: async () => ({
        success: false,
        cloudinaryConfigured: true,
        uploadedToCloudinary: false,
        uploadedExcelToCloudinary: false,
        localBackupPath: '',
        timestamp: new Date().toISOString(),
        error: 'cloudinary down',
      }),
    });
    await assert.rejects(() => restoreFullDatabaseSnapshot(incoming, { mode: 'replace' }), /safety backup failed/i);
    assert.equal(pool.writeClientIds.size, 0);
    assert.ok(pool.stock_records.has('27-12-2026_SAFE'));

    // E: Read-back verification failure
    __setRestoreAdaptersForTesting({
      verifySafetyBackup: async () => {
        throw new Error('read-back checksum mismatch');
      },
    });
    await assert.rejects(() => restoreFullDatabaseSnapshot(incoming, { mode: 'replace' }), /verification failed/i);
    assert.equal(pool.writeClientIds.size, 0);
    assert.ok(pool.stock_records.has('27-12-2026_SAFE'));
  } finally {
    resetAdapters();
    env.cleanup();
  }
});

test('P0-3 F/G/S: SHA-256 integrity verification, missing manifest rejection, attachment verification, and Cloudinary read-back', async () => {
  const env = setupTempBackupEnv();
  const prevFetch = globalThis.fetch;

  try {
    const payload = buildFull25Snapshot('INT');
    const excelBuf = Buffer.from('fake-xlsx-stock-bytes');
    const serialExcelBuf = Buffer.from('fake-xlsx-serial-bytes');

    // S: Local backup + read-back + attachment verification succeeds
    const uploaded = await uploadSnapshotToCloudSpace(payload, excelBuf, {
      archiveVersioned: true,
      serialExcelBuffer: serialExcelBuf,
      backupKind: 'manual',
    });
    assert.equal(uploaded.success, true);
    const expectedSha = computeSha256Hex(Buffer.from(JSON.stringify(payload), 'utf-8'));
    const verified = await verifyBackupIntegrity(uploaded, payload, expectedSha);
    assert.equal(verified.verified, true);
    assert.equal(verified.sha256, expectedSha);

    const readOk = await readCloudSpaceSnapshot({
      source: 'local_disk',
      fileName: 'latest_snapshot.json',
      requireChecksum: true,
      verifyAttachments: true,
    });
    assert.equal(readOk.app, 'battery-stock-register');
    assert.equal(verifySha256Hex(Buffer.from('abc'), 'not-a-sha256'), false);

    // Corrupted attachment fails when verifyAttachments is enabled
    const stockExcelFile = path.join(env.dir, path.basename(uploaded.manifest!.files.stockRegisterXlsx!.publicId));
    fs.writeFileSync(stockExcelFile, Buffer.from('tampered-xlsx'));
    await assert.rejects(
      () => readCloudSpaceSnapshot({ source: 'local_disk', fileName: 'latest_snapshot.json', verifyAttachments: true }),
      /attachment SHA-256/i
    );

    // F: Tampered raw snapshot JSON bytes rejected BEFORE parsing
    const latestJson = path.join(env.dir, 'latest_snapshot.json');
    fs.writeFileSync(latestJson, JSON.stringify({ ...payload, tampered: true }));
    await assert.rejects(
      () => readCloudSpaceSnapshot({ source: 'local_disk', fileName: 'latest_snapshot.json', requireChecksum: true }),
      /size mismatch|SHA-256 checksum/i
    );
    // Same-length byte flip MUST fail timing-safe SHA-256 verification
    const origStr = JSON.stringify(payload);
    const flipped = origStr.replace('keep_INT', 'keep_BAD');
    assert.equal(Buffer.byteLength(flipped), Buffer.byteLength(origStr));
    fs.writeFileSync(latestJson, flipped);
    await assert.rejects(
      () => readCloudSpaceSnapshot({ source: 'local_disk', fileName: 'latest_snapshot.json', requireChecksum: true }),
      /SHA-256 checksum verification failed/i
    );

    // G: Missing manifest rejected for protected backup
    const orphanPath = path.join(env.dir, 'snapshot_orphan_no_manifest.json');
    fs.writeFileSync(orphanPath, origStr);
    await assert.rejects(
      () => readCloudSpaceSnapshot({ source: 'local_disk', fileName: 'snapshot_orphan_no_manifest.json', requireChecksum: true }),
      /Missing integrity manifest/i
    );

    // Cloudinary mocked upload + read-back verification + tampering rejection
    process.env.CLOUDINARY_CLOUD_NAME = 'demo-cloud';
    process.env.CLOUDINARY_API_KEY = 'key123';
    process.env.CLOUDINARY_API_SECRET = 'sec456';
    const remoteStore = new Map<string, Buffer>();
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input);
      if (init?.method === 'POST' && url.includes('api.cloudinary.com')) {
        const form = init.body as FormData;
        const publicId = String(form.get('public_id'));
        const file = form.get('file') as Blob;
        const buf = Buffer.from(await file.arrayBuffer());
        const secureUrl = `https://res.cloudinary.com/demo-cloud/raw/upload/v1/${publicId}`;
        remoteStore.set(secureUrl, buf);
        remoteStore.set(`https://res.cloudinary.com/demo-cloud/raw/upload/${publicId}`, buf);
        return new Response(JSON.stringify({ secure_url: secureUrl, public_id: publicId, bytes: buf.byteLength, created_at: new Date().toISOString() }), { status: 200 });
      }
      const found = remoteStore.get(url);
      if (found) {
        return new Response(new Uint8Array(found), { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    const cloudUp = await uploadSnapshotToCloudSpace(payload, excelBuf, { backupKind: 'manual' });
    assert.equal(cloudUp.success, true);
    assert.equal(cloudUp.uploadedToCloudinary, true);
    assert.ok(cloudUp.manifestUrl);

    const cloudVer = await verifyBackupIntegrity(cloudUp, payload, expectedSha);
    assert.equal(cloudVer.verified, true);
    assert.equal(cloudVer.source, 'cloudinary');

    // Tamper remote bytes -> readCloudSpaceSnapshot rejects
    const badBuf = Buffer.from(flipped, 'utf-8');
    remoteStore.set(cloudUp.secureUrl!, badBuf);
    await assert.rejects(
      () => readCloudSpaceSnapshot({ source: 'cloudinary', secureUrl: cloudUp.secureUrl }),
      /SHA-256 checksum verification failed/i
    );
  } finally {
    globalThis.fetch = prevFetch;
    resetAdapters();
    env.cleanup();
  }
});

test('P0-3 H: Malformed snapshot, unsupported version, foreign app, and duplicate IDs rejected before mutation; legacy v1 accepted', async () => {
  const env = setupTempBackupEnv();
  const pool = new TransactionalRestoreMockPgPool();
  seedExcludedAndLiveState(pool, 'LIVE');
  __setDbAdaptersForTesting({ pgPool: pool, isPostgresConnected: true, supabaseClient: null, isSupabaseReady: false });

  try {
    let safetyCalled = false;
    __setRestoreAdaptersForTesting({
      exportPreRestoreSnapshot: async () => {
        safetyCalled = true;
        return buildFull25Snapshot('LIVE');
      },
    });

    await assert.rejects(() => restoreFullDatabaseSnapshot({ version: 2, state: { records: {} } }), /Unsupported snapshot version/);
    await assert.rejects(() => restoreFullDatabaseSnapshot({ version: 1, app: 'other-app', state: { records: {} } }), /app identifier/);
    await assert.rejects(() => restoreFullDatabaseSnapshot({ version: 1, state: { records: [] } }), /missing records map/);
    await assert.rejects(
      () => restoreFullDatabaseSnapshot({
        version: 1,
        state: {
          records: { d1: { date: '01-01-2026' } },
          branchTransfers: [{ id: 'dup' }, { id: 'dup' }],
        },
      }),
      /duplicate id/i
    );
    await assert.rejects(
      () => restoreFullDatabaseSnapshot({
        version: 1,
        state: {
          records: { d1: { date: '01-01-2026' } },
          chargerBoxes: { k1: { id: 'same_box' }, k2: { id: 'same_box' } },
        },
      }),
      /duplicate id/i
    );
    await assert.rejects(
      () => restoreFullDatabaseSnapshot({
        version: 1,
        state: {
          records: { d1: { date: '01-01-2026' } },
          chargerBoxTransactions: [{ boxId: 'b1' }],
        },
      }),
      /missing valid id/i
    );
    assert.equal(safetyCalled, false, 'Safety backup must NOT run when validation fails');
    assert.equal(pool.totalCheckouts, 0, 'DB lock must NOT be acquired when validation fails');

    // Legacy raw snapshot (no version wrapper, records only) remains supported in merge mode
    __setRestoreAdaptersForTesting({});
    const legacyRes = await restoreFullDatabaseSnapshot(
      { records: { '28-12-2026_LEG': { date: '28-12-2026', branchId: 'main_branch' } } },
      { mode: 'merge' }
    );
    assert.equal(legacyRes.success, true);
    assert.ok(pool.stock_records.has('28-12-2026_LEG'));
    assert.ok(pool.stock_records.has('27-12-2026_LIVE'));
  } finally {
    resetAdapters();
    env.cleanup();
  }
});

test('P0-3 I/J/K/L/M/N/O: Failure at every collection write or post-restore verification rolls back entire PG transaction', async () => {
  const env = setupTempBackupEnv();
  const cases: Array<{ name: string; failMatch: (sql: string, params?: any[]) => boolean }> = [
    { name: 'I stock_records', failMatch: (sql) => /^INSERT INTO stock_records/i.test(sql) },
    { name: 'J battery_serials', failMatch: (sql) => /^INSERT INTO battery_serials/i.test(sql) },
    { name: 'K charger_ledgers', failMatch: (sql, params) => /^INSERT INTO battery_metadata/i.test(sql) && params?.[0] === 'charger_ledgers' },
    { name: 'L branch_transfers', failMatch: (sql, params) => /^INSERT INTO battery_metadata/i.test(sql) && params?.[0] === 'branch_transfers' },
    { name: 'M charger_boxes', failMatch: (sql, params) => /^INSERT INTO battery_metadata/i.test(sql) && params?.[0] === 'charger_boxes' },
    { name: 'N controller_serials', failMatch: (sql, params) => /^INSERT INTO battery_metadata/i.test(sql) && params?.[0] === 'controller_serials' },
  ];

  try {
    for (const tc of cases) {
      const pool = new TransactionalRestoreMockPgPool();
      seedExcludedAndLiveState(pool, 'ORIG');
      __setDbAdaptersForTesting({ pgPool: pool, isPostgresConnected: true, supabaseClient: null, isSupabaseReady: false });

      pool.failOnSql = (sql, params) => (tc.failMatch(sql, params) ? new Error(`Injected failure: ${tc.name}`) : null);

      await assert.rejects(
        () => restoreFullDatabaseSnapshot(buildFull25Snapshot('FAIL'), { mode: 'replace' }),
        new RegExp(`Injected failure: ${tc.name}`)
      );
      assert.equal(pool.rollbacks, 1, `${tc.name} must trigger ROLLBACK`);
      assert.equal(pool.commits, 0, `${tc.name} must NOT commit`);
      assert.deepEqual(Array.from(pool.stock_records.keys()), ['27-12-2026_ORIG'], `${tc.name}: stock_records restored`);
      assert.deepEqual(Array.from(pool.battery_serials.keys()), ['BAT-ORIG-1'], `${tc.name}: battery_serials restored`);
      assert.ok(pool.battery_metadata.get('charger_boxes').box_ORIG_1, `${tc.name}: charger_boxes restored`);
      assert.equal(pool.battery_metadata.get('branch_transfers')[0].id, 'tr_ORIG_1', `${tc.name}: transfers restored`);
      assert.equal(pool.battery_metadata.get('admin_credentials').hash, 'keep-admin-hash');
      assert.equal(pool.checkedOutCount, 0);
    }

    // O: Post-restore verification failure rolls back entire transaction
    const poolO = new TransactionalRestoreMockPgPool();
    seedExcludedAndLiveState(poolO, 'ORIG');
    __setDbAdaptersForTesting({ pgPool: poolO, isPostgresConnected: true, supabaseClient: null, isSupabaseReady: false });
    __setRestoreAdaptersForTesting({
      postRestoreVerifyHook: async () => {
        throw new Error('Post-restore invariant check failed');
      },
    });
    await assert.rejects(
      () => restoreFullDatabaseSnapshot(buildFull25Snapshot('BADVER'), { mode: 'replace' }),
      /Post-restore invariant check failed/
    );
    assert.equal(poolO.rollbacks, 1);
    assert.equal(poolO.commits, 0);
    assert.deepEqual(Array.from(poolO.stock_records.keys()), ['27-12-2026_ORIG']);
    assert.ok(poolO.battery_metadata.get('charger_boxes').box_ORIG_1);
  } finally {
    resetAdapters();
    env.cleanup();
  }
});

test('P0-3 P/Q: Concurrent restore & stock mutations and dual restores serialize cleanly via advisory & table locks', async () => {
  const env = setupTempBackupEnv();
  const pool = new TransactionalRestoreMockPgPool();
  seedExcludedAndLiveState(pool, 'BASE');
  __setDbAdaptersForTesting({ pgPool: pool, isPostgresConnected: true, supabaseClient: null, isSupabaseReady: false });

  try {
    // Q: Dual concurrent restores serialize cleanly
    let activeInside = 0;
    let maxActiveInside = 0;
    __setRestoreAdaptersForTesting({
      beforeCommitHook: async () => {
        activeInside++;
        maxActiveInside = Math.max(maxActiveInside, activeInside);
        await new Promise((r) => setTimeout(r, 40));
        activeInside--;
      },
    });

    const [r1, r2] = await Promise.all([
      restoreFullDatabaseSnapshot(buildFull25Snapshot('R1'), { mode: 'replace' }),
      restoreFullDatabaseSnapshot(buildFull25Snapshot('R2'), { mode: 'replace' }),
    ]);
    assert.equal(r1.success, true);
    assert.equal(r2.success, true);
    assert.equal(maxActiveInside, 1, 'Two concurrent restores MUST serialize exclusively');

    // Verify canonical lock order puts system:maintenance (Rank 0) first, then system:full_restore (Rank 1)
    const maintLockId = hashLockKeyToBigInt('system:maintenance');
    const restoreLockId = hashLockKeyToBigInt('system:full_restore');
    const advisoryCalls = pool.queryLog.filter((q) => /^SELECT pg_advisory_xact_lock\(/i.test(q.sql));
    assert.equal(String(advisoryCalls[0]?.params?.[0]), maintLockId);
    assert.equal(String(advisoryCalls[1]?.params?.[0]), restoreLockId);

    // P: Concurrent charger ledger mutation & battery record write serialize behind restore
    const events: string[] = [];
    __setRestoreAdaptersForTesting({
      beforeCommitHook: async () => {
        events.push('restore_inside_start');
        await new Promise((r) => setTimeout(r, 60));
        events.push('restore_inside_end');
      },
    });
    const restorePromise = restoreFullDatabaseSnapshot(buildFull25Snapshot('FINAL'), { mode: 'replace' });
    await new Promise((r) => setTimeout(r, 15));
    const ledgerPromise = saveChargerLedgerWithStatus({
      date: '29-12-2026',
      branchId: 'main_branch',
      stock: { c1: 9 },
      inStock: { c1: 9 },
      outStock: {},
      lastModified: new Date().toISOString(),
    } as any).then((res) => {
      events.push('charger_ledger_done');
      return res;
    });
    const recPromise = saveRecordWithStatus({
      date: '29-12-2026',
      branchId: 'main_branch',
      stock: { b1: 9 },
      inStock: { b1: 9 },
      outStock: {},
      lastModified: new Date().toISOString(),
    } as any).then((res) => {
      events.push('battery_record_done');
      return res;
    });

    await Promise.all([restorePromise, ledgerPromise, recPromise]);
    assert.ok(events.indexOf('restore_inside_end') < events.indexOf('charger_ledger_done'));
    assert.ok(events.indexOf('restore_inside_end') < events.indexOf('battery_record_done'));
    assert.ok(pool.stock_records.has('27-12-2026_FINAL'));
    assert.ok(Array.from(pool.stock_records.keys()).some((k) => k.includes('29-12-2026')));
    assert.equal(pool.checkedOutCount, 0);
  } finally {
    resetAdapters();
    env.cleanup();
  }
});

test('P0-3 R: Dry-run previews all collections without creating safety backup, acquiring locks, or mutating DB', async () => {
  const env = setupTempBackupEnv();
  const pool = new TransactionalRestoreMockPgPool();
  seedExcludedAndLiveState(pool, 'LIVE');
  __setDbAdaptersForTesting({ pgPool: pool, isPostgresConnected: true, supabaseClient: null, isSupabaseReady: false });

  try {
    let safetyCalled = false;
    __setRestoreAdaptersForTesting({
      exportPreRestoreSnapshot: async () => {
        safetyCalled = true;
        return buildFull25Snapshot('LIVE');
      },
    });
    const res = await restoreFullDatabaseSnapshot(buildFull25Snapshot('DRY'), { dryRun: true, mode: 'replace' });
    assert.equal(res.success, true);
    assert.equal(res.dryRun, true);
    assert.equal(res.preview?.records, 1);
    assert.equal(res.preview?.chargerBoxes, 1);
    assert.equal(res.preview?.chargerBoxTransactions, 1);
    assert.equal(res.preview?.transfers, 1);
    assert.equal(safetyCalled, false);
    assert.equal(pool.totalCheckouts, 0);
    assert.deepEqual(Array.from(pool.stock_records.keys()), ['27-12-2026_LIVE']);
  } finally {
    resetAdapters();
    env.cleanup();
  }
});

test('P0-3 Fallback: Supabase mode uses atomic rpc_restore_full_snapshot, rolls back cleanly on failure, and fails closed when RPC is missing', async () => {
  const env = setupTempBackupEnv();
  const store: Record<string, Map<string, any>> = {
    stock_records: new Map([['main_branch::27-12-2026', { date: '27-12-2026', branchId: 'main_branch' }]]),
    battery_serials: new Map([['BAT-OLD-1', { serialNo: 'BAT-OLD-1', modelId: 'b1' }]]),
    battery_metadata: new Map([['branch_transfers', [{ id: 'tr_OLD_1', status: 'pending' }]]]),
  };

  let failBranchTransfers = true;
  let exposeRpc = true;
  const makeClient = () => ({
    rpc: async (fnName: string, args: any) => {
      if (!exposeRpc) {
        return { data: null, error: { code: 'PGRST202', message: `Could not find the function public.${fnName}` } };
      }
      if (fnName !== 'rpc_restore_full_snapshot') {
        return { data: null, error: { code: '42883', message: `Unknown RPC ${fnName}` } };
      }
      const p = args?.p_payload || {};
      const snapStock = structuredClone(Array.from(store.stock_records.entries()));
      const snapSerials = structuredClone(Array.from(store.battery_serials.entries()));
      const snapMeta = structuredClone(Array.from(store.battery_metadata.entries()));
      try {
        if (p.mode === 'replace') store.stock_records.clear();
        for (const r of p.stockRecords || []) store.stock_records.set(r.date, structuredClone(r.data));
        if (p.hasSerials) {
          if (p.mode === 'replace') store.battery_serials.clear();
          for (const s of p.batterySerials || []) store.battery_serials.set(s.serialNo, structuredClone(s.data));
        }
        for (const m of p.metadataEntries || []) {
          if (m.key === 'branch_transfers' && failBranchTransfers) {
            throw new Error('simulated supabase failure');
          }
          store.battery_metadata.set(m.key, structuredClone(m.data));
        }
        return { data: { ok: true, mode: p.mode }, error: null };
      } catch (err: any) {
        store.stock_records = new Map(snapStock);
        store.battery_serials = new Map(snapSerials);
        store.battery_metadata = new Map(snapMeta);
        return { data: null, error: { message: err?.message || 'restore rpc failed' } };
      }
    },
    from: (table: string) => ({
      select: () => ({
        eq: (_col: string, val: string) => {
          const hit = store[table].get(val);
          const row = hit !== undefined ? (table === 'stock_records' ? { date: val, data: hit } : table === 'battery_serials' ? { serial_no: val, data: hit } : { key: val, data: hit }) : null;
          return {
            maybeSingle: async () => ({ data: row, error: null }),
            single: async () => ({ data: row, error: row ? null : { message: 'not found' } }),
          };
        },
        order: () => ({
          range: async () => ({
            data: Array.from(store[table].entries()).map(([k, data]) =>
              table === 'stock_records'
                ? { date: k, data }
                : table === 'battery_serials'
                ? { serial_no: k, data }
                : { key: k, data }
            ),
            error: null,
          }),
        }),
        range: async () => ({
          data: Array.from(store[table].entries()).map(([k, data]) =>
            table === 'stock_records'
              ? { date: k, data }
              : table === 'battery_serials'
              ? { serial_no: k, data }
              : { key: k, data }
          ),
          error: null,
        }),
      }),
    }),
  });

  __setDbAdaptersForTesting({
    pgPool: null,
    isPostgresConnected: false,
    supabaseClient: makeClient(),
    isSupabaseReady: true,
  });

  try {
    await assert.rejects(
      () => restoreFullDatabaseSnapshot(buildFull25Snapshot('SUPA'), { mode: 'replace' }),
      /rolled back cleanly in PostgreSQL/i
    );
    // Transaction rolled back cleanly, leaving original records/serials/transfers intact
    assert.deepEqual(Array.from(store.stock_records.keys()), ['main_branch::27-12-2026']);
    assert.deepEqual(Array.from(store.battery_serials.keys()), ['BAT-OLD-1']);
    assert.equal(store.battery_metadata.get('branch_transfers')[0].id, 'tr_OLD_1');

    // Missing RPC fails closed with 503 and zero mutations
    exposeRpc = false;
    await assert.rejects(
      () => restoreFullDatabaseSnapshot(buildFull25Snapshot('SUPA_NORPC'), { mode: 'replace' }),
      (err: any) => err?.statusCode === 503 && /rpc_restore_full_snapshot/i.test(String(err?.message))
    );
    exposeRpc = true;

    // When RPC succeeds, reports postgresql_transaction atomicity
    failBranchTransfers = false;
    const okRes = await restoreFullDatabaseSnapshot(buildFull25Snapshot('SUPA_OK'), { mode: 'replace' });
    assert.equal(okRes.success, true);
    assert.equal(okRes.atomicity, 'postgresql_transaction');
    assert.ok(store.stock_records.has('27-12-2026_SUPA_OK'));
  } finally {
    resetAdapters();
    env.cleanup();
  }
});

// =========================================================================
// V1.4 P0-3 Follow-up — Atomic Local JSON File Restore Verification (A–J)
// =========================================================================

function setupTempLocalDbEnv() {
  const backupEnv = setupTempBackupEnv();
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volmo-p03-localdb-'));
  const dbFile = path.join(dbDir, '.runtime-db-cache.json');
  const prevNodeEnv = process.env.NODE_ENV;
  __setDbAdaptersForTesting({
    pgPool: null,
    isPostgresConnected: false,
    supabaseClient: null,
    isSupabaseReady: false,
  });
  __setLocalDataFileForTesting(dbFile);

  const seedState = {
    ...buildFull25Snapshot('LOCAL_ORIG').state,
    adminCredentials: { hash: 'keep-local-admin-hash', salt: 'salt-a', adminLabel: 'Admin', claimedAt: '2026-01-01T00:00:00.000Z' },
    branchCredentials: { main: { hash: 'keep-local-branch-hash' } },
    sessionSecrets: { adminSecret: 'sec-a', branchSecret: 'sec-b' },
    resetEpoch: 'epoch-local-1',
    logs: [{ action: 'SEEDED', timestamp: '2026-12-27T00:00:00.000Z' }],
  };
  const originalJson = JSON.stringify(seedState, null, 2);
  fs.writeFileSync(dbFile, originalJson, 'utf-8');

  return {
    dbDir,
    dbFile,
    originalJson,
    backupDir: backupEnv.dir,
    cleanup: () => {
      __setLocalDataFileForTesting(null);
      resetAdapters();
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      fs.rmSync(dbDir, { recursive: true, force: true });
      backupEnv.cleanup();
    },
  };
}

function listTempFiles(dir: string): string[] {
  return fs.readdirSync(dir).filter((name) => name.includes('.tmp-'));
}

test('P0-3 Local A/G: Successful local restore uses same-dir temp file + fsync + close + atomic rename, verifies all collections, and preserves excluded auth fields', async () => {
  const localEnv = setupTempLocalDbEnv();
  const ops: string[] = [];
  let capturedTmpPath = '';

  try {
    __setRestoreAdaptersForTesting({
      atomicFsOps: {
        openSync: ((p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
          const pStr = String(p);
          if (flags === 'wx') {
            capturedTmpPath = pStr;
            assert.equal(path.dirname(pStr), localEnv.dbDir, 'Temp file must be created in exact same directory as DATA_FILE');
            ops.push('open_tmp');
          } else {
            ops.push('open_dir');
          }
          return fs.openSync(p, flags, mode);
        }) as typeof fs.openSync,
        writeSync: ((fd: number, buffer: NodeJS.ArrayBufferView, offset?: number | null, length?: number | null, position?: number | null) => {
          ops.push('write_tmp');
          return fs.writeSync(fd, buffer, offset, length, position);
        }) as typeof fs.writeSync,
        fsyncSync: ((fd: number) => {
          ops.push(ops.includes('rename') ? 'fsync_dir' : 'fsync_tmp');
          return fs.fsyncSync(fd);
        }) as typeof fs.fsyncSync,
        closeSync: ((fd: number) => {
          ops.push(ops.includes('rename') ? 'close_dir' : 'close_tmp');
          return fs.closeSync(fd);
        }) as typeof fs.closeSync,
        renameSync: ((oldPath: fs.PathLike, newPath: fs.PathLike) => {
          assert.equal(String(oldPath), capturedTmpPath);
          assert.equal(String(newPath), localEnv.dbFile);
          assert.ok(fs.existsSync(capturedTmpPath), 'Temp file must exist before rename');
          ops.push('rename');
          return fs.renameSync(oldPath, newPath);
        }) as typeof fs.renameSync,
      },
    });

    const incoming = buildFull25Snapshot('LOCAL_NEW');
    const res = await restoreFullDatabaseSnapshot(incoming, { mode: 'replace' });

    assert.equal(res.success, true);
    assert.equal(res.atomicity, 'best_effort_non_transactional');
    assert.equal(res.safetyBackupCreated, true);
    assert.equal(res.safetyBackupVerified, true);

    // Exact POSIX ordering: open -> write -> fsync -> close -> rename -> open_dir -> fsync_dir -> close_dir
    assert.ok(ops.indexOf('open_tmp') < ops.indexOf('write_tmp'));
    assert.ok(ops.indexOf('write_tmp') < ops.indexOf('fsync_tmp'));
    assert.ok(ops.indexOf('fsync_tmp') < ops.indexOf('close_tmp'));
    assert.ok(ops.indexOf('close_tmp') < ops.indexOf('rename'));
    assert.ok(ops.indexOf('rename') < ops.indexOf('fsync_dir'));

    // Zero abandoned temp files left behind
    assert.deepEqual(listTempFiles(localEnv.dbDir), []);

    // Verify actual on-disk file contents across all 25 collections + excluded fields
    const onDisk = JSON.parse(fs.readFileSync(localEnv.dbFile, 'utf-8'));
    assert.deepEqual(Object.keys(onDisk.records), ['27-12-2026_LOCAL_NEW']);
    assert.deepEqual(Object.keys(onDisk.serials), ['BAT-LOCAL_NEW-1']);
    assert.ok(onDisk.chargerBoxes.box_LOCAL_NEW_1);
    assert.equal(onDisk.chargerBoxTransactions[0].id, 'btx_LOCAL_NEW_1');
    assert.ok(onDisk.chassisSerials['CHS-LOCAL_NEW-1']);
    assert.ok(onDisk.motorSerials['MTR-LOCAL_NEW-1']);
    assert.ok(onDisk.controllerSerials['CTL-LOCAL_NEW-1']);
    assert.ok(onDisk.manufacturingLogs.mfg_LOCAL_NEW_1);
    assert.equal(onDisk.branchTransfers[0].id, 'tr_LOCAL_NEW_1');

    // Excluded credentials & config preserved on disk
    assert.equal(onDisk.adminCredentials.hash, 'keep-local-admin-hash');
    assert.equal(onDisk.branchCredentials.main.hash, 'keep-local-branch-hash');
    assert.equal(onDisk.sessionSecrets.adminSecret, 'sec-a');
    assert.equal(onDisk.resetEpoch, 'epoch-local-1');

    // Verified counts match restored collections
    assert.equal(res.verifiedCounts?.records, 1);
    assert.equal(res.verifiedCounts?.serials, 1);
    assert.equal(res.verifiedCounts?.chargerBoxes, 1);
    assert.equal(res.verifiedCounts?.chargerBoxTransactions, 1);
    assert.equal(res.verifiedCounts?.transfers, 1);
  } finally {
    localEnv.cleanup();
  }
});

test('P0-3 Local B/C/D/E/F/H: Temp creation, partial/malformed write, fsync, close, and rename failures leave original DB byte-for-byte intact and clean up temp files', async () => {
  const localEnv = setupTempLocalDbEnv();
  const incoming = buildFull25Snapshot('LOCAL_FAIL');

  const scenarios: Array<{
    name: string;
    fsOps: Partial<Parameters<typeof writeJsonFileAtomically>[2]>;
    expectedErr: RegExp;
  }> = [
    {
      name: 'B: temp creation failure (EACCES)',
      fsOps: {
        openSync: ((p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
          if (flags === 'wx') {
            const e: any = new Error('permission denied');
            e.code = 'EACCES';
            throw e;
          }
          return fs.openSync(p, flags, mode);
        }) as typeof fs.openSync,
      },
      expectedErr: /permission denied/i,
    },
    {
      name: 'C/H: interrupted partial malformed write (ENOSPC)',
      fsOps: {
        writeSync: ((fd: number) => {
          // Simulate partial malformed JSON written to temp file before disk fills up
          const partial = Buffer.from('{"records":{"broken":', 'utf-8');
          fs.writeSync(fd, partial, 0, partial.byteLength);
          const e: any = new Error('no space left on device');
          e.code = 'ENOSPC';
          throw e;
        }) as unknown as typeof fs.writeSync,
      },
      expectedErr: /no space left/i,
    },
    {
      name: 'H: stalled 0-byte write',
      fsOps: {
        writeSync: (() => 0) as unknown as typeof fs.writeSync,
      },
      expectedErr: /stalled at offset 0/i,
    },
    {
      name: 'D: file fsync failure (EIO)',
      fsOps: {
        fsyncSync: (() => {
          const e: any = new Error('i/o error during fsync');
          e.code = 'EIO';
          throw e;
        }) as typeof fs.fsyncSync,
      },
      expectedErr: /i\/o error during fsync/i,
    },
    {
      name: 'F: close failure after fsync',
      fsOps: {
        closeSync: ((fd: number) => {
          fs.closeSync(fd);
          const e: any = new Error('close failed');
          e.code = 'EIO';
          throw e;
        }) as typeof fs.closeSync,
      },
      expectedErr: /close failed/i,
    },
    {
      name: 'E: rename failure (EXDEV)',
      fsOps: {
        renameSync: (() => {
          const e: any = new Error('cross-device link not permitted');
          e.code = 'EXDEV';
          throw e;
        }) as typeof fs.renameSync,
      },
      expectedErr: /cross-device link/i,
    },
  ];

  try {
    for (const sc of scenarios) {
      __setRestoreAdaptersForTesting({ atomicFsOps: sc.fsOps });
      await assert.rejects(
        () => restoreFullDatabaseSnapshot(incoming, { mode: 'replace' }),
        sc.expectedErr,
        sc.name
      );

      // Original DB file MUST remain byte-for-byte identical and valid JSON
      const actualAfter = fs.readFileSync(localEnv.dbFile, 'utf-8');
      assert.equal(actualAfter, localEnv.originalJson, `${sc.name}: original file must remain untouched`);
      const parsedAfter = JSON.parse(actualAfter);
      assert.ok(parsedAfter.records['27-12-2026_LOCAL_ORIG'], `${sc.name}: original records intact`);

      // Zero abandoned temp files left behind
      assert.deepEqual(listTempFiles(localEnv.dbDir), [], `${sc.name}: temp files must be cleaned up`);
    }
  } finally {
    localEnv.cleanup();
  }
});

test('P0-3 Local Post-Rename Verification Failure: Atomically rolls back to exact pre-restore bytes without silently initializing empty DB', async () => {
  const localEnv = setupTempLocalDbEnv();
  try {
    __setRestoreAdaptersForTesting({
      postRestoreVerifyHook: async () => {
        throw new Error('simulated post-rename invariant mismatch');
      },
    });

    await assert.rejects(
      () => restoreFullDatabaseSnapshot(buildFull25Snapshot('LOCAL_BAD_VERIFY'), { mode: 'replace' }),
      /atomically restored and byte-verified from pre-restore state/i
    );

    // Exact original bytes restored (NOT empty DB, NOT partial restore)
    const afterRollback = fs.readFileSync(localEnv.dbFile, 'utf-8');
    assert.equal(afterRollback, localEnv.originalJson);
    assert.deepEqual(listTempFiles(localEnv.dbDir), []);

    // Also test read-back corruption returning malformed JSON triggers rollback
    __setRestoreAdaptersForTesting({
      atomicFsOps: {
        readFileSync: ((p: fs.PathLike, enc?: any) => {
          const stack = new Error().stack || '';
          if (String(p) === localEnv.dbFile && stack.includes('readLocalFileStrict')) {
            // Return valid JSON only for the pre-restore read; corrupt the first post-rename read
            if (!(globalThis as any).__p03_corrupted_once) {
              (globalThis as any).__p03_corrupted_once = 'seen_pre';
              return fs.readFileSync(p, enc);
            }
            if ((globalThis as any).__p03_corrupted_once === 'seen_pre') {
              (globalThis as any).__p03_corrupted_once = 'corrupted';
              return Buffer.from('{corrupted-json', 'utf-8');
            }
          }
          return fs.readFileSync(p, enc);
        }) as typeof fs.readFileSync,
      },
    });
    delete (globalThis as any).__p03_corrupted_once;

    await assert.rejects(
      () => restoreFullDatabaseSnapshot(buildFull25Snapshot('LOCAL_CORRUPT_READ'), { mode: 'replace' }),
      /post-rename verification failed.*atomically restored/i
    );
    assert.equal(fs.readFileSync(localEnv.dbFile, 'utf-8'), localEnv.originalJson);
    delete (globalThis as any).__p03_corrupted_once;
  } finally {
    delete (globalThis as any).__p03_corrupted_once;
    localEnv.cleanup();
  }
});

test('P0-3 Local I: Normal local database persistence continues working with atomic file replacement', async () => {
  const localEnv = setupTempLocalDbEnv();
  try {
    const res = await saveRecordWithStatus({
      date: '30-12-2026',
      branchId: 'main_branch',
      stock: { b1: 11 },
      inStock: { b1: 11 },
      outStock: {},
      lastModified: new Date().toISOString(),
    } as any);
    assert.ok(res.record && res.record.date === '30-12-2026');

    const onDisk = JSON.parse(fs.readFileSync(localEnv.dbFile, 'utf-8'));
    assert.ok(onDisk.records['main_branch::30-12-2026'] || onDisk.records['30-12-2026']);
    assert.ok(onDisk.records['27-12-2026_LOCAL_ORIG'], 'Existing local records preserved');
    assert.deepEqual(listTempFiles(localEnv.dbDir), []);
  } finally {
    localEnv.cleanup();
  }
});

// =========================================================================
// V1.4 P0-3 Final Preflight — Pre-Restore Local Database Safety Verification
// =========================================================================

function setupTempLegacyLocalDbEnv() {
  const backupEnv = setupTempBackupEnv();
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volmo-p03-preflight-'));
  const activeFile = path.join(dbDir, '.runtime-db-cache.json');
  const legacyFile = path.join(dbDir, 'database.json');
  const prevEnv = {
    NODE_ENV: process.env.NODE_ENV,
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
  for (const key of Object.keys(prevEnv)) {
    if (key !== 'NODE_ENV') delete process.env[key];
  }

  __setDbAdaptersForTesting({
    pgPool: null,
    isPostgresConnected: false,
    supabaseClient: null,
    isSupabaseReady: false,
  });
  __setLocalDataFileForTesting(activeFile, legacyFile);

  return {
    dbDir,
    activeFile,
    legacyFile,
    backupDir: backupEnv.dir,
    cleanup: () => {
      __setLocalDataFileForTesting(null, null);
      resetAdapters();
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(dbDir, { recursive: true, force: true });
      backupEnv.cleanup();
    },
  };
}

test('P0-3 Preflight 1: Corrupted active local DB aborts with 503 before safety export/upload and preserves bytes byte-for-byte', async () => {
  const env = setupTempLegacyLocalDbEnv();
  const corruptedBytes = Buffer.from('{ "records": { broken', 'utf-8');
  fs.writeFileSync(env.activeFile, corruptedBytes);

  let exportCalls = 0;
  let uploadCalls = 0;
  let verifyCalls = 0;

  try {
    __setRestoreAdaptersForTesting({
      exportPreRestoreSnapshot: async () => {
        exportCalls += 1;
        throw new Error('exportPreRestoreSnapshot MUST NOT be called when active local DB is corrupted');
      },
      uploadSafetyBackup: async (...args) => {
        uploadCalls += 1;
        return uploadSnapshotToCloudSpace(...args);
      },
      verifySafetyBackup: async (...args) => {
        verifyCalls += 1;
        return verifyBackupIntegrity(...args);
      },
    });

    await assert.rejects(
      () => restoreFullDatabaseSnapshot(buildFull25Snapshot('NOPE_CORRUPT'), { mode: 'replace' }),
      (err: any) => err?.statusCode === 503 && /preflight validation/i.test(String(err?.message))
    );

    assert.equal(exportCalls, 0, 'Safety export must never be reached for corrupted local DB');
    assert.equal(uploadCalls, 0, 'Cloudinary/safety upload must never be reached for corrupted local DB');
    assert.equal(verifyCalls, 0, 'Safety verification must never be reached for corrupted local DB');
    assert.ok(fs.readFileSync(env.activeFile).equals(corruptedBytes), 'Corrupted bytes must remain byte-for-byte unchanged');
    assert.deepEqual(listTempFiles(env.dbDir), []);
    assert.deepEqual(fs.readdirSync(env.backupDir), [], 'No safety backup file should be written on preflight abort');
  } finally {
    env.cleanup();
  }
});

test('P0-3 Preflight 2: Invalid JSON root types (array, string, null, number) abort with 503 before export/upload and preserve bytes', async () => {
  const env = setupTempLegacyLocalDbEnv();
  const invalidRoots = ['[]', '"hello"', 'null', '123'];

  try {
    for (const raw of invalidRoots) {
      const rawBytes = Buffer.from(raw, 'utf-8');
      fs.writeFileSync(env.activeFile, rawBytes);
      let exportCalls = 0;
      let uploadCalls = 0;

      __setRestoreAdaptersForTesting({
        exportPreRestoreSnapshot: async () => {
          exportCalls += 1;
          throw new Error('must not export');
        },
        uploadSafetyBackup: async (...args) => {
          uploadCalls += 1;
          return uploadSnapshotToCloudSpace(...args);
        },
      });

      await assert.rejects(
        () => restoreFullDatabaseSnapshot(buildFull25Snapshot('NOPE_ROOT'), { mode: 'replace' }),
        (err: any) => err?.statusCode === 503 && /not a valid JSON object|plain JSON object/i.test(String(err?.message)),
        `Root payload ${raw} must be rejected`
      );

      assert.equal(exportCalls, 0, `Root ${raw}: export must not run`);
      assert.equal(uploadCalls, 0, `Root ${raw}: upload must not run`);
      assert.ok(fs.readFileSync(env.activeFile).equals(rawBytes), `Root ${raw}: bytes must stay intact`);
      assert.deepEqual(listTempFiles(env.dbDir), []);
    }
  } finally {
    env.cleanup();
  }
});

test('P0-3 Preflight 3: Structurally invalid local DB states abort with 503 before export/upload and preserve bytes', async () => {
  const env = setupTempLegacyLocalDbEnv();
  const invalidStates: Array<{ label: string; payload: unknown }> = [
    { label: 'missing records', payload: {} },
    { label: 'records is array', payload: { records: [] } },
    { label: 'invalid record entry', payload: { records: { k: 'bad' } } },
    { label: 'serials is array', payload: { records: {}, serials: [] } },
    { label: 'invalid serial entry', payload: { records: {}, serials: { s1: 42 } } },
    { label: 'branchTransfers is object', payload: { records: {}, branchTransfers: {} } },
    { label: 'chargerBoxes is array', payload: { records: {}, chargerBoxes: [] } },
    { label: 'logs is object', payload: { records: {}, logs: {} } },
  ];

  try {
    for (const item of invalidStates) {
      const rawBytes = Buffer.from(JSON.stringify(item.payload, null, 2), 'utf-8');
      fs.writeFileSync(env.activeFile, rawBytes);
      let exportCalls = 0;
      let uploadCalls = 0;

      __setRestoreAdaptersForTesting({
        exportPreRestoreSnapshot: async () => {
          exportCalls += 1;
          throw new Error('must not export');
        },
        uploadSafetyBackup: async (...args) => {
          uploadCalls += 1;
          return uploadSnapshotToCloudSpace(...args);
        },
      });

      await assert.rejects(
        () => restoreFullDatabaseSnapshot(buildFull25Snapshot('NOPE_STRUCT'), { mode: 'replace' }),
        (err: any) => err?.statusCode === 503 && /preflight validation/i.test(String(err?.message)),
        `${item.label} must be rejected`
      );

      assert.equal(exportCalls, 0, `${item.label}: export must not run`);
      assert.equal(uploadCalls, 0, `${item.label}: upload must not run`);
      assert.ok(fs.readFileSync(env.activeFile).equals(rawBytes), `${item.label}: bytes must stay intact`);
      assert.deepEqual(listTempFiles(env.dbDir), []);
    }
  } finally {
    env.cleanup();
  }
});

test('P0-3 Preflight 4: Valid active local DB exports directly from preflight-validated state without calling readLocalFile fallback', async () => {
  const env = setupTempLegacyLocalDbEnv();
  const seedState = {
    ...buildFull25Snapshot('ACTIVE_SAFE').state,
    adminCredentials: { hash: 'admin-hash-keep', salt: 'salt-1', adminLabel: 'Admin', claimedAt: '2026-01-01T00:00:00.000Z' },
    resetEpoch: 'epoch-preflight-1',
  };
  fs.writeFileSync(env.activeFile, JSON.stringify(seedState, null, 2), 'utf-8');

  let capturedSafetyPayload: any = null;
  let readLocalFileFallbackHit = false;

  try {
    __setRestoreAdaptersForTesting({
      atomicFsOps: {
        readFileSync: ((p: fs.PathLike, enc?: any) => {
          const stack = new Error().stack || '';
          if (/\breadLocalFile\b/.test(stack) && !stack.includes('readLocalFileStrict')) {
            readLocalFileFallbackHit = true;
          }
          return fs.readFileSync(p, enc);
        }) as typeof fs.readFileSync,
      },
      uploadSafetyBackup: async (payload, ...rest) => {
        capturedSafetyPayload = structuredClone(payload);
        return uploadSnapshotToCloudSpace(payload, ...rest);
      },
    });

    const res = await restoreFullDatabaseSnapshot(buildFull25Snapshot('ACTIVE_NEW'), { mode: 'replace' });
    assert.equal(res.success, true);
    assert.equal(readLocalFileFallbackHit, false, 'Restore must never fall back to readLocalFile()');
    assert.ok(capturedSafetyPayload?.state?.records?.['27-12-2026_ACTIVE_SAFE'], 'Safety backup must contain validated pre-restore active record');

    const onDisk = JSON.parse(fs.readFileSync(env.activeFile, 'utf-8'));
    assert.ok(onDisk.records['27-12-2026_ACTIVE_NEW']);
    assert.equal(onDisk.adminCredentials.hash, 'admin-hash-keep');
    assert.equal(onDisk.resetEpoch, 'epoch-preflight-1');
    assert.deepEqual(listTempFiles(env.dbDir), []);
  } finally {
    env.cleanup();
  }
});

test('P0-3 Preflight 5: Active file missing with valid legacy file selects and exports legacy state, writes active file, and leaves legacy file untouched', async () => {
  const env = setupTempLegacyLocalDbEnv();
  const legacyState = buildFull25Snapshot('LEGACY_SRC').state;
  const legacyBytes = Buffer.from(JSON.stringify(legacyState, null, 2), 'utf-8');
  fs.writeFileSync(env.legacyFile, legacyBytes);
  assert.equal(fs.existsSync(env.activeFile), false);

  let capturedSafetyPayload: any = null;

  try {
    __setRestoreAdaptersForTesting({
      uploadSafetyBackup: async (payload, ...rest) => {
        capturedSafetyPayload = structuredClone(payload);
        return uploadSnapshotToCloudSpace(payload, ...rest);
      },
    });

    const res = await restoreFullDatabaseSnapshot(buildFull25Snapshot('LEGACY_NEW'), { mode: 'replace' });
    assert.equal(res.success, true);
    assert.ok(capturedSafetyPayload?.state?.records?.['27-12-2026_LEGACY_SRC'], 'Safety backup must capture legacy database state');
    assert.ok(fs.existsSync(env.activeFile), 'Active file must be atomically created on successful restore');

    const activeOnDisk = JSON.parse(fs.readFileSync(env.activeFile, 'utf-8'));
    assert.ok(activeOnDisk.records['27-12-2026_LEGACY_NEW']);
    assert.ok(fs.readFileSync(env.legacyFile).equals(legacyBytes), 'Legacy file must remain byte-for-byte untouched');
    assert.deepEqual(listTempFiles(env.dbDir), []);
  } finally {
    env.cleanup();
  }
});

test('P0-3 Preflight 6: Active file missing with corrupted legacy file aborts with 503 before export/upload, leaves legacy untouched, and does not create active file', async () => {
  const env = setupTempLegacyLocalDbEnv();
  const corruptedLegacy = Buffer.from('{ "records": { broken', 'utf-8');
  fs.writeFileSync(env.legacyFile, corruptedLegacy);
  assert.equal(fs.existsSync(env.activeFile), false);

  let exportCalls = 0;
  let uploadCalls = 0;

  try {
    __setRestoreAdaptersForTesting({
      exportPreRestoreSnapshot: async () => {
        exportCalls += 1;
        throw new Error('must not export');
      },
      uploadSafetyBackup: async (...args) => {
        uploadCalls += 1;
        return uploadSnapshotToCloudSpace(...args);
      },
    });

    await assert.rejects(
      () => restoreFullDatabaseSnapshot(buildFull25Snapshot('NOPE_LEGACY'), { mode: 'replace' }),
      (err: any) => err?.statusCode === 503 && /preflight validation/i.test(String(err?.message))
    );

    assert.equal(exportCalls, 0);
    assert.equal(uploadCalls, 0);
    assert.equal(fs.existsSync(env.activeFile), false, 'Active file must not be created when legacy preflight fails');
    assert.ok(fs.readFileSync(env.legacyFile).equals(corruptedLegacy), 'Corrupted legacy file must remain byte-for-byte unchanged');
    assert.deepEqual(listTempFiles(env.dbDir), []);
  } finally {
    env.cleanup();
  }
});

test('P0-3 Preflight 7: Active missing with valid legacy file removes newly created active file on post-rename verify failure and leaves legacy file untouched', async () => {
  const env = setupTempLegacyLocalDbEnv();
  const legacyBytes = Buffer.from(JSON.stringify(buildFull25Snapshot('LEGACY_KEEP').state, null, 2), 'utf-8');
  fs.writeFileSync(env.legacyFile, legacyBytes);

  try {
    __setRestoreAdaptersForTesting({
      postRestoreVerifyHook: async () => {
        throw new Error('simulated legacy post-rename failure');
      },
    });

    await assert.rejects(
      () => restoreFullDatabaseSnapshot(buildFull25Snapshot('LEGACY_ROLLBACK'), { mode: 'replace' }),
      /removed invalid newly created active database file.*legacy database file remains untouched/i
    );

    assert.equal(fs.existsSync(env.activeFile), false, 'Newly created invalid active file must be unlinked on rollback');
    assert.ok(fs.readFileSync(env.legacyFile).equals(legacyBytes), 'Legacy file must remain byte-for-byte untouched');
    assert.deepEqual(listTempFiles(env.dbDir), []);
  } finally {
    env.cleanup();
  }
});

test('P0-3 Preflight 8: Both active and legacy files missing initializes fresh state in memory only, exports it in safety backup, and creates active file only after safety backup', async () => {
  const env = setupTempLegacyLocalDbEnv();
  assert.equal(fs.existsSync(env.activeFile), false);
  assert.equal(fs.existsSync(env.legacyFile), false);

  let capturedSafetyPayload: any = null;
  let activeExistedDuringUpload = true;

  try {
    __setRestoreAdaptersForTesting({
      uploadSafetyBackup: async (payload, ...rest) => {
        activeExistedDuringUpload = fs.existsSync(env.activeFile);
        capturedSafetyPayload = structuredClone(payload);
        return uploadSnapshotToCloudSpace(payload, ...rest);
      },
    });

    const res = await restoreFullDatabaseSnapshot(buildFull25Snapshot('FIRST_INIT'), { mode: 'replace' });
    assert.equal(res.success, true);
    assert.equal(activeExistedDuringUpload, false, 'Active file must NOT be written to disk before safety backup completes');
    assert.equal(capturedSafetyPayload?.version, 1);
    assert.equal(typeof capturedSafetyPayload?.state?.records, 'object');
    assert.equal(Array.isArray(capturedSafetyPayload?.state?.records), false);

    assert.equal(fs.existsSync(env.activeFile), true, 'Active file must be atomically created after safety backup');
    assert.equal(fs.existsSync(env.legacyFile), false, 'Legacy file must remain absent');
    const onDisk = JSON.parse(fs.readFileSync(env.activeFile, 'utf-8'));
    assert.ok(onDisk.records['27-12-2026_FIRST_INIT']);
    assert.deepEqual(listTempFiles(env.dbDir), []);
  } finally {
    env.cleanup();
  }
});

test('P0-3 Preflight 9: Both active and legacy files missing removes newly created active file on post-rename verify failure', async () => {
  const env = setupTempLegacyLocalDbEnv();

  try {
    __setRestoreAdaptersForTesting({
      postRestoreVerifyHook: async () => {
        throw new Error('simulated first-init verify failure');
      },
    });

    await assert.rejects(
      () => restoreFullDatabaseSnapshot(buildFull25Snapshot('INIT_ROLLBACK'), { mode: 'replace' }),
      /removed invalid newly created database file/i
    );

    assert.equal(fs.existsSync(env.activeFile), false, 'Invalid newly created active file must be removed');
    assert.equal(fs.existsSync(env.legacyFile), false);
    assert.deepEqual(listTempFiles(env.dbDir), []);
  } finally {
    env.cleanup();
  }
});

test('P0-3 Preflight 10: Strict remote mode required rejects local JSON restore with 503 before export/upload and leaves active/legacy files unchanged', async () => {
  const env = setupTempLegacyLocalDbEnv();
  const activeBytes = Buffer.from('{ "records": { broken', 'utf-8');
  fs.writeFileSync(env.activeFile, activeBytes);
  process.env.RENDER = 'true';

  let exportCalls = 0;
  let uploadCalls = 0;

  try {
    __setRestoreAdaptersForTesting({
      exportPreRestoreSnapshot: async () => {
        exportCalls += 1;
        throw new Error('must not export');
      },
      uploadSafetyBackup: async (...args) => {
        uploadCalls += 1;
        return uploadSnapshotToCloudSpace(...args);
      },
    });

    await assert.rejects(
      () => restoreFullDatabaseSnapshot(buildFull25Snapshot('NOPE_STRICT'), { mode: 'replace' }),
      (err: any) =>
        (err?.statusCode === 503 || err?.name === 'RemoteDbUnavailableError') &&
        /not configured|strict remote database mode is required/i.test(String(err?.message))
    );

    assert.equal(exportCalls, 0);
    assert.equal(uploadCalls, 0);
    assert.ok(fs.readFileSync(env.activeFile).equals(activeBytes));
    assert.deepEqual(listTempFiles(env.dbDir), []);
  } finally {
    env.cleanup();
  }
});

test('P0-3 Preflight 11: Remote PostgreSQL mode skips local JSON preflight even when active local file is corrupted', async () => {
  const env = setupTempLegacyLocalDbEnv();
  const corruptedBytes = Buffer.from('{ "records": { broken', 'utf-8');
  fs.writeFileSync(env.activeFile, corruptedBytes);

  const pool = new TransactionalRestoreMockPgPool();
  seedExcludedAndLiveState(pool, 'PG_OLD');
  __setDbAdaptersForTesting({
    pgPool: pool,
    isPostgresConnected: true,
    supabaseClient: null,
    isSupabaseReady: false,
  });

  try {
    const res = await restoreFullDatabaseSnapshot(buildFull25Snapshot('PG_NEW'), { mode: 'replace' });
    assert.equal(res.success, true);
    assert.equal(res.atomicity, 'postgresql_transaction');
    assert.ok(pool.stock_records.has('27-12-2026_PG_NEW'));
    assert.ok(fs.readFileSync(env.activeFile).equals(corruptedBytes), 'PG mode must not inspect or rewrite local file during preflight');
  } finally {
    env.cleanup();
  }
});

test('P0-3 Preflight 12: Remote Supabase REST mode skips local JSON preflight even when the active local database is corrupted', async () => {
  const env = setupTempLegacyLocalDbEnv();
  const corruptedBytes = Buffer.from('{ "records": { broken', 'utf-8');
  fs.writeFileSync(env.activeFile, corruptedBytes);

  const store: Record<string, Map<string, any>> = {
    stock_records: new Map([['main_branch::27-12-2026', { date: '27-12-2026', branchId: 'main_branch' }]]),
    battery_serials: new Map([['BAT-SUPA-OLD-1', { serialNo: 'BAT-SUPA-OLD-1', modelId: 'b1' }]]),
    battery_metadata: new Map([['branch_transfers', [{ id: 'tr_SUPA_OLD_1', status: 'pending' }]]]),
  };

  let failBranchTransfers = true;
  let capturedSafetyPayload: any = null;
  let readLocalFileStrictCalled = false;

  const makeClient = () => ({
    rpc: async (fnName: string, args: any) => {
      if (fnName !== 'rpc_restore_full_snapshot') {
        return { data: null, error: { code: '42883', message: `Unknown RPC ${fnName}` } };
      }
      const p = args?.p_payload || {};
      const snapStock = structuredClone(Array.from(store.stock_records.entries()));
      const snapSerials = structuredClone(Array.from(store.battery_serials.entries()));
      const snapMeta = structuredClone(Array.from(store.battery_metadata.entries()));
      try {
        if (p.mode === 'replace') store.stock_records.clear();
        for (const r of p.stockRecords || []) store.stock_records.set(r.date, structuredClone(r.data));
        if (p.hasSerials) {
          if (p.mode === 'replace') store.battery_serials.clear();
          for (const s of p.batterySerials || []) store.battery_serials.set(s.serialNo, structuredClone(s.data));
        }
        for (const m of p.metadataEntries || []) {
          if (m.key === 'branch_transfers' && failBranchTransfers) {
            throw new Error('simulated supabase failure');
          }
          store.battery_metadata.set(m.key, structuredClone(m.data));
        }
        return { data: { ok: true, mode: p.mode }, error: null };
      } catch (err: any) {
        store.stock_records = new Map(snapStock);
        store.battery_serials = new Map(snapSerials);
        store.battery_metadata = new Map(snapMeta);
        return { data: null, error: { message: err?.message || 'restore rpc failed' } };
      }
    },
    from: (table: string) => ({
      select: () => ({
        eq: (_col: string, val: string) => {
          const hit = store[table].get(val);
          const row =
            hit !== undefined
              ? table === 'stock_records'
                ? { date: val, data: hit }
                : table === 'battery_serials'
                ? { serial_no: val, data: hit }
                : { key: val, data: hit }
              : null;
          return {
            maybeSingle: async () => ({ data: row, error: null }),
            single: async () => ({ data: row, error: row ? null : { message: 'not found' } }),
          };
        },
        order: () => ({
          range: async () => ({
            data: Array.from(store[table].entries()).map(([k, data]) =>
              table === 'stock_records'
                ? { date: k, data }
                : table === 'battery_serials'
                ? { serial_no: k, data }
                : { key: k, data }
            ),
            error: null,
          }),
        }),
        range: async () => ({
          data: Array.from(store[table].entries()).map(([k, data]) =>
            table === 'stock_records'
              ? { date: k, data }
              : table === 'battery_serials'
              ? { serial_no: k, data }
              : { key: k, data }
          ),
          error: null,
        }),
      }),
    }),
  });

  __setDbAdaptersForTesting({
    pgPool: null,
    isPostgresConnected: false,
    supabaseClient: makeClient(),
    isSupabaseReady: true,
  });

  __setRestoreAdaptersForTesting({
    atomicFsOps: {
      readFileSync: ((p: fs.PathLike, enc?: any) => {
        const stack = new Error().stack || '';
        if (String(p) === env.activeFile && stack.includes('readLocalFileStrict')) {
          readLocalFileStrictCalled = true;
        }
        return fs.readFileSync(p, enc);
      }) as typeof fs.readFileSync,
    },
    uploadSafetyBackup: async (payload, ...rest) => {
      capturedSafetyPayload = structuredClone(payload);
      return uploadSnapshotToCloudSpace(payload, ...rest);
    },
  });

  try {
    // 1. Mid-restore failure rolls back cleanly inside PostgreSQL (not local preflight rejection)
    await assert.rejects(
      () => restoreFullDatabaseSnapshot(buildFull25Snapshot('SUPA_PF_FAIL'), { mode: 'replace' }),
      /rolled back cleanly in PostgreSQL/i
    );
    assert.equal(readLocalFileStrictCalled, false, 'Supabase RPC mode must skip local JSON preflight');
    assert.deepEqual(Array.from(store.stock_records.keys()), ['main_branch::27-12-2026']);
    assert.deepEqual(Array.from(store.battery_serials.keys()), ['BAT-SUPA-OLD-1']);
    assert.equal(store.battery_metadata.get('branch_transfers')[0].id, 'tr_SUPA_OLD_1');
    assert.ok(fs.readFileSync(env.activeFile).equals(corruptedBytes), 'Corrupted local file must remain byte-for-byte unchanged after rollback');

    // 2. Valid restore succeeds through Supabase RPC path and keeps corrupted local file untouched
    failBranchTransfers = false;
    capturedSafetyPayload = null;
    const okRes = await restoreFullDatabaseSnapshot(buildFull25Snapshot('SUPA_PF_NEW'), { mode: 'replace' });
    assert.equal(okRes.success, true);
    assert.equal(okRes.atomicity, 'postgresql_transaction');
    assert.equal(okRes.safetyBackupCreated, true);
    assert.equal(okRes.safetyBackupVerified, true);
    assert.equal(readLocalFileStrictCalled, false, 'Supabase RPC mode must never run local JSON preflight');
    assert.ok(capturedSafetyPayload?.state?.records?.['main_branch::27-12-2026'], 'Safety backup must reflect Supabase state');
    assert.ok(store.stock_records.has('27-12-2026_SUPA_PF_NEW'));
    assert.ok(store.battery_serials.has('BAT-SUPA_PF_NEW-1'));
    assert.equal(store.battery_metadata.get('branch_transfers')[0].id, 'tr_SUPA_PF_NEW_1');
    assert.ok(fs.readFileSync(env.activeFile).equals(corruptedBytes), 'Corrupted local file must remain byte-for-byte unchanged after successful Supabase restore');
    assert.deepEqual(listTempFiles(env.dbDir), []);
  } finally {
    env.cleanup();
  }
});



