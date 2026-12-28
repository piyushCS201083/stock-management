import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  __setDbAdaptersForTesting,
  __runWithDbKeyLockForTesting,
  __pgQueryForTesting,
  __withPgSavepointForTesting,
  buildPgSslConfig,
  hashLockKeyToBigInt,
  deleteRecord,
  deleteSerial,
  deleteChargerLedger,
  deleteChargerSerial,
  deleteVehicleLedger,
  deleteVehicleSerial,
  deleteComponentLedger,
  deleteComponentSerial,
  deleteBranchTransfer,
  adminDeleteBranchTransferWithUndo,
  reconcileZeroStockAndExcessSerialsServer,
  saveRecordWithStatus,
  saveSerialWithStatus,
  bulkSaveSerialsWithStatus,
  saveChargerLedgerWithStatus,
  saveChargerSerialWithStatus,
  saveVehicleLedgerWithStatus,
  saveVehicleSerialWithStatus,
  saveComponentLedgerWithStatus,
  saveComponentSerialWithStatus,
  createBranchTransfer,
  receiveBranchTransfers,
  getSyncTombstonesSince,
  getAllSerials,
  getBranchTransfers,
  recordSyncTombstone,
} from '../server/db.ts';

interface TxSnapshot {
  stock_records: Map<string, any>;
  battery_serials: Map<string, any>;
  battery_metadata: Map<string, any>;
  sync_tombstones: Array<any>;
  audit_logs: Array<any>;
  nextTombstoneId: number;
  clientAdvisoryLocks: Set<string>;
}

class TransactionalMockPgPool {
  stock_records = new Map<string, any>();
  battery_serials = new Map<string, any>();
  battery_metadata = new Map<string, any>();
  sync_tombstones: Array<any> = [];
  audit_logs: Array<any> = [];
  nextTombstoneId = 1;

  // Cross-connection PostgreSQL advisory transaction lock table
  private activeAdvisoryLocks = new Map<string, number>();
  private lockWaiters = new Map<string, Array<() => void>>();

  // Instrumentation
  checkedOutCount = 0;
  totalCheckouts = 0;
  totalReleases = 0;
  commits = 0;
  rollbacks = 0;
  queryLog: Array<{ clientId: number; sql: string; params?: any[]; inTx: boolean }> = [];
  failOnSql?: (sql: string, params?: any[]) => Error | null;
  private nextClientId = 1;

  private cloneState(clientId: number): TxSnapshot {
    const clientAdvisoryLocks = new Set<string>();
    for (const [lockId, owner] of this.activeAdvisoryLocks.entries()) {
      if (owner === clientId) clientAdvisoryLocks.add(lockId);
    }
    return {
      stock_records: new Map(
        Array.from(this.stock_records.entries()).map(([k, v]) => [k, structuredClone(v)])
      ),
      battery_serials: new Map(
        Array.from(this.battery_serials.entries()).map(([k, v]) => [k, structuredClone(v)])
      ),
      battery_metadata: new Map(
        Array.from(this.battery_metadata.entries()).map(([k, v]) => [k, structuredClone(v)])
      ),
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
          const waiters = this.lockWaiters.get(lockId);
          if (waiters && waiters.length > 0) {
            const next = waiters.shift()!;
            if (waiters.length === 0) this.lockWaiters.delete(lockId);
            next();
          }
        }
      }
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
        this.activeAdvisoryLocks.delete(lockId);
        const waiters = this.lockWaiters.get(lockId);
        if (waiters && waiters.length > 0) {
          const next = waiters.shift()!;
          if (waiters.length === 0) this.lockWaiters.delete(lockId);
          next();
        }
      }
    }
  }

  isLockHeld(lockId: string): boolean {
    return this.activeAdvisoryLocks.has(lockId);
  }

  getLockOwner(lockId: string): number | undefined {
    return this.activeAdvisoryLocks.get(lockId);
  }

  private async executeSql(
    clientId: number,
    inTx: boolean,
    sql: string,
    params?: any[]
  ): Promise<{ rows: any[]; rowCount: number }> {
    const trimmed = sql.trim().replace(/\s+/g, ' ');
    this.queryLog.push({ clientId, sql: trimmed, params, inTx });

    if (this.failOnSql) {
      const err = this.failOnSql(trimmed, params);
      if (err) throw err;
    }

    if (/^SELECT 1$/i.test(trimmed)) {
      return { rows: [{ '?column?': 1 }], rowCount: 1 };
    }

    if (/^SELECT pg_advisory_xact_lock(?:_shared)?\(/i.test(trimmed)) {
      let lockId = String(params?.[0] ?? '');
      const hashMatch = trimmed.match(/hashtext\('([^']+)'\)/i);
      if (!lockId && hashMatch) {
        lockId = `hashtext:${hashMatch[1]}`;
      }
      await this.acquireAdvisoryLock(lockId, clientId);
      // In real PostgreSQL autocommit mode, pg_advisory_xact_lock is released immediately!
      if (!inTx) {
        this.releaseLocksForClient(clientId);
      }
      return { rows: [{ pg_advisory_xact_lock: '' }], rowCount: 1 };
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

    // stock_records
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
    if (/^UPDATE stock_records SET data = \$2(?:::jsonb)?, updated_at = NOW\(\) WHERE date = \$1/i.test(trimmed)) {
      const key = params![0];
      if (!this.stock_records.has(key)) return { rows: [], rowCount: 0 };
      if (/IS NOT DISTINCT FROM \$3/i.test(trimmed)) {
        const exp = typeof params![2] === 'string' ? JSON.parse(params![2]) : params![2];
        if (canonicalJson(this.stock_records.get(key)) !== canonicalJson(exp)) {
          return { rows: [], rowCount: 0 };
        }
      }
      const data = typeof params![1] === 'string' ? JSON.parse(params![1]) : params![1];
      this.stock_records.set(key, structuredClone(data));
      return { rows: [{ date: key }], rowCount: 1 };
    }
    if (/^INSERT INTO stock_records/i.test(trimmed)) {
      const key = params![0];
      if (/DO NOTHING/i.test(trimmed) && this.stock_records.has(key)) {
        return { rows: [], rowCount: 0 };
      }
      const data = typeof params![1] === 'string' ? JSON.parse(params![1]) : params![1];
      this.stock_records.set(key, structuredClone(data));
      return { rows: [{ date: key }], rowCount: 1 };
    }
    if (/^DELETE FROM stock_records WHERE date = \$1/i.test(trimmed)) {
      const key = params![0];
      if (!this.stock_records.has(key)) return { rows: [], rowCount: 0 };
      if (/IS NOT DISTINCT FROM \$2/i.test(trimmed)) {
        const exp = typeof params![1] === 'string' ? JSON.parse(params![1]) : params![1];
        if (canonicalJson(this.stock_records.get(key)) !== canonicalJson(exp)) {
          return { rows: [], rowCount: 0 };
        }
      }
      this.stock_records.delete(key);
      return { rows: [{ date: key }], rowCount: 1 };
    }

    // battery_serials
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
      const data = typeof params![1] === 'string' ? JSON.parse(params![1]) : params![1];
      if (!this.battery_serials.has(sn)) return { rows: [], rowCount: 0 };
      if (/IS NOT DISTINCT FROM \$3/i.test(trimmed)) {
        const exp = typeof params![2] === 'string' ? JSON.parse(params![2]) : params![2];
        if (canonicalJson(this.battery_serials.get(sn)) !== canonicalJson(exp)) {
          return { rows: [], rowCount: 0 };
        }
      }
      this.battery_serials.set(sn, structuredClone(data));
      return { rows: [{ serial_no: sn }], rowCount: 1 };
    }
    if (/^DELETE FROM battery_serials WHERE serial_no = \$1/i.test(trimmed)) {
      const sn = params![0];
      if (!this.battery_serials.has(sn)) return { rows: [], rowCount: 0 };
      if (/IS NOT DISTINCT FROM \$2/i.test(trimmed)) {
        const exp = typeof params![1] === 'string' ? JSON.parse(params![1]) : params![1];
        if (canonicalJson(this.battery_serials.get(sn)) !== canonicalJson(exp)) {
          return { rows: [], rowCount: 0 };
        }
      }
      this.battery_serials.delete(sn);
      return { rows: [{ serial_no: sn }], rowCount: 1 };
    }
    if (/^DELETE FROM battery_serials WHERE serial_no = ANY/i.test(trimmed)) {
      let deleted = 0;
      for (const sn of params![0] || []) {
        if (this.battery_serials.delete(sn)) deleted++;
      }
      return { rows: [], rowCount: deleted };
    }

    // battery_metadata
    if (/^SELECT data FROM battery_metadata WHERE key = \$1/i.test(trimmed)) {
      const row = this.battery_metadata.get(params![0]);
      return { rows: row !== undefined ? [{ data: structuredClone(row) }] : [], rowCount: row !== undefined ? 1 : 0 };
    }
    const metaLitMatch = trimmed.match(/^SELECT data FROM battery_metadata WHERE key = '([^']+)'/i);
    if (metaLitMatch) {
      const row = this.battery_metadata.get(metaLitMatch[1]);
      return { rows: row !== undefined ? [{ data: structuredClone(row) }] : [], rowCount: row !== undefined ? 1 : 0 };
    }
    if (/^SELECT key, data FROM battery_metadata WHERE key = ANY/i.test(trimmed)) {
      const keys: string[] = params![0] || [];
      const rows = keys
        .filter((k) => this.battery_metadata.has(k))
        .map((key) => ({ key, data: structuredClone(this.battery_metadata.get(key)) }));
      return { rows, rowCount: rows.length };
    }
    if (/^UPDATE battery_metadata SET data = \$2(?:::jsonb)?, updated_at = NOW\(\) WHERE key = \$1/i.test(trimmed)) {
      const key = params![0];
      if (!this.battery_metadata.has(key)) return { rows: [], rowCount: 0 };
      if (/IS NOT DISTINCT FROM \$3/i.test(trimmed)) {
        const exp = typeof params![2] === 'string' ? JSON.parse(params![2]) : params![2];
        if (canonicalJson(this.battery_metadata.get(key)) !== canonicalJson(exp)) {
          return { rows: [], rowCount: 0 };
        }
      }
      const data = typeof params![1] === 'string' ? JSON.parse(params![1]) : params![1];
      this.battery_metadata.set(key, structuredClone(data));
      return { rows: [{ key }], rowCount: 1 };
    }
    const metaInsertLit = trimmed.match(/^INSERT INTO battery_metadata\s*\([^)]+\)\s*VALUES\s*\('([^']+)',\s*\$1/i);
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

    // audit_logs
    if (/^INSERT INTO audit_logs/i.test(trimmed)) {
      const action = params![0];
      const details = typeof params![1] === 'string' ? JSON.parse(params![1]) : params![1];
      this.audit_logs.push({ action, details, timestamp: new Date().toISOString() });
      return { rows: [], rowCount: 1 };
    }

    // sync_tombstones
    if (/FROM sync_tombstones/i.test(trimmed)) {
      const sinceIso = params?.[0] && typeof params[0] === 'string' ? params[0] : null;
      let rows = this.sync_tombstones.slice().reverse();
      if (sinceIso && /deleted_at >/i.test(trimmed)) {
        rows = this.sync_tombstones
          .filter((t) => t.deleted_at > sinceIso)
          .slice()
          .sort((a, b) => a.deleted_at.localeCompare(b.deleted_at) || a.id - b.id);
      }
      return {
        rows: rows.map((r) => ({ ...r, cursor_ts: r.deleted_at })),
        rowCount: rows.length,
      };
    }
    if (/^INSERT INTO sync_tombstones/i.test(trimmed)) {
      const [entity_type, entity_key, branch_id, category, deleted_at] = params!;
      const row = {
        id: this.nextTombstoneId++,
        entity_type,
        entity_key,
        branch_id,
        category,
        deleted_at,
        cursor_ts: deleted_at,
      };
      this.sync_tombstones.push(row);
      return { rows: [row], rowCount: 1 };
    }

    return { rows: [], rowCount: 0 };
  }

  async query(sql: string, params?: any[]): Promise<{ rows: any[]; rowCount: number }> {
    // Autocommit pool query (distinct transient client id)
    return this.executeSql(this.nextClientId++, false, sql, params);
  }

  async connect() {
    const clientId = this.nextClientId++;
    this.checkedOutCount++;
    this.totalCheckouts++;
    let inTx = false;
    let released = false;
    let txStartSnap: TxSnapshot | null = null;
    const savepoints = new Map<string, TxSnapshot>();
    const pool = this;

    return {
      async query(sql: string, params?: any[]) {
        const trimmed = sql.trim().replace(/\s+/g, ' ');
        if (/^BEGIN$/i.test(trimmed)) {
          inTx = true;
          txStartSnap = pool.cloneState(clientId);
          savepoints.clear();
          return { rows: [], rowCount: 0 };
        }
        if (/^COMMIT$/i.test(trimmed)) {
          inTx = false;
          txStartSnap = null;
          savepoints.clear();
          pool.commits++;
          pool.releaseLocksForClient(clientId);
          return { rows: [], rowCount: 0 };
        }
        if (/^ROLLBACK$/i.test(trimmed)) {
          if (txStartSnap) {
            pool.restoreState(txStartSnap, clientId);
          }
          inTx = false;
          txStartSnap = null;
          savepoints.clear();
          pool.rollbacks++;
          pool.releaseLocksForClient(clientId);
          return { rows: [], rowCount: 0 };
        }
        const spMatch = trimmed.match(/^SAVEPOINT\s+(\w+)$/i);
        if (spMatch) {
          savepoints.set(spMatch[1], pool.cloneState(clientId));
          return { rows: [], rowCount: 0 };
        }
        const rbSpMatch = trimmed.match(/^ROLLBACK TO SAVEPOINT\s+(\w+)$/i);
        if (rbSpMatch) {
          const snap = savepoints.get(rbSpMatch[1]);
          if (snap) pool.restoreState(snap, clientId);
          return { rows: [], rowCount: 0 };
        }
        const relSpMatch = trimmed.match(/^RELEASE SAVEPOINT\s+(\w+)$/i);
        if (relSpMatch) {
          savepoints.delete(relSpMatch[1]);
          return { rows: [], rowCount: 0 };
        }
        return pool.executeSql(clientId, inTx, trimmed, params);
      },
      release() {
        if (!released) {
          released = true;
          if (inTx) {
            if (txStartSnap) pool.restoreState(txStartSnap, clientId);
            inTx = false;
            pool.releaseLocksForClient(clientId);
          }
          pool.checkedOutCount--;
          pool.totalReleases++;
        }
      },
    };
  }
}

function setupPool(strictRemote = true) {
  const pool = new TransactionalMockPgPool();
  const prevUrl = process.env.DATABASE_URL;
  const prevNodeEnv = process.env.NODE_ENV;
  process.env.DATABASE_URL = 'postgresql://user:pass@db.example.supabase.co:5432/postgres';
  if (strictRemote) {
    process.env.NODE_ENV = 'test';
  }
  __setDbAdaptersForTesting({
    pgPool: pool,
    isPostgresConnected: true,
    supabaseClient: null,
    isSupabaseReady: false,
    tombstonesTableAvailable: true,
    resetTombstoneCache: true,
    resetRpcWarning: true,
  });
  return {
    pool,
    teardown() {
      pool.failOnSql = undefined;
      __setDbAdaptersForTesting({
        pgPool: null,
        isPostgresConnected: false,
        supabaseClient: null,
        isSupabaseReady: false,
        tombstonesTableAvailable: null,
        resetTombstoneCache: true,
      });
      if (prevUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevUrl;
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    },
  };
}

test('V1.3-1: Advisory lock stays held across entire transaction and serializes two simulated server instances', async () => {
  const { pool, teardown } = setupPool();
  try {
    const lockKey = 'record:2026-12-10';
    const lockId = hashLockKeyToBigInt(lockKey);

    pool.stock_records.set('2026-12-10', { date: '2026-12-10', counter: 0 });
    const events: string[] = [];

    // Simulate two independent app instances sharing the same PG database
    // (Instance B bypasses in-process dbKeyLockQueues by acquiring via a separate pool connection directly)
    const instanceA = __runWithDbKeyLockForTesting(lockKey, async () => {
      events.push('A:entered');
      assert.equal(pool.isLockHeld(lockId), true, 'advisory lock must be active inside callback');
      const ownerBefore = pool.getLockOwner(lockId);
      assert.ok(ownerBefore !== undefined, 'advisory lock must belong to checked-out client');

      const readRes = await __pgQueryForTesting('SELECT data FROM stock_records WHERE date = $1', ['2026-12-10']);
      const nextCounter = (readRes.rows[0].data.counter || 0) + 1;
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(pool.isLockHeld(lockId), true, 'advisory lock must remain held across async gap');
      await __pgQueryForTesting('INSERT INTO stock_records (date, data, updated_at) VALUES ($1, $2, NOW())', [
        '2026-12-10',
        JSON.stringify({ date: '2026-12-10', counter: nextCounter }),
      ]);
      events.push('A:before_commit');
    });

    // Give A time to acquire BEGIN + pg_advisory_xact_lock
    await new Promise((r) => setTimeout(r, 10));

    const instanceB = (async () => {
      const clientB = await pool.connect();
      try {
        await clientB.query('BEGIN');
        events.push('B:waiting_for_lock');
        await clientB.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockId]);
        events.push('B:lock_acquired');
        const readRes = await clientB.query('SELECT data FROM stock_records WHERE date = $1', ['2026-12-10']);
        const nextCounter = (readRes.rows[0].data.counter || 0) + 1;
        await clientB.query('INSERT INTO stock_records (date, data, updated_at) VALUES ($1, $2, NOW())', [
          '2026-12-10',
          JSON.stringify({ date: '2026-12-10', counter: nextCounter }),
        ]);
        await clientB.query('COMMIT');
        events.push('B:committed');
      } finally {
        clientB.release();
      }
    })();

    await Promise.all([instanceA, instanceB]);

    assert.equal(pool.stock_records.get('2026-12-10').counter, 2, 'neither update should be lost');
    assert.ok(
      events.indexOf('A:before_commit') < events.indexOf('B:lock_acquired'),
      `expected B to wait for A commit, got: ${events.join(' -> ')}`
    );
    assert.equal(pool.isLockHeld(lockId), false, 'advisory lock must be released after COMMIT');
    assert.equal(pool.checkedOutCount, 0, 'all checked-out connections must be released');

    // Every query executed inside instanceA must share a single clientId and inTx=true
    const aQueries = pool.queryLog.filter((q) => q.sql.includes('stock_records') && q.clientId === 1);
    assert.ok(aQueries.length >= 2 && aQueries.every((q) => q.inTx === true));
  } finally {
    teardown();
  }
});

test('V1.3-2: Failed transaction rolls back DB writes, releases lock, and releases connection', async () => {
  const { pool, teardown } = setupPool();
  try {
    const lockKey = 'record:2026-12-11';
    const lockId = hashLockKeyToBigInt(lockKey);

    pool.stock_records.set('2026-12-11', { date: '2026-12-11', qty: 10 });

    await assert.rejects(
      __runWithDbKeyLockForTesting(lockKey, async () => {
        await __pgQueryForTesting('INSERT INTO stock_records (date, data, updated_at) VALUES ($1, $2, NOW())', [
          '2026-12-11',
          JSON.stringify({ date: '2026-12-11', qty: 999 }),
        ]);
        throw new Error('Simulated mid-transaction crash');
      }),
      /Simulated mid-transaction crash/
    );

    assert.equal(pool.stock_records.get('2026-12-11').qty, 10, 'write must be rolled back');
    assert.equal(pool.isLockHeld(lockId), false, 'lock must be released on rollback');
    assert.equal(pool.checkedOutCount, 0, 'connection must be released on error');
    assert.ok(pool.rollbacks >= 1, 'ROLLBACK must have been issued');
  } finally {
    teardown();
  }
});

test('V1.3-3: Nested re-entrant lock and savepoint recovery do not deadlock or abort outer transaction', async () => {
  const { pool, teardown } = setupPool();
  try {
    await __runWithDbKeyLockForTesting('outer:key', async () => {
      await __pgQueryForTesting('INSERT INTO stock_records (date, data, updated_at) VALUES ($1, $2, NOW())', [
        '2026-12-12',
        JSON.stringify({ date: '2026-12-12', ok: true }),
      ]);

      // Re-entrant same key
      await __runWithDbKeyLockForTesting('outer:key', async () => {
        assert.equal(pool.checkedOutCount, 1, 're-entrant lock must reuse same client');
      });

      // Different nested key uses savepoint on same client
      await __runWithDbKeyLockForTesting('inner:key', async () => {
        assert.equal(pool.checkedOutCount, 1, 'nested lock must reuse same client without deadlocking');
      });

      // Failing savepoint must NOT abort outer transaction
      await __withPgSavepointForTesting(async () => {
        await __pgQueryForTesting('INSERT INTO stock_records (date, data, updated_at) VALUES ($1, $2, NOW())', [
          '2026-12-12-BAD',
          JSON.stringify({ date: '2026-12-12-BAD' }),
        ]);
        throw new Error('savepoint rollback only');
      }).catch(() => {});
    });

    assert.ok(pool.stock_records.has('2026-12-12'), 'outer transaction write must commit');
    assert.equal(pool.stock_records.has('2026-12-12-BAD'), false, 'failed savepoint write must roll back');
    assert.equal(pool.checkedOutCount, 0, 'single connection must be released');
  } finally {
    teardown();
  }
});

test('V1.3-4: Tombstone persistence failure prevents false deletion success AND rolls back DELETE', async () => {
  const { pool, teardown } = setupPool();
  try {
    pool.stock_records.set('2026-12-15', { date: '2026-12-15', branchId: 'main_branch', rows: [] });
    pool.battery_serials.set('BAT-RB-001', { serialNo: 'BAT-RB-001', branchId: 'main_branch', status: 'in_stock' });
    pool.battery_metadata.set('branch_transfers', [
      {
        id: 'tx-rb-1',
        date: '2026-12-15',
        fromBranchId: 'main_branch',
        toBranchId: 'branch_2',
        category: 'battery',
        status: 'pending',
        items: [],
      },
    ]);

    pool.failOnSql = (sql) => {
      if (/^INSERT INTO sync_tombstones/i.test(sql)) {
        return new Error('Simulated sync_tombstones outage');
      }
      return null;
    };

    const recDel = await deleteRecord('2026-12-15');
    assert.equal(recDel.success, false, 'deleteRecord must NOT report success when tombstone fails');
    assert.ok(pool.stock_records.has('2026-12-15'), 'stock_records DELETE must be rolled back');

    const serDel = await deleteSerial('BAT-RB-001', 'main_branch');
    assert.equal(serDel.success, false, 'deleteSerial must NOT report success when tombstone fails');
    assert.ok(pool.battery_serials.has('BAT-RB-001'), 'battery_serials DELETE must be rolled back');

    const txDel = await deleteBranchTransfer('tx-rb-1');
    assert.equal(txDel.persistedToRemote, false, 'deleteBranchTransfer must fail when tombstone fails');
    assert.equal(
      (pool.battery_metadata.get('branch_transfers') || []).length,
      1,
      'branch_transfers DELETE must be rolled back'
    );

    assert.equal(pool.checkedOutCount, 0, 'all connections must be released after rolled-back deletes');
  } finally {
    teardown();
  }
});

test('V1.3-5: Deletions across all categories persist exact single tombstones and deliver via incremental sync', async () => {
  const { pool, teardown } = setupPool();
  try {
    const syncStart = new Date(Date.now() - 1000).toISOString();

    await saveRecordWithStatus({ date: '2026-12-20', branchId: 'main_branch', rows: [], lastModified: new Date().toISOString() } as any);
    await saveSerialWithStatus({
      serialNo: 'BAT-SYNC-1',
      modelId: 'm1',
      modelName: 'Model 1',
      branchId: 'main_branch',
      status: 'in_stock',
      inwardDate: '2026-12-20',
      history: [{ id: 'h1', type: 'in', date: '2026-12-20', branchId: 'main_branch', timestamp: new Date().toISOString() }],
    } as any);

    await saveChargerLedgerWithStatus({ date: '2026-12-20', branchId: 'chandravadni_naka', rows: [], lastModified: new Date().toISOString() } as any);
    await saveChargerSerialWithStatus({
      serialNo: 'CHG-SYNC-1',
      modelId: 'c1',
      modelName: 'Charger 1',
      branchId: 'chandravadni_naka',
      status: 'in_stock',
      inwardDate: '2026-12-20',
      history: [{ id: 'h2', type: 'in', date: '2026-12-20', branchId: 'chandravadni_naka', timestamp: new Date().toISOString() }],
    } as any);

    await saveVehicleLedgerWithStatus({ date: '2026-12-20', branchId: 'chandravadni_naka', rows: [], lastModified: new Date().toISOString() } as any);
    await saveVehicleSerialWithStatus({
      serialNo: 'VEH-SYNC-1',
      modelId: 'v1',
      modelName: 'Vehicle 1',
      branchId: 'chandravadni_naka',
      status: 'in_stock',
      inwardDate: '2026-12-20',
      history: [{ id: 'h3', type: 'in', date: '2026-12-20', branchId: 'chandravadni_naka', timestamp: new Date().toISOString() }],
    } as any);

    await saveComponentLedgerWithStatus('chassis', { date: '2026-12-20', branchId: 'vehicle_factory', rows: [], lastModified: new Date().toISOString() } as any);
    await saveComponentSerialWithStatus('chassis', {
      serialNo: 'CHS-SYNC-1',
      modelId: 'ch1',
      modelName: 'Chassis 1',
      branchId: 'vehicle_factory',
      status: 'in_stock',
      inwardDate: '2026-12-20',
      history: [{ id: 'h4', type: 'in', date: '2026-12-20', branchId: 'vehicle_factory', timestamp: new Date().toISOString() }],
    } as any);

    assert.equal((await deleteSerial('BAT-SYNC-1', 'chandravadni_naka')).success, true);
    assert.equal((await deleteRecord('2026-12-20')).success, true);
    assert.equal((await deleteChargerSerial('CHG-SYNC-1')).success, true);
    assert.equal((await deleteChargerLedger('2026-12-20')).success, true);
    assert.equal((await deleteVehicleSerial('VEH-SYNC-1')).success, true);
    assert.equal((await deleteVehicleLedger('2026-12-20')).success, true);
    assert.equal((await deleteComponentSerial('chassis', 'CHS-SYNC-1')).success, true);
    assert.equal((await deleteComponentLedger('chassis', 'vehicle_factory::2026-12-20')).success, true);

    // Deleting an already-deleted metadata entry must not emit a duplicate tombstone
    await deleteChargerSerial('CHG-SYNC-1');
    await deleteVehicleSerial('VEH-SYNC-1');
    await deleteComponentSerial('chassis', 'CHS-SYNC-1');

    const delivered = await getSyncTombstonesSince(
      syncStart,
      ['chandravadni_naka', 'vehicle_factory'],
      ['battery', 'charger', 'vehicle', 'chassis']
    );
    const pairCounts = new Map<string, number>();
    delivered.forEach((t) => {
      const k = `${t.entityType}:${t.entityKey}`;
      pairCounts.set(k, (pairCounts.get(k) || 0) + 1);
    });

    assert.equal(pairCounts.get('serial:BAT-SYNC-1'), 1);
    assert.equal(pairCounts.get('record:2026-12-20'), 1);
    assert.equal(pairCounts.get('charger_serial:CHG-SYNC-1'), 1);
    assert.equal(pairCounts.get('charger_record:2026-12-20'), 1);
    assert.equal(pairCounts.get('vehicle_serial:VEH-SYNC-1'), 1);
    assert.equal(pairCounts.get('vehicle_record:2026-12-20'), 1);
    assert.equal(pairCounts.get('chassis_serial:CHS-SYNC-1'), 1);
    assert.equal(pairCounts.get('chassis_record:vehicle_factory::2026-12-20'), 1);
    assert.equal(pool.checkedOutCount, 0);
  } finally {
    teardown();
  }
});

test('V1.3-6: Duplicate transfer receipt prevention & concurrent stock outward safety', async () => {
  const { pool, teardown } = setupPool();
  try {
    // Seed battery stock ledger for main_branch using DayRecord stock/inStock/outStock fields
    await saveRecordWithStatus({
      date: '2026-12-21',
      branchId: 'main_branch',
      stock: { m1: 5 },
      inStock: { m1: 0 },
      outStock: { m1: 0 },
      transactions: [],
      lastModified: new Date().toISOString(),
    } as any);

    // Concurrent outward exceeding available stock must fail instead of going negative
    const attempt1 = saveRecordWithStatus({
      date: '2026-12-21',
      branchId: 'main_branch',
      stock: { m1: 5 },
      inStock: { m1: 0 },
      outStock: { m1: 4 },
      transactions: [],
      lastModified: new Date().toISOString(),
    } as any);

    const attempt2 = saveRecordWithStatus({
      date: '2026-12-21',
      branchId: 'main_branch',
      stock: { m1: 5 },
      inStock: { m1: 0 },
      outStock: { m1: 7 },
      transactions: [],
      lastModified: new Date().toISOString(),
    } as any);

    const settled = await Promise.allSettled([attempt1, attempt2]);
    assert.equal(settled[0].status, 'fulfilled');
    assert.equal(settled[1].status, 'rejected', 'negative outward stock must be rejected');

    // Duplicate serial assignment prevention
    const dupRes = await Promise.allSettled([
      bulkSaveSerialsWithStatus(
        [
          {
            serialNo: 'DUP-SN-001',
            modelId: 'm1',
            modelName: 'Model 1',
            branchId: 'chandravadni_naka',
            status: 'in_stock',
            inwardDate: '2026-12-21',
            history: [{ id: 'ev1', type: 'in', date: '2026-12-21', branchId: 'chandravadni_naka', timestamp: new Date().toISOString() }],
          } as any,
        ],
        undefined,
        { rejectIfCurrentlyActive: true }
      ),
      bulkSaveSerialsWithStatus(
        [
          {
            serialNo: 'DUP-SN-001',
            modelId: 'm1',
            modelName: 'Model 1',
            branchId: 'chandravadni_naka',
            status: 'in_stock',
            inwardDate: '2026-12-21',
            history: [{ id: 'ev2', type: 'in', date: '2026-12-21', branchId: 'chandravadni_naka', timestamp: new Date().toISOString() }],
          } as any,
        ],
        undefined,
        { rejectIfCurrentlyActive: true }
      ),
    ]);
    assert.equal(dupRes[0].status, 'fulfilled');
    const allSerials = await getAllSerials();
    assert.ok(allSerials['DUP-SN-001'], 'serial must exist once');
    assert.equal(dupRes[1].status, 'rejected', 'concurrent duplicate active serial assignment must be rejected');

    // Create and concurrently receive the same transfer twice -> must only credit destination once
    await bulkSaveSerialsWithStatus([
      {
        serialNo: 'TX-SN-001',
        modelId: 'm1',
        modelName: 'Model 1',
        branchId: 'chandravadni_naka',
        status: 'in_stock',
        inwardDate: '2026-12-21',
        history: [{ id: 'txe1', type: 'in', date: '2026-12-21', branchId: 'chandravadni_naka', timestamp: new Date().toISOString() }],
      } as any,
      {
        serialNo: 'TX-SN-002',
        modelId: 'm1',
        modelName: 'Model 1',
        branchId: 'chandravadni_naka',
        status: 'in_stock',
        inwardDate: '2026-12-21',
        history: [{ id: 'txe2', type: 'in', date: '2026-12-21', branchId: 'chandravadni_naka', timestamp: new Date().toISOString() }],
      } as any,
    ]);
    const created = await createBranchTransfer({
      date: '2026-12-21',
      fromBranchId: 'chandravadni_naka',
      toBranchId: 'morar',
      category: 'battery',
      items: [
        {
          modelId: 'm1',
          modelName: 'Model 1',
          quantity: 2,
          serialNos: ['TX-SN-001', 'TX-SN-002'],
        },
      ],
    });
    const txId = created.created.id;
    const itemId = created.created.items[0].id;

    const r1 = receiveBranchTransfers(
      [{ transferId: txId, itemIds: [itemId] }],
      'Morar Incharge',
      'morar_user',
      undefined,
      { receivingDate: '2026-12-21' }
    );
    const r2 = receiveBranchTransfers(
      [{ transferId: txId, itemIds: [itemId] }],
      'Morar Incharge',
      'morar_user',
      undefined,
      { receivingDate: '2026-12-21' }
    );
    const [res1, res2] = await Promise.all([r1, r2]);
    const totalNewlyReceivedItems =
      res1.newlyReceived.reduce((sum, x) => sum + x.items.length, 0) +
      res2.newlyReceived.reduce((sum, x) => sum + x.items.length, 0);
    assert.equal(totalNewlyReceivedItems, 1, 'concurrent double receipt must receive the item exactly once');
    assert.ok(
      res1.alreadyReceived || res2.alreadyReceived,
      'the second concurrent receipt call must be reported as alreadyReceived'
    );

    const txs = await getBranchTransfers();
    const afterTx = txs.find((t) => t.id === txId);
    assert.equal(afterTx?.status, 'received');
    assert.equal(pool.checkedOutCount, 0, 'all connections must be released');
  } finally {
    teardown();
  }
});

test('V1.3-7: Missing sync_tombstones table (42P01) falls back cleanly inside PG transaction via savepoint', async () => {
  const { pool, teardown } = setupPool();
  try {
    pool.stock_records.set('2026-12-22', { date: '2026-12-22', branchId: 'main_branch', rows: [] });
    pool.failOnSql = (sql) => {
      if (/\b(?:FROM|INTO)\s+sync_tombstones\b/i.test(sql)) {
        const err: any = new Error('relation "sync_tombstones" does not exist');
        err.code = '42P01';
        return err;
      }
      return null;
    };

    const res = await deleteRecord('2026-12-22');
    assert.equal(res.success, true, 'missing sync_tombstones table should fall back to battery_metadata via savepoint');
    assert.equal(pool.stock_records.has('2026-12-22'), false);
    const meta = pool.battery_metadata.get('sync_tombstones');
    assert.ok(Array.isArray(meta?.items) && meta.items.some((t: any) => t.entityKey === '2026-12-22'));
    assert.equal(pool.checkedOutCount, 0);

    // Also verify TLS config export refuses self-signed in production
    assert.deepEqual(
      buildPgSslConfig('postgresql://u:p@db.supabase.co:5432/postgres', {
        NODE_ENV: 'production',
        PG_SSL_ALLOW_SELF_SIGNED: 'true',
      }),
      { rejectUnauthorized: true }
    );
  } finally {
    teardown();
  }
});

test('V1.3-8: recordSyncTombstone metadata fallback keeps timestamp cursor intact', async () => {
  const { pool, teardown } = setupPool();
  try {
    await recordSyncTombstone('record', '2026-12-23', 'main_branch', 'battery');
    assert.equal(pool.sync_tombstones.length, 1);
    assert.equal(pool.sync_tombstones[0].entity_type, 'record');
    assert.equal(pool.sync_tombstones[0].entity_key, '2026-12-23');
    assert.equal(pool.checkedOutCount, 0);
  } finally {
    teardown();
  }
});

test('V1.3.1-1: Nested advisory lock bookkeeping rolls back on savepoint failure and re-acquires lock on retry', async () => {
  const { pool, teardown } = setupPool();
  try {
    const lockA = 'outer:lockA';
    const lockB = 'nested:lockB';
    const lockC = 'nested:lockC';
    const idA = hashLockKeyToBigInt(lockA);
    const idB = hashLockKeyToBigInt(lockB);
    const idC = hashLockKeyToBigInt(lockC);

    const lockQueryCountFor = (lockId: string) =>
      pool.queryLog.filter(
        (q) =>
          /^SELECT pg_advisory_xact_lock\(/i.test(q.sql) &&
          String(q.params?.[0] ?? '') === lockId
      ).length;

    const events: string[] = [];

    await __runWithDbKeyLockForTesting(lockA, async () => {
      assert.equal(pool.isLockHeld(idA), true);
      assert.equal(lockQueryCountFor(idA), 1);

      // 1. Direct nested lock B acquires B, then fails and rolls back its savepoint
      await assert.rejects(
        __runWithDbKeyLockForTesting(lockB, async () => {
          assert.equal(pool.isLockHeld(idB), true, 'B should be held inside nested call');
          throw new Error('nested B failed');
        }),
        /nested B failed/
      );

      assert.equal(pool.isLockHeld(idA), true, 'outer lock A must remain held after B rollback');
      assert.equal(pool.isLockHeld(idB), false, 'lock B must be released in PG after savepoint rollback');
      assert.equal(lockQueryCountFor(idB), 1);

      // 2. Concurrent external client can acquire released B; retry of nested B MUST wait for it
      const clientExt = await pool.connect();
      await clientExt.query('BEGIN');
      await clientExt.query('SELECT pg_advisory_xact_lock($1::bigint)', [idB]);
      const extOwner = pool.getLockOwner(idB);
      assert.ok(extOwner !== undefined, 'external client must be able to acquire released lock B');

      const retryPromise = __runWithDbKeyLockForTesting(lockB, async () => {
        events.push('outer:reacquired_B');
        assert.notEqual(pool.getLockOwner(idB), extOwner, 'outer tx must hold B after external commit');
      });

      await new Promise((r) => setTimeout(r, 20));
      assert.equal(events.includes('outer:reacquired_B'), false, 'retry of B must block until external client commits');
      events.push('ext:releasing_B');
      await clientExt.query('COMMIT');
      clientExt.release();

      await retryPromise;
      assert.deepEqual(events, ['ext:releasing_B', 'outer:reacquired_B']);
      assert.equal(pool.isLockHeld(idB), true, 'committed nested lock B must stay held');
      assert.equal(lockQueryCountFor(idB), 3, 'initial + external + re-acquired B lock queries expected');

      // 3. Subsequent nested B after successful acquisition MUST be re-entrant (no new lock query)
      await __runWithDbKeyLockForTesting(lockB, async () => {
        assert.equal(pool.isLockHeld(idB), true);
      });
      assert.equal(lockQueryCountFor(idB), 3, 'successful nested lock B must remain tracked as held');

      // 4. Multi-level nested: C fails while B is held -> C removed, A & B stay tracked
      await assert.rejects(
        __runWithDbKeyLockForTesting(lockC, async () => {
          assert.equal(pool.isLockHeld(idC), true);
          throw new Error('nested C failed');
        }),
        /nested C failed/
      );
      assert.equal(pool.isLockHeld(idA), true);
      assert.equal(pool.isLockHeld(idB), true);
      assert.equal(pool.isLockHeld(idC), false);
      assert.equal(lockQueryCountFor(idC), 1);

      await __runWithDbKeyLockForTesting(lockC, async () => {
        assert.equal(pool.isLockHeld(idC), true);
      });
      assert.equal(lockQueryCountFor(idC), 2, 'C must be re-acquired after its savepoint rolled back');
      await __runWithDbKeyLockForTesting(lockB, async () => {});
      assert.equal(lockQueryCountFor(idB), 3, 'B must stay re-entrant after C failed');
    });

    assert.equal(pool.isLockHeld(idA), false);
    assert.equal(pool.isLockHeld(idB), false);
    assert.equal(pool.isLockHeld(idC), false);
    assert.equal(pool.checkedOutCount, 0);
  } finally {
    teardown();
  }
});

test('V1.3.1-2: Outer savepoint rollback restores heldLocks even when inner nested lock succeeded', async () => {
  const { pool, teardown } = setupPool();
  try {
    const lockA = 'outer:sp:A';
    const lockB = 'inner:sp:B';
    const idA = hashLockKeyToBigInt(lockA);
    const idB = hashLockKeyToBigInt(lockB);

    const lockQueryCountFor = (lockId: string) =>
      pool.queryLog.filter(
        (q) =>
          /^SELECT pg_advisory_xact_lock\(/i.test(q.sql) &&
          String(q.params?.[0] ?? '') === lockId
      ).length;

    await __runWithDbKeyLockForTesting(lockA, async () => {
      await assert.rejects(
        __withPgSavepointForTesting(async () => {
          // Nested lock B succeeds and releases its inner savepoint...
          await __runWithDbKeyLockForTesting(lockB, async () => {
            assert.equal(pool.isLockHeld(idB), true);
          });
          assert.equal(pool.isLockHeld(idB), true);
          // ...then the surrounding savepoint throws!
          throw new Error('surrounding savepoint rollback');
        }),
        /surrounding savepoint rollback/
      );

      assert.equal(pool.isLockHeld(idA), true, 'A must remain held');
      assert.equal(pool.isLockHeld(idB), false, 'B must be released when surrounding savepoint rolls back');
      assert.equal(lockQueryCountFor(idB), 1);

      // Next nested lock B MUST re-acquire in PostgreSQL rather than skipping via stale heldLocks
      await __runWithDbKeyLockForTesting(lockB, async () => {
        assert.equal(pool.isLockHeld(idB), true);
      });
      assert.equal(lockQueryCountFor(idB), 2);
    });

    assert.equal(pool.checkedOutCount, 0);
  } finally {
    teardown();
  }
});

test('V1.3.1-3 (A/B/E): Transfer deletion emits exactly one serial tombstone per deleted serial plus one transfer tombstone across all six categories', async () => {
  const { pool, teardown } = setupPool();
  try {
    const syncStart = new Date(Date.now() - 1000).toISOString();
    const cases = [
      { category: 'battery', entityType: 'serial', serialNo: 'BAT-TD-1', fromBranchId: 'chandravadni_naka', toBranchId: 'morar', modelId: 'm1', modelName: 'Bat 1', transferId: 'trf-bat-1' },
      { category: 'charger', entityType: 'charger_serial', serialNo: 'CHG-TD-1', fromBranchId: 'chandravadni_naka', toBranchId: 'morar', modelId: 'c1', modelName: 'Chg 1', transferId: 'trf-chg-1' },
      { category: 'vehicle', entityType: 'vehicle_serial', serialNo: 'VEH-TD-1', fromBranchId: 'chandravadni_naka', toBranchId: 'morar', modelId: 'v1', modelName: 'Veh 1', transferId: 'trf-veh-1' },
      { category: 'chassis', entityType: 'chassis_serial', serialNo: 'CHS-TD-1', fromBranchId: 'vehicle_factory', toBranchId: 'chandravadni_naka', modelId: 'ch1', modelName: 'Chs 1', transferId: 'trf-chs-1' },
      { category: 'motor', entityType: 'motor_serial', serialNo: 'MTR-TD-1', fromBranchId: 'vehicle_factory', toBranchId: 'chandravadni_naka', modelId: 'mt1', modelName: 'Mtr 1', transferId: 'trf-mtr-1' },
      { category: 'controller', entityType: 'controller_serial', serialNo: 'CTL-TD-1', fromBranchId: 'vehicle_factory', toBranchId: 'chandravadni_naka', modelId: 'ct1', modelName: 'Ctl 1', transferId: 'trf-ctl-1' },
    ] as const;

    const nowIso = new Date().toISOString();
    const date = '24-12-2026';

    for (const c of cases) {
      const serialItem: any = {
        serialNo: c.serialNo,
        modelId: c.modelId,
        modelName: c.modelName,
        branchId: c.fromBranchId,
        status: 'dispatched',
        inwardDate: date,
        outwardDate: date,
        history: [
          { id: `ev-${c.serialNo}`, type: 'out', date, branchId: c.fromBranchId, timestamp: nowIso },
        ],
      };
      if (c.category === 'battery') {
        pool.battery_serials.set(c.serialNo, serialItem);
      } else {
        const metaKey = `${c.category}_serials`;
        const map = pool.battery_metadata.get(metaKey) || {};
        map[c.serialNo] = serialItem;
        pool.battery_metadata.set(metaKey, map);
      }

      const ledger: any = {
        date,
        branchId: c.fromBranchId,
        stock: { [c.modelId]: 1 },
        inStock: { [c.modelId]: 0 },
        outStock: { [c.modelId]: -1 },
        transactions: [],
        lastModified: nowIso,
      };
      if (c.category === 'battery') await saveRecordWithStatus(ledger);
      else if (c.category === 'charger') await saveChargerLedgerWithStatus(ledger);
      else if (c.category === 'vehicle') await saveVehicleLedgerWithStatus(ledger);
      else await saveComponentLedgerWithStatus(c.category, ledger);
    }

    pool.battery_metadata.set(
      'branch_transfers',
      cases.map((c) => ({
        id: c.transferId,
        date,
        fromBranchId: c.fromBranchId,
        fromBranchName: c.fromBranchId,
        toBranchId: c.toBranchId,
        toBranchName: c.toBranchId,
        category: c.category,
        status: 'pending',
        items: [
          {
            id: `item-${c.transferId}`,
            modelId: c.modelId,
            modelName: c.modelName,
            quantity: 1,
            serialNos: [c.serialNo],
            received: false,
          },
        ],
      }))
    );

    for (const c of cases) {
      const delRes = await adminDeleteBranchTransferWithUndo(c.transferId);
      assert.equal(delRes.persistedToRemote, true, `${c.category} transfer deletion must persist`);
      assert.deepEqual(delRes.serialDeletions, [c.serialNo], `${c.category} serial must appear once in serialDeletions`);
    }

    const delivered = await getSyncTombstonesSince(
      syncStart,
      ['chandravadni_naka', 'vehicle_factory', 'morar'],
      ['battery', 'charger', 'vehicle', 'chassis', 'motor', 'controller']
    );

    for (const c of cases) {
      const serialMatches = delivered.filter(
        (t) => t.entityType === c.entityType && t.entityKey === c.serialNo
      );
      assert.equal(serialMatches.length, 1, `expected exactly 1 ${c.entityType} tombstone for ${c.serialNo}`);
      assert.equal(serialMatches[0].category, c.category);
      assert.equal(serialMatches[0].branchId, c.fromBranchId);

      const transferMatches = delivered.filter(
        (t) => t.entityType === 'transfer' && t.entityKey === c.transferId
      );
      assert.equal(transferMatches.length, 1, `expected exactly 1 transfer tombstone for ${c.transferId}`);
      assert.equal(transferMatches[0].category, c.category);
      assert.equal(transferMatches[0].branchId, c.fromBranchId);
    }

    // Verify server.ts DELETE /api/admin/transfers/:id route no longer issues a second serial recordSyncTombstone()
    const serverSrc = fs.readFileSync('server.ts', 'utf-8');
    const routeStart = serverSrc.indexOf("app.delete('/api/admin/transfers/:id'");
    const routeEnd = serverSrc.indexOf("app.get('/api/admin/reconcile-serial-stock/dry-run'", routeStart);
    assert.ok(routeStart > 0 && routeEnd > routeStart);
    const routeBody = serverSrc.slice(routeStart, routeEnd);
    assert.equal(routeBody.includes('recordSyncTombstone('), false, 'API route must not write duplicate serial tombstones');

    // Calling deleteSerial a second time on an already-deleted battery serial must not emit a duplicate tombstone
    const secondDel = await deleteSerial('BAT-TD-1', 'chandravadni_naka');
    assert.equal(secondDel.success, true);
    const batTombstones = pool.sync_tombstones.filter(
      (t) => t.entity_type === 'serial' && t.entity_key === 'BAT-TD-1'
    );
    assert.equal(batTombstones.length, 1);
    assert.equal(pool.checkedOutCount, 0);
  } finally {
    teardown();
  }
});

test('V1.3.1-4 (C/G): Retained serials are updated without tombstones and duplicate serial references do not double-undo or double-tombstone', async () => {
  const { pool, teardown } = setupPool();
  try {
    const syncStart = new Date(Date.now() - 1000).toISOString();
    const date = '25-12-2026';
    const nowIso = new Date().toISOString();

    await saveRecordWithStatus({
      date,
      branchId: 'chandravadni_naka',
      stock: { m1: 2 },
      inStock: { m1: 0 },
      outStock: { m1: -2 },
      transactions: [],
      lastModified: nowIso,
    } as any);

    // Retained serial with prior 'in' + transfer 'out' (and listed twice in the transfer item!)
    pool.battery_serials.set('BAT-KEEP-1', {
      serialNo: 'BAT-KEEP-1',
      modelId: 'm1',
      modelName: 'Bat 1',
      branchId: 'chandravadni_naka',
      status: 'dispatched',
      inwardDate: date,
      history: [
        { id: 'ev-in-1', type: 'in', date, branchId: 'chandravadni_naka', timestamp: nowIso },
        { id: 'ev-out-1', type: 'out', date, branchId: 'chandravadni_naka', timestamp: nowIso },
      ],
    });

    // Single-event serial duplicated across two items in the same transfer
    pool.battery_serials.set('BAT-DUP-1', {
      serialNo: 'BAT-DUP-1',
      modelId: 'm1',
      modelName: 'Bat 1',
      branchId: 'chandravadni_naka',
      status: 'dispatched',
      inwardDate: date,
      history: [
        { id: 'ev-out-2', type: 'out', date, branchId: 'chandravadni_naka', timestamp: nowIso },
      ],
    });

    pool.battery_metadata.set('branch_transfers', [
      {
        id: 'trf-dup-1',
        date,
        fromBranchId: 'chandravadni_naka',
        fromBranchName: 'chandravadni_naka',
        toBranchId: 'morar',
        toBranchName: 'morar',
        category: 'battery',
        status: 'pending',
        items: [
          {
            id: 'it-1',
            modelId: 'm1',
            modelName: 'Bat 1',
            quantity: 1,
            serialNos: ['BAT-KEEP-1', 'bat-keep-1', 'BAT-DUP-1'],
            received: false,
          },
          {
            id: 'it-2',
            modelId: 'm1',
            modelName: 'Bat 1',
            quantity: 1,
            serialNos: ['bat-dup-1', 'BAT-DUP-1'],
            received: false,
          },
        ],
      },
    ]);

    const res = await adminDeleteBranchTransferWithUndo('trf-dup-1');
    assert.equal(res.persistedToRemote, true);
    assert.deepEqual(res.serialDeletions, ['BAT-DUP-1']);
    assert.equal(res.serialUpdates.length, 1);
    assert.equal(res.serialUpdates[0].serialNo, 'BAT-KEEP-1');
    assert.equal(res.serialUpdates[0].history.length, 1, 'duplicate ref must only remove one movement event');
    assert.equal(res.serialUpdates[0].history[0].type, 'in');

    assert.ok(pool.battery_serials.has('BAT-KEEP-1'), 'retained serial must remain in DB');
    assert.equal(pool.battery_serials.has('BAT-DUP-1'), false, 'single-event serial must be deleted');

    const delivered = await getSyncTombstonesSince(syncStart, ['chandravadni_naka', 'morar'], ['battery']);
    assert.equal(
      delivered.filter((t) => t.entityType === 'serial' && t.entityKey === 'BAT-KEEP-1').length,
      0,
      'retained serial must NOT receive a tombstone'
    );
    assert.equal(
      delivered.filter((t) => t.entityType === 'serial' && t.entityKey === 'BAT-DUP-1').length,
      1,
      'duplicate serial ref must produce exactly 1 serial tombstone'
    );
    assert.equal(
      delivered.filter((t) => t.entityType === 'transfer' && t.entityKey === 'trf-dup-1').length,
      1,
      'transfer itself must receive exactly 1 transfer tombstone'
    );
    assert.equal(pool.checkedOutCount, 0);
  } finally {
    teardown();
  }
});

test('V1.3.1-5 (D): Reconciliation-driven serial deletions emit exactly one tombstone per deleted serial with exact entity type and branch', async () => {
  const { pool, teardown } = setupPool();
  try {
    const syncStart = new Date(Date.now() - 1000).toISOString();
    const date = '26-12-2026';
    const nowIso = new Date().toISOString();

    // Seed zero closing stock ledgers for battery, charger, vehicle, and chassis
    await saveRecordWithStatus({ date, branchId: 'chandravadni_naka', stock: { m1: 0 }, inStock: {}, outStock: {}, lastModified: nowIso } as any);
    await saveChargerLedgerWithStatus({ date, branchId: 'chandravadni_naka', stock: { c1: 0 }, inStock: {}, outStock: {}, lastModified: nowIso } as any);
    await saveVehicleLedgerWithStatus({ date, branchId: 'chandravadni_naka', stock: { v1: 0 }, inStock: {}, outStock: {}, lastModified: nowIso } as any);
    await saveComponentLedgerWithStatus('chassis', { date, branchId: 'vehicle_factory', stock: { ch1: 0 }, inStock: {}, outStock: {}, lastModified: nowIso } as any);

    await saveSerialWithStatus({
      serialNo: 'BAT-REC-1', modelId: 'm1', modelName: 'Bat 1', branchId: 'chandravadni_naka',
      status: 'in_stock', inwardDate: date, history: [{ id: 'r1', type: 'in', date, branchId: 'chandravadni_naka', timestamp: nowIso }],
    } as any);
    await saveChargerSerialWithStatus({
      serialNo: 'CHG-REC-1', modelId: 'c1', modelName: 'Chg 1', branchId: 'chandravadni_naka',
      status: 'in_stock', inwardDate: date, history: [{ id: 'r2', type: 'in', date, branchId: 'chandravadni_naka', timestamp: nowIso }],
    } as any);
    await saveVehicleSerialWithStatus({
      serialNo: 'VEH-REC-1', modelId: 'v1', modelName: 'Veh 1', branchId: 'chandravadni_naka',
      status: 'in_stock', inwardDate: date, history: [{ id: 'r3', type: 'in', date, branchId: 'chandravadni_naka', timestamp: nowIso }],
    } as any);
    await saveComponentSerialWithStatus('chassis', {
      serialNo: 'CHS-REC-1', modelId: 'ch1', modelName: 'Chs 1', branchId: 'vehicle_factory',
      status: 'in_stock', inwardDate: date, history: [{ id: 'r4', type: 'in', date, branchId: 'vehicle_factory', timestamp: nowIso }],
    } as any);

    const rec = await reconcileZeroStockAndExcessSerialsServer({
      categories: ['battery', 'charger', 'vehicle', 'chassis'],
      confirmedByAdmin: true,
      silentAudit: true,
    });
    assert.equal(rec.removedCount, 4);

    const delivered = await getSyncTombstonesSince(
      syncStart,
      ['chandravadni_naka', 'vehicle_factory'],
      ['battery', 'charger', 'vehicle', 'chassis']
    );
    const expected = [
      { entityType: 'serial', entityKey: 'BAT-REC-1', category: 'battery', branchId: 'chandravadni_naka' },
      { entityType: 'charger_serial', entityKey: 'CHG-REC-1', category: 'charger', branchId: 'chandravadni_naka' },
      { entityType: 'vehicle_serial', entityKey: 'VEH-REC-1', category: 'vehicle', branchId: 'chandravadni_naka' },
      { entityType: 'chassis_serial', entityKey: 'CHS-REC-1', category: 'chassis', branchId: 'vehicle_factory' },
    ];
    for (const exp of expected) {
      const hits = delivered.filter((t) => t.entityType === exp.entityType && t.entityKey === exp.entityKey);
      assert.equal(hits.length, 1, `expected exactly 1 tombstone for ${exp.entityType}:${exp.entityKey}`);
      assert.equal(hits[0].category, exp.category);
      assert.equal(hits[0].branchId, exp.branchId);
    }
    assert.equal(pool.checkedOutCount, 0);
  } finally {
    teardown();
  }
});

test('V1.3.1-6 (F): Strict remote tombstone failure rolls back transfer deletion, serial deletion, and reconciliation atomically', async () => {
  const { pool, teardown } = setupPool();
  try {
    const date = '26-12-2026';
    const nowIso = new Date().toISOString();

    await saveRecordWithStatus({
      date,
      branchId: 'chandravadni_naka',
      stock: { m1: 1 },
      inStock: { m1: 0 },
      outStock: { m1: -1 },
      transactions: [],
      lastModified: nowIso,
    } as any);
    pool.battery_serials.set('BAT-FAIL-1', {
      serialNo: 'BAT-FAIL-1',
      modelId: 'm1',
      modelName: 'Bat 1',
      branchId: 'chandravadni_naka',
      status: 'dispatched',
      inwardDate: date,
      history: [{ id: 'f1', type: 'out', date, branchId: 'chandravadni_naka', timestamp: nowIso }],
    });
    pool.battery_metadata.set('branch_transfers', [
      {
        id: 'trf-fail-1',
        date,
        fromBranchId: 'chandravadni_naka',
        fromBranchName: 'chandravadni_naka',
        toBranchId: 'morar',
        toBranchName: 'morar',
        category: 'battery',
        status: 'pending',
        items: [{ id: 'fi1', modelId: 'm1', modelName: 'Bat 1', quantity: 1, serialNos: ['BAT-FAIL-1'], received: false }],
      },
    ]);

    // Case 1: serial tombstone fails inside transfer deletion -> entire outer PG tx rolls back
    pool.failOnSql = (sql, params) => {
      if (/^INSERT INTO sync_tombstones/i.test(sql) && params?.[0] === 'serial') {
        return new Error('Simulated serial tombstone outage');
      }
      return null;
    };
    await assert.rejects(
      () => adminDeleteBranchTransferWithUndo('trf-fail-1'),
      (err: any) => err?.code === 'PG_TRANSACTION_ABORTED'
    );
    assert.ok(pool.battery_serials.has('BAT-FAIL-1'), 'serial must be rolled back');
    assert.equal((pool.battery_metadata.get('branch_transfers') || []).length, 1, 'transfer must NOT be deleted');
    assert.equal(pool.sync_tombstones.length, 0, 'no tombstones may persist on failure');

    // Case 2: transfer tombstone fails AFTER serial tombstone succeeded -> entire outer PG tx rolls back
    pool.failOnSql = (sql, params) => {
      if (/^INSERT INTO sync_tombstones/i.test(sql) && params?.[0] === 'transfer') {
        return new Error('Simulated transfer tombstone outage');
      }
      return null;
    };
    await assert.rejects(
      () => adminDeleteBranchTransferWithUndo('trf-fail-1'),
      (err: any) => err?.code === 'PG_TRANSACTION_ABORTED'
    );
    assert.ok(pool.battery_serials.has('BAT-FAIL-1'), 'serial delete must roll back when transfer tombstone fails');
    assert.equal((pool.battery_metadata.get('branch_transfers') || []).length, 1, 'transfer delete must roll back');
    assert.equal(pool.sync_tombstones.length, 0, 'earlier serial tombstone must roll back with outer tx');

    // Case 3: reconciliation tombstone fails -> rejects and rolls back DELETE
    await saveRecordWithStatus({
      date,
      branchId: 'chandravadni_naka',
      stock: { m1: 0 },
      inStock: {},
      outStock: {},
      lastModified: new Date().toISOString(),
    } as any);
    await saveSerialWithStatus({
      serialNo: 'BAT-REC-FAIL',
      modelId: 'm1',
      modelName: 'Bat 1',
      branchId: 'chandravadni_naka',
      status: 'in_stock',
      inwardDate: date,
      history: [{ id: 'rf1', type: 'in', date, branchId: 'chandravadni_naka', timestamp: nowIso }],
    } as any);
    pool.failOnSql = (sql) => {
      if (/^INSERT INTO sync_tombstones/i.test(sql)) {
        return new Error('Simulated reconcile tombstone outage');
      }
      return null;
    };
    await assert.rejects(
      reconcileZeroStockAndExcessSerialsServer({
        categories: ['battery'],
        confirmedByAdmin: true,
        silentAudit: true,
      }),
      /Simulated reconcile tombstone outage/
    );
    assert.ok(pool.battery_serials.has('BAT-REC-FAIL'), 'reconciled serial delete must roll back on tombstone failure');
    assert.equal(pool.sync_tombstones.length, 0);
    assert.equal(pool.checkedOutCount, 0);
  } finally {
    teardown();
  }
});

test('V1.3.1-7 (Task 2.1): adminDeleteBranchTransferWithUndo runs confirmed category-scoped reconciliation and rolls back atomically on tombstone failure', async () => {
  const { pool, teardown } = setupPool();
  try {
    const syncStart = new Date(Date.now() - 1000).toISOString();
    const date = '26-12-2026';
    const nowIso = '2026-12-26T06:00:00.000Z';

    // Seed destination branch (morar) battery stock = 1 from a received transfer,
    // and an unrelated zero-stock charger serial that MUST NOT be reconciled.
    await saveRecordWithStatus({
      date,
      branchId: 'morar',
      stock: { m1: 0 },
      inStock: { m1: 1 },
      outStock: {},
      transactions: [],
      lastModified: nowIso,
    } as any);
    await saveChargerLedgerWithStatus({
      date,
      branchId: 'morar',
      stock: { c1: 0 },
      inStock: {},
      outStock: {},
      transactions: [],
      lastModified: nowIso,
    } as any);

    // Unrelated zero-stock charger serial (different category -> must remain untouched)
    const chgMap = {
      'CHG-UNREL-1': {
        serialNo: 'CHG-UNREL-1',
        modelId: 'c1',
        modelName: 'Chg 1',
        branchId: 'morar',
        status: 'in_stock',
        inwardDate: date,
        history: [{ id: 'cu1', type: 'in', date, branchId: 'morar', timestamp: nowIso }],
      },
    };
    pool.battery_metadata.set('charger_serials', chgMap);

    // Eligible excess battery serial at morar (kept after undo of receive, or excess once stock drops 1 -> 0)
    pool.battery_serials.set('BAT-RECON-TX', {
      serialNo: 'BAT-RECON-TX',
      modelId: 'm1',
      modelName: 'Bat 1',
      branchId: 'morar',
      status: 'in_stock',
      inwardDate: date,
      history: [{ id: 'br1', type: 'in', date, branchId: 'morar', timestamp: nowIso }],
    });

    // Received discard-return transfer so sender-undo is skipped and destination stock drops 1 -> 0
    pool.battery_metadata.set('branch_transfers', [
      {
        id: 'trf-recon-1',
        date,
        fromBranchId: 'chandravadni_naka',
        fromBranchName: 'chandravadni_naka',
        toBranchId: 'morar',
        toBranchName: 'morar',
        category: 'battery',
        status: 'received',
        isDiscardReturn: true,
        items: [
          {
            id: 'ri-1',
            modelId: 'm1',
            modelName: 'Bat 1',
            quantity: 1,
            serialNos: [],
            received: true,
            receivedAt: nowIso,
          },
        ],
      },
    ]);

    // 1. Ordinary caller WITHOUT confirmedByAdmin MUST remain guarded
    const guarded = await reconcileZeroStockAndExcessSerialsServer({
      categories: ['charger'],
    });
    assert.equal(guarded.removedCount, 0);
    assert.equal(guarded.skippedReason, 'requires_admin_confirmation');
    assert.ok(pool.battery_metadata.get('charger_serials')['CHG-UNREL-1'], 'unconfirmed caller must not delete serial');

    // 2. Strict-remote failure ONLY on the reconciled serial tombstone MUST roll back the entire PG tx
    //    (including the transfer deletion AND its already-written transfer tombstone AND ledger reversal)
    pool.failOnSql = (sql, params) => {
      if (/^INSERT INTO sync_tombstones/i.test(sql) && params?.[0] === 'serial') {
        return new Error('Simulated reconciliation serial tombstone failure');
      }
      return null;
    };
    await assert.rejects(
      () => adminDeleteBranchTransferWithUndo('trf-recon-1'),
      (err: any) => err?.code === 'PG_TRANSACTION_ABORTED'
    );
    assert.ok(pool.battery_serials.has('BAT-RECON-TX'), 'reconciled serial must roll back');
    assert.equal((pool.battery_metadata.get('branch_transfers') || []).length, 1, 'transfer delete must roll back');
    assert.equal(pool.sync_tombstones.length, 0, 'transfer tombstone written before reconciliation failure must roll back');
    const morarAfterFail = pool.stock_records.get(`morar::${date}`);
    assert.equal(morarAfterFail?.inStock?.m1, 1, 'ledger reversal must roll back');

    // 3. Normal execution: reconciliation actually runs, deletes ONLY battery excess serial, preserves charger serial,
    //    and emits exactly 1 serial tombstone + 1 separate transfer tombstone
    pool.failOnSql = undefined;
    const okRes = await adminDeleteBranchTransferWithUndo('trf-recon-1');
    assert.equal(okRes.persistedToRemote, true);
    assert.deepEqual(okRes.serialDeletions, ['BAT-RECON-TX']);
    assert.equal(pool.battery_serials.has('BAT-RECON-TX'), false, 'excess battery serial must be deleted by reconciliation');
    assert.ok(pool.battery_metadata.get('charger_serials')['CHG-UNREL-1'], 'unrelated category serial must NOT be reconciled');
    assert.equal((pool.battery_metadata.get('branch_transfers') || []).length, 0);

    const delivered = await getSyncTombstonesSince(
      syncStart,
      ['chandravadni_naka', 'morar'],
      ['battery', 'charger']
    );
    const serialHits = delivered.filter(
      (t) => t.entityType === 'serial' && t.entityKey === 'BAT-RECON-TX'
    );
    assert.equal(serialHits.length, 1, 'reconciled serial must receive exactly 1 serial tombstone');
    assert.equal(serialHits[0].category, 'battery');
    assert.equal(serialHits[0].branchId, 'morar');

    const transferHits = delivered.filter(
      (t) => t.entityType === 'transfer' && t.entityKey === 'trf-recon-1'
    );
    assert.equal(transferHits.length, 1, 'transfer must receive exactly 1 separate transfer tombstone');
    assert.equal(transferHits[0].category, 'battery');
    assert.equal(transferHits[0].branchId, 'chandravadni_naka');

    assert.equal(
      delivered.filter((t) => t.entityKey === 'CHG-UNREL-1').length,
      0,
      'unrelated category must not emit any tombstone'
    );
    assert.equal(pool.checkedOutCount, 0);
  } finally {
    teardown();
  }
});
