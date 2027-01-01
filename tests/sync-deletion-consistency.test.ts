import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// Install a lightweight in-memory localStorage mock before importing client modules
const mockStorageMap = new Map<string, string>();
const mockLocalStorage = {
  getItem: (k: string) => (mockStorageMap.has(k) ? mockStorageMap.get(k)! : null),
  setItem: (k: string, v: string) => {
    mockStorageMap.set(k, String(v));
  },
  removeItem: (k: string) => {
    mockStorageMap.delete(k);
  },
  clear: () => {
    mockStorageMap.clear();
  },
  get length() {
    return mockStorageMap.size;
  },
  key: (i: number) => Array.from(mockStorageMap.keys())[i] ?? null,
};

Object.defineProperty(globalThis, 'localStorage', {
  value: mockLocalStorage,
  configurable: true,
  writable: true,
});

import { DEFAULT_BATTERY_COLUMNS, type BatterySerialItem, type StockCategoryId } from '../src/types/stock.ts';
import {
  clearAllLocalStockStorage,
  getSerialLatestTimestampMs,
  mergeSerialsByHistory,
  resolveSerialColumnIdClient,
} from '../src/utils/storage.ts';
import {
  clearLocalSerialTombstone,
  createRealtimeEventDeduplicator,
  getLocalSerialTombstones,
  isSerialSuppressedByTombstone,
  recordLocalSerialTombstone,
} from '../src/services/api.ts';
import {
  __setDbAdaptersForTesting,
  adminUpdateSerialMovement,
  deleteChargerSerial,
  deleteComponentSerial,
  deleteSerial,
  deleteVehicleSerial,
  findActiveSerialsByTokensServer,
  getChargerSerial,
  getComponentSerial,
  getSerial,
  getSyncTombstonesSince,
  getVehicleSerial,
  saveChargerSerialWithStatus,
  saveComponentSerialWithStatus,
  saveSerialWithStatus,
  saveVehicleSerialWithStatus,
} from '../server/db.ts';

interface TxSnapshot {
  stock_records: Map<string, any>;
  battery_serials: Map<string, any>;
  battery_metadata: Map<string, any>;
  sync_tombstones: Array<any>;
  audit_logs: Array<any>;
  nextTombstoneId: number;
}

class SyncMockPgPool {
  stock_records = new Map<string, any>();
  battery_serials = new Map<string, any>();
  battery_metadata = new Map<string, any>();
  sync_tombstones: Array<any> = [];
  audit_logs: Array<any> = [];
  nextTombstoneId = 1;
  failOnSql?: (sql: string, params?: any[]) => Error | null;

  private activeLocks = new Set<string>();
  private lockWaiters = new Map<string, Array<() => void>>();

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

  private cloneState(): TxSnapshot {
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
    };
  }

  private restoreState(snap: TxSnapshot): void {
    this.stock_records = snap.stock_records;
    this.battery_serials = snap.battery_serials;
    this.battery_metadata = snap.battery_metadata;
    this.sync_tombstones = snap.sync_tombstones;
    this.audit_logs = snap.audit_logs;
    this.nextTombstoneId = snap.nextTombstoneId;
  }

  private async executeSql(sql: string, params?: any[]): Promise<{ rows: any[]; rowCount: number }> {
    const trimmed = sql.trim().replace(/\s+/g, ' ');
    if (this.failOnSql) {
      const err = this.failOnSql(trimmed, params);
      if (err) throw err;
    }

    if (/^SELECT 1$/i.test(trimmed)) {
      return { rows: [{ '?column?': 1 }], rowCount: 1 };
    }
    if (/^SELECT pg_advisory_xact_lock/i.test(trimmed)) {
      return { rows: [{ pg_advisory_xact_lock: '' }], rowCount: 1 };
    }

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
    if (/^INSERT INTO stock_records/i.test(trimmed)) {
      const key = params![0];
      if (/DO NOTHING/i.test(trimmed) && this.stock_records.has(key)) {
        return { rows: [], rowCount: 0 };
      }
      const data = typeof params![1] === 'string' ? JSON.parse(params![1]) : params![1];
      this.stock_records.set(key, structuredClone(data));
      return { rows: [{ date: key }], rowCount: 1 };
    }
    if (/^UPDATE stock_records SET data = \$2/i.test(trimmed)) {
      const key = params![0];
      if (!this.stock_records.has(key)) return { rows: [], rowCount: 0 };
      if (/IS NOT DISTINCT FROM \$3/i.test(trimmed)) {
        const exp = typeof params![2] === 'string' ? JSON.parse(params![2]) : params![2];
        if (this.canonicalJson(this.stock_records.get(key)) !== this.canonicalJson(exp)) {
          return { rows: [], rowCount: 0 };
        }
      }
      const data = typeof params![1] === 'string' ? JSON.parse(params![1]) : params![1];
      this.stock_records.set(key, structuredClone(data));
      return { rows: [{ date: key }], rowCount: 1 };
    }
    if (/^DELETE FROM stock_records WHERE date = \$1/i.test(trimmed)) {
      const key = params![0];
      if (!this.stock_records.delete(key)) return { rows: [], rowCount: 0 };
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
      const sn = params![0];
      if (!this.battery_serials.has(sn)) return { rows: [], rowCount: 0 };
      if (/IS NOT DISTINCT FROM \$2/i.test(trimmed)) {
        const exp = typeof params![1] === 'string' ? JSON.parse(params![1]) : params![1];
        if (this.canonicalJson(this.battery_serials.get(sn)) !== this.canonicalJson(exp)) {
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
      return {
        rows: row !== undefined ? [{ data: structuredClone(row) }] : [],
        rowCount: row !== undefined ? 1 : 0,
      };
    }
    const metaLitMatch = trimmed.match(/^SELECT data FROM battery_metadata WHERE key = '([^']+)'/i);
    if (metaLitMatch) {
      const row = this.battery_metadata.get(metaLitMatch[1]);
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

  async query(sql: string, params?: any[]) {
    return this.executeSql(sql, params);
  }

  async connect() {
    let snap: TxSnapshot | null = null;
    const savepoints = new Map<string, TxSnapshot>();
    const pool = this;
    return {
      async query(sql: string, params?: any[]) {
        const trimmed = sql.trim().replace(/\s+/g, ' ');
        if (/^BEGIN$/i.test(trimmed)) {
          snap = pool.cloneState();
          savepoints.clear();
          return { rows: [], rowCount: 0 };
        }
        if (/^COMMIT$/i.test(trimmed)) {
          snap = null;
          savepoints.clear();
          return { rows: [], rowCount: 0 };
        }
        if (/^ROLLBACK$/i.test(trimmed)) {
          if (snap) pool.restoreState(snap);
          snap = null;
          savepoints.clear();
          return { rows: [], rowCount: 0 };
        }
        const sp = trimmed.match(/^SAVEPOINT\s+(\w+)$/i);
        if (sp) {
          savepoints.set(sp[1], pool.cloneState());
          return { rows: [], rowCount: 0 };
        }
        const rb = trimmed.match(/^ROLLBACK TO SAVEPOINT\s+(\w+)$/i);
        if (rb) {
          const s = savepoints.get(rb[1]);
          if (s) pool.restoreState(s);
          return { rows: [], rowCount: 0 };
        }
        const rel = trimmed.match(/^RELEASE SAVEPOINT\s+(\w+)$/i);
        if (rel) {
          savepoints.delete(rel[1]);
          return { rows: [], rowCount: 0 };
        }
        return pool.executeSql(trimmed, params);
      },
      release() {},
    };
  }
}

function makeSerial(
  serialNo: string,
  overrides: Partial<BatterySerialItem> = {}
): BatterySerialItem {
  const ts = overrides.updatedAt || overrides.lastModified || '2026-12-29T10:00:00.000Z';
  return {
    serialNo,
    modelId: overrides.modelId || 'm-60v',
    modelName: overrides.modelName || '60V 30Ah',
    branchId: overrides.branchId || 'morar',
    status: overrides.status || 'in_stock',
    inwardDate: overrides.inwardDate || '2026-12-29',
    lastModified: ts,
    updatedAt: ts,
    history: overrides.history || [
      {
        id: `evt-${serialNo}`,
        date: overrides.inwardDate || '2026-12-29',
        type: 'in',
        branchId: overrides.branchId || 'morar',
        partner: 'Factory Inward',
        cause: 'Inward',
        timestamp: ts,
      },
    ],
    ...overrides,
  };
}

function setupMockPool(): SyncMockPgPool {
  mockStorageMap.clear();
  const pool = new SyncMockPgPool();
  __setDbAdaptersForTesting({
    pgPool: pool as any,
    isPostgresConnected: true,
    isSupabaseReady: false,
    supabaseClient: null,
  });
  return pool;
}

function resetAdapters() {
  __setDbAdaptersForTesting({
    pgPool: null,
    isPostgresConnected: false,
    isSupabaseReady: false,
    supabaseClient: null,
  });
  mockStorageMap.clear();
}

test('Test A: Admin/API deletion removes record from DB and writes normalized tombstone', async () => {
  const pool = setupMockPool();
  try {
    await saveSerialWithStatus(makeSerial('bat-del-01'), 'tester');
    assert.ok(await getSerial('BAT-DEL-01'));

    // Delete with mixed case and whitespace
    const delRes = await deleteSerial('  bat-del-01  ');
    assert.equal(delRes.persistedToRemote, true);
    assert.equal(await getSerial('BAT-DEL-01'), null);
    assert.equal(pool.battery_serials.size, 0);

    const tombs = await getSyncTombstonesSince(
      '1970-01-01T00:00:00.000Z',
      [],
      ['battery', 'charger', 'vehicle', 'chassis', 'motor', 'controller']
    );
    assert.ok(
      tombs.some(
        (t) =>
          t.entityType === 'serial' &&
          t.entityKey === 'BAT-DEL-01' &&
          t.category === 'battery'
      ),
      'Expected normalized serial tombstone for BAT-DEL-01'
    );

    // Metadata-backed category (charger) with legacy mixed-case key cleanup
    pool.battery_metadata.set('charger_serials', {
      ' chg-legacy-1 ': makeSerial(' chg-legacy-1 ', { modelName: '72V 10A' }),
    });
    const chgDel = await deleteChargerSerial('CHG-LEGACY-1');
    assert.equal(chgDel.persistedToRemote, true);
    assert.equal(await getChargerSerial('CHG-LEGACY-1'), null);
    assert.deepEqual(pool.battery_metadata.get('charger_serials'), {});
  } finally {
    resetAdapters();
  }
});

test('Test B: Search/active lookup after deletion returns zero matches', async () => {
  setupMockPool();
  try {
    await saveSerialWithStatus(makeSerial('BAT-SEARCH-99'), 'tester');
    const before = await findActiveSerialsByTokensServer('battery', ['BAT-SEARCH-99']);
    assert.ok(before['BAT-SEARCH-99']);

    await deleteSerial('bat-search-99');
    const after = await findActiveSerialsByTokensServer('battery', [
      'BAT-SEARCH-99',
      'bat-search-99',
    ]);
    assert.equal(Object.keys(after).length, 0);
  } finally {
    resetAdapters();
  }
});

test('Test C: Delete and recreate identical serial succeeds without false duplicate and survives tombstone merge', async () => {
  setupMockPool();
  try {
    const oldTime = '2026-12-29T08:00:00.000Z';
    const deleteTime = Date.parse('2026-12-29T09:00:00.000Z');
    const newTime = '2026-12-29T10:00:00.000Z';

    await saveSerialWithStatus(makeSerial('BAT-REUSE-01', { updatedAt: oldTime }), 'tester');
    await deleteSerial('BAT-REUSE-01');
    assert.equal(await getSerial('BAT-REUSE-01'), null);

    // Re-registering identical serial with active conflict checks must succeed
    const recreated = makeSerial('BAT-REUSE-01', {
      modelName: '72V 40Ah',
      updatedAt: newTime,
      lastModified: newTime,
    });
    const saveRes = await saveSerialWithStatus(recreated, 'tester', {
      rejectIfCurrentlyActive: true,
    });
    assert.equal(saveRes.persistedToRemote, true);
    assert.equal(saveRes.item.modelName, '72V 40Ah');
    assert.ok(saveRes.item.updatedAt);
    assert.ok(saveRes.item.lastModified);

    const active = await findActiveSerialsByTokensServer('battery', ['BAT-REUSE-01']);
    assert.equal(active['BAT-REUSE-01']?.modelName, '72V 40Ah');

    // Client merge must NOT drop the recreated serial when the tombstone is older
    const { merged } = mergeSerialsByHistory(
      { 'BAT-REUSE-01': recreated },
      {},
      new Set(['BAT-REUSE-01']),
      { deletedTombstones: { 'BAT-REUSE-01': deleteTime } }
    );
    assert.ok(merged['BAT-REUSE-01'], 'Recreated serial newer than tombstone must be kept');

    // Older copy must still be suppressed by that tombstone
    const { merged: mergedOld } = mergeSerialsByHistory(
      { 'BAT-REUSE-01': makeSerial('BAT-REUSE-01', { updatedAt: oldTime }) },
      {},
      new Set(['BAT-REUSE-01']),
      { deletedTombstones: { 'BAT-REUSE-01': deleteTime } }
    );
    assert.equal(mergedOld['BAT-REUSE-01'], undefined, 'Older copy must be suppressed');
  } finally {
    resetAdapters();
  }
});

test('Test D: Same-millisecond distinct realtime events are not dropped by deduplicator', () => {
  const shouldProcessEvent = createRealtimeEventDeduplicator(50);
  const sameTs = '2026-12-30T04:00:00.123Z';

  // Two distinct deletions at identical millisecond must both pass
  assert.equal(
    shouldProcessEvent('SERIAL_DELETED', sameTs, { serialNo: 'SN-1' }),
    true
  );
  assert.equal(
    shouldProcessEvent('SERIAL_DELETED', sameTs, { serialNo: 'SN-2' }),
    true
  );
  // Exact replay of SN-1 at identical millisecond must be deduplicated
  assert.equal(
    shouldProcessEvent('SERIAL_DELETED', sameTs, { serialNo: 'SN-1' }),
    false
  );
  // Rename delete + update at same millisecond must both pass
  assert.equal(
    shouldProcessEvent('SERIAL_DELETED', sameTs, { serialNo: 'OLD-SN' }),
    true
  );
  assert.equal(
    shouldProcessEvent('SERIAL_UPDATED', sameTs, { serialNo: 'NEW-SN', updatedAt: sameTs }),
    true
  );
});

test('Test E: Server routes CHARGER_BOXES_UPDATED and normalizes admin broadcasts', () => {
  const serverSource = fs.readFileSync('server.ts', 'utf8');
  assert.match(serverSource, /event === 'CHARGER_BOXES_UPDATED'[\s\S]{0,80}return 'charger';/);
  assert.match(serverSource, /invalidateCacheTags\(\['charger_boxes'\]\)/);
  assert.match(serverSource, /broadcastRealtime\(`\$\{prefix\}SERIAL_DELETED`, \{ serialNo: normRenamedFrom \}\)/);
});

test('Test F: Stale pending sync cannot resurrect tombstoned serial even when protected', () => {
  const staleTime = '2026-12-29T08:00:00.000Z';
  const tombMs = Date.parse('2026-12-29T09:00:00.000Z');
  const staleItem = makeSerial('SN-GHOST-1', { updatedAt: staleTime, lastModified: staleTime });

  // Merge refuses resurrection even if SN-GHOST-1 is in protectedSerialNos
  const { merged } = mergeSerialsByHistory(
    { 'SN-GHOST-1': staleItem },
    {},
    new Set(['SN-GHOST-1']),
    { deletedTombstones: { 'SN-GHOST-1': tombMs }, preferServerOnConflict: true }
  );
  assert.equal(merged['SN-GHOST-1'], undefined);

  // Authoritative server wins over stale local pending edit
  const serverItem = makeSerial('SN-LIVE-1', {
    modelName: 'SERVER-MODEL',
    updatedAt: '2026-12-29T09:30:00.000Z',
  });
  const localItem = makeSerial('SN-LIVE-1', {
    modelName: 'STALE-LOCAL-MODEL',
    updatedAt: '2026-12-29T08:30:00.000Z',
  });
  const { merged: mergedAuth } = mergeSerialsByHistory(
    { 'SN-LIVE-1': localItem },
    { 'SN-LIVE-1': serverItem },
    new Set(['SN-LIVE-1']),
    { preferServerOnConflict: true }
  );
  assert.equal(mergedAuth['SN-LIVE-1']?.modelName, 'SERVER-MODEL');

  // Local tombstone helper suppresses stale pending queue flush
  recordLocalSerialTombstone('battery', 'SN-GHOST-1', tombMs);
  assert.equal(isSerialSuppressedByTombstone('battery', staleItem), true);
});

test('Test G: Admin edit stamps updatedAt/lastModified and updates model & branch cleanly', async () => {
  setupMockPool();
  try {
    const initial = makeSerial('BAT-EDIT-01', {
      modelId: 'm-60v',
      modelName: '60V 30Ah',
      updatedAt: '2026-12-29T08:00:00.000Z',
      lastModified: '2026-12-29T08:00:00.000Z',
    });
    await saveSerialWithStatus(initial, 'tester');

    const editRes = await adminUpdateSerialMovement({
      category: 'battery',
      serialNo: 'BAT-EDIT-01',
      eventId: initial.history[0].id,
      updates: {
        serialNo: 'BAT-EDIT-01',
        modelId: 'm-72v',
        modelName: '72V 40Ah',
        date: '2026-12-29',
        type: 'in',
        branchId: 'morar',
      },
    });
    assert.equal(editRes.persistedToRemote, true);
    assert.equal(editRes.item.modelName, '72V 40Ah');
    assert.ok(editRes.item.updatedAt);
    assert.ok(editRes.item.lastModified);
    assert.ok(getSerialLatestTimestampMs(editRes.item) > Date.parse('2026-12-29T08:00:00.000Z'));

    const persisted = await getSerial('BAT-EDIT-01');
    assert.equal(persisted?.modelName, '72V 40Ah');
  } finally {
    resetAdapters();
  }
});

test('Test H: Admin rename removes & tombstones old serial and leaves only new serial', async () => {
  setupMockPool();
  try {
    const orig = makeSerial('BAT-OLD-10', {
      updatedAt: '2026-12-29T08:00:00.000Z',
    });
    await saveSerialWithStatus(orig, 'tester');

    const renameRes = await adminUpdateSerialMovement({
      category: 'battery',
      serialNo: 'BAT-OLD-10',
      eventId: orig.history[0].id,
      updates: {
        serialNo: 'BAT-NEW-10',
        modelId: orig.modelId,
        modelName: orig.modelName,
        date: '2026-12-29',
        type: 'in',
        branchId: 'morar',
      },
    });
    assert.equal(renameRes.persistedToRemote, true);
    assert.equal(renameRes.renamedFromSerialNo, 'BAT-OLD-10');
    assert.equal(await getSerial('BAT-OLD-10'), null);
    assert.ok(await getSerial('BAT-NEW-10'));

    const tombs = await getSyncTombstonesSince(
      '1970-01-01T00:00:00.000Z',
      [],
      ['battery', 'charger', 'vehicle', 'chassis', 'motor', 'controller']
    );
    assert.ok(
      tombs.some((t) => t.entityType === 'serial' && t.entityKey === 'BAT-OLD-10')
    );
  } finally {
    resetAdapters();
  }
});

test('Test I: Remote DB failure never falsely reports persistedToRemote=true', async () => {
  const pool = setupMockPool();
  try {
    await saveSerialWithStatus(makeSerial('BAT-FAIL-01'), 'tester');
    pool.failOnSql = (sql) => {
      if (/^DELETE FROM battery_serials/i.test(sql)) {
        return new Error('Simulated remote PG failure');
      }
      return null;
    };
    const delRes = await deleteSerial('BAT-FAIL-01');
    assert.equal(delRes.persistedToRemote, false);
    assert.ok(delRes.remoteError);
    // Record must remain intact in PG
    pool.failOnSql = undefined;
    assert.ok(await getSerial('BAT-FAIL-01'));
  } finally {
    resetAdapters();
  }
});

test('Test J: Tombstones and deletes are isolated across all 6 stock categories', async () => {
  setupMockPool();
  try {
    const sharedSn = 'SHARED-SN-777';
    await saveSerialWithStatus(makeSerial(sharedSn), 'tester');
    await saveChargerSerialWithStatus(makeSerial(sharedSn), 'tester');
    await saveVehicleSerialWithStatus(makeSerial(sharedSn), 'tester');
    await saveComponentSerialWithStatus('chassis', makeSerial(sharedSn), 'tester');
    await saveComponentSerialWithStatus('motor', makeSerial(sharedSn), 'tester');
    await saveComponentSerialWithStatus('controller', makeSerial(sharedSn), 'tester');

    // Delete only in chassis (also verify mixed-case whitespace key cleanup)
    const delRes = await deleteComponentSerial('chassis', `  ${sharedSn.toLowerCase()}  `);
    assert.equal(delRes.persistedToRemote, true);
    assert.equal(await getComponentSerial('chassis', sharedSn), null);

    // Other 5 categories remain intact
    assert.ok(await getSerial(sharedSn));
    assert.ok(await getChargerSerial(sharedSn));
    assert.ok(await getVehicleSerial(sharedSn));
    assert.ok(await getComponentSerial('motor', sharedSn));
    assert.ok(await getComponentSerial('controller', sharedSn));

    // Local tombstones are isolated per category
    const categories: StockCategoryId[] = ['battery', 'charger', 'vehicle', 'motor', 'controller'];
    recordLocalSerialTombstone('chassis', sharedSn, Date.now());
    assert.ok(getLocalSerialTombstones('chassis')[sharedSn]);
    for (const c of categories) {
      assert.equal(getLocalSerialTombstones(c)[sharedSn], undefined);
    }

    // Cleanup vehicle via deleteVehicleSerial
    await deleteVehicleSerial(sharedSn);
    assert.equal(await getVehicleSerial(sharedSn), null);
    assert.ok(await getSerial(sharedSn));
  } finally {
    resetAdapters();
  }
});

test('Test K: Active duplicate serial registration is still rejected with conflict error', async () => {
  setupMockPool();
  try {
    await saveSerialWithStatus(makeSerial('BAT-DUP-01'), 'tester');
    await assert.rejects(
      () =>
        saveSerialWithStatus(makeSerial('bat-dup-01'), 'tester', {
          rejectIfCurrentlyActive: true,
        }),
      (err: any) => err?.statusCode === 400 && /already present in stock/i.test(err?.message || '')
    );
  } finally {
    resetAdapters();
  }
});

test('Test L: Local tombstones persist across reload, clear on recreate and reset', () => {
  mockStorageMap.clear();
  const deleteTs = Date.parse('2026-12-29T12:00:00.000Z');
  const recreateTs = '2026-12-29T12:05:00.000Z';

  recordLocalSerialTombstone('battery', 'bat-reload-01', deleteTs);
  assert.equal(getLocalSerialTombstones('battery')['BAT-RELOAD-01'], deleteTs);

  // Older item stays suppressed
  assert.equal(
    isSerialSuppressedByTombstone(
      'battery',
      makeSerial('BAT-RELOAD-01', { updatedAt: '2026-12-29T11:55:00.000Z' })
    ),
    true
  );

  // Recreated item strictly newer than tombstone is NOT suppressed
  assert.equal(
    isSerialSuppressedByTombstone(
      'battery',
      makeSerial('BAT-RELOAD-01', { updatedAt: recreateTs })
    ),
    false
  );

  clearLocalSerialTombstone('battery', 'BAT-RELOAD-01');
  assert.equal(getLocalSerialTombstones('battery')['BAT-RELOAD-01'], undefined);

  recordLocalSerialTombstone('charger', 'CHG-RESET-01', deleteTs);
  assert.ok(getLocalSerialTombstones('charger')['CHG-RESET-01']);
  clearAllLocalStockStorage();
  assert.equal(getLocalSerialTombstones('charger')['CHG-RESET-01'], undefined);
});

test('Test M: Admin edit from 60x30_flat to 60x30_old syncs batchNo, multi-branch ledgers, transactions, and splits branch_transfers atomically', async () => {
  const pool = setupMockPool();
  try {
    // Seed Morar Day 1 (+2 60x30_flat), Morar Day 2 (-2 transfer out), City Center Day 2 (+2 received), City Center Day 3 (cascaded)
    const morarDay1 = {
      date: '20-12-2026',
      branchId: 'morar',
      stock: { '60x30_flat': 0, '60x30_old': 0 },
      inStock: { '60x30_flat': 2 },
      outStock: {},
      inCause: { '60x30_flat': 'Supplier Inward' },
      outCause: {},
      transactions: [
        {
          id: 'tx_in_1',
          timestamp: '2026-12-20T09:00:00.000Z',
          date: '20-12-2026',
          branchId: 'morar',
          category: 'battery',
          action: 'in',
          modelId: '60x30_flat',
          modelName: '60×30 FLAT',
          quantity: 2,
          serialNos: ['BAT-6030-A', 'BAT-6030-B'],
        },
      ],
      lastModified: '2026-12-20T09:00:00.000Z',
    };
    const morarDay2 = {
      date: '21-12-2026',
      branchId: 'morar',
      stock: { '60x30_flat': 2, '60x30_old': 0 },
      inStock: {},
      outStock: { '60x30_flat': -2 },
      inCause: {},
      outCause: { '60x30_flat': 'Transfer to City Center' },
      transactions: [
        {
          id: 'tx_trf_out',
          timestamp: '2026-12-21T10:00:00.000Z',
          date: '21-12-2026',
          branchId: 'morar',
          category: 'battery',
          action: 'out',
          modelId: '60x30_flat',
          modelName: '60×30 FLAT',
          quantity: -2,
          serialNos: ['BAT-6030-A', 'BAT-6030-B'],
        },
      ],
      lastModified: '2026-12-21T10:00:00.000Z',
    };
    const ccDay2 = {
      date: '21-12-2026',
      branchId: 'city_center',
      stock: { '60x30_flat': 0, '60x30_old': 0 },
      inStock: { '60x30_flat': 2 },
      outStock: {},
      inCause: { '60x30_flat': 'Transfer from Morar' },
      outCause: {},
      transactions: [
        {
          id: 'tx_trf_in',
          timestamp: '2026-12-21T12:00:00.000Z',
          date: '21-12-2026',
          branchId: 'city_center',
          category: 'battery',
          action: 'in',
          modelId: '60x30_flat',
          modelName: '60×30 FLAT',
          quantity: 2,
          serialNos: ['BAT-6030-A', 'BAT-6030-B'],
        },
      ],
      lastModified: '2026-12-21T12:00:00.000Z',
    };
    const ccDay3 = {
      date: '22-12-2026',
      branchId: 'city_center',
      stock: { '60x30_flat': 2, '60x30_old': 0 },
      inStock: {},
      outStock: {},
      inCause: {},
      outCause: {},
      transactions: [],
      lastModified: '2026-12-22T08:00:00.000Z',
    };

    pool.stock_records.set('morar::20-12-2026', morarDay1);
    pool.stock_records.set('morar::21-12-2026', morarDay2);
    pool.stock_records.set('city_center::21-12-2026', ccDay2);
    pool.stock_records.set('city_center::22-12-2026', ccDay3);

    pool.battery_metadata.set('branch_transfers', [
      {
        id: 'trf_6030_1',
        fromBranchId: 'morar',
        fromBranchName: 'Morar',
        toBranchId: 'city_center',
        toBranchName: 'City Center',
        date: '21-12-2026',
        category: 'battery',
        status: 'received',
        createdAt: '2026-12-21T10:00:00.000Z',
        items: [
          {
            id: 'trf_item_1',
            modelId: '60x30_flat',
            modelName: '60×30 FLAT',
            batchNo: '60×30 FLAT',
            quantity: 2,
            serialNos: ['BAT-6030-A', 'BAT-6030-B'],
            serialDetails: [
              { serialNo: 'BAT-6030-A', batchNo: '60×30 FLAT' },
              { serialNo: 'BAT-6030-B', batchNo: '60×30 FLAT' },
            ],
          },
        ],
      },
    ]);

    const serialA: BatterySerialItem = {
      serialNo: 'BAT-6030-A',
      modelId: '60x30_flat',
      modelName: '60×30 FLAT',
      batchNo: '60×30 FLAT',
      branchId: 'city_center',
      inwardDate: '20-12-2026',
      status: 'in_stock',
      history: [
        {
          id: 'evt_a_1',
          timestamp: '2026-12-20T09:00:00.000Z',
          date: '20-12-2026',
          type: 'in',
          branchId: 'morar',
          cause: 'Supplier Inward',
        },
        {
          id: 'evt_a_2',
          timestamp: '2026-12-21T10:00:00.000Z',
          date: '21-12-2026',
          type: 'out',
          branchId: 'morar',
          cause: 'Transfer to City Center',
        },
        {
          id: 'evt_a_3',
          timestamp: '2026-12-21T12:00:00.000Z',
          date: '21-12-2026',
          type: 'in',
          branchId: 'city_center',
          cause: 'Transfer from Morar',
        },
      ],
    };
    const serialB: BatterySerialItem = {
      ...serialA,
      serialNo: 'BAT-6030-B',
      history: serialA.history.map((h, i) => ({ ...h, id: `evt_b_${i}` })),
    };

    await saveSerialWithStatus(serialA, 'tester');
    await saveSerialWithStatus(serialB, 'tester');

    // Admin edits BAT-6030-A inward event to 60x30_old even with stale batchNo still sent as '60×30 FLAT'
    const res = await adminUpdateSerialMovement({
      category: 'battery',
      serialNo: 'BAT-6030-A',
      eventId: 'evt_a_1',
      updates: {
        serialNo: 'BAT-6030-A',
        modelId: '60x30_old',
        modelName: '60×30 OLD',
        batchNo: '60×30 FLAT',
        date: '20-12-2026',
        type: 'in',
        branchId: 'morar',
        cause: 'Supplier Inward',
      },
    });

    assert.equal(res.persistedToRemote, true);
    assert.equal(res.item.modelId, '60x30_old');
    assert.equal(res.item.modelName, '60×30 OLD');
    assert.equal(res.item.batchNo, '60×30 OLD');
    assert.equal(res.transfersUpdated, true);

    // Check Morar Day 1 & Day 2 ledgers
    const updatedMorarD1 = pool.stock_records.get('morar::20-12-2026');
    const updatedMorarD2 = pool.stock_records.get('morar::21-12-2026');
    assert.equal(updatedMorarD1.inStock['60x30_flat'], 1);
    assert.equal(updatedMorarD1.inStock['60x30_old'], 1);
    assert.equal(updatedMorarD2.stock['60x30_flat'], 1);
    assert.equal(updatedMorarD2.stock['60x30_old'], 1);
    assert.equal(updatedMorarD2.outStock['60x30_flat'], -1);
    assert.equal(updatedMorarD2.outStock['60x30_old'], -1);

    // Check City Center Day 2 & cascaded Day 3 ledgers
    const updatedCcD2 = pool.stock_records.get('city_center::21-12-2026');
    const updatedCcD3 = pool.stock_records.get('city_center::22-12-2026');
    assert.equal(updatedCcD2.inStock['60x30_flat'], 1);
    assert.equal(updatedCcD2.inStock['60x30_old'], 1);
    assert.equal(updatedCcD3.stock['60x30_flat'], 1);
    assert.equal(updatedCcD3.stock['60x30_old'], 1);

    // No transaction at City Center Day 2 still puts BAT-6030-A under 60x30_flat
    const ccFlatTx = updatedCcD2.transactions.find((t: any) => t.modelId === '60x30_flat');
    const ccOldTx = updatedCcD2.transactions.find((t: any) => t.modelId === '60x30_old');
    assert.deepEqual(ccFlatTx.serialNos, ['BAT-6030-B']);
    assert.deepEqual(ccOldTx.serialNos, ['BAT-6030-A']);

    // Check branch_transfers split cleanly
    const updatedTransfers = pool.battery_metadata.get('branch_transfers');
    assert.equal(updatedTransfers[0].items.length, 2);
    const flatTrfItem = updatedTransfers[0].items.find((i: any) => i.modelId === '60x30_flat');
    const oldTrfItem = updatedTransfers[0].items.find((i: any) => i.modelId === '60x30_old');
    assert.equal(flatTrfItem.quantity, 1);
    assert.deepEqual(flatTrfItem.serialNos, ['BAT-6030-B']);
    assert.equal(oldTrfItem.quantity, 1);
    assert.deepEqual(oldTrfItem.serialNos, ['BAT-6030-A']);
    assert.equal(oldTrfItem.batchNo, '60×30 OLD');

    // Client column resolver prioritizes modelId/modelName over any stale batchNo
    const legacySplitItem: BatterySerialItem = {
      ...res.item,
      batchNo: '60×30 FLAT',
    };
    assert.equal(
      resolveSerialColumnIdClient(legacySplitItem, DEFAULT_BATTERY_COLUMNS, 'battery'),
      '60x30_old'
    );
  } finally {
    resetAdapters();
  }
});

test('Test N: Admin model change on opening-stock-backed serial updates opening & cascaded closing stock cleanly', async () => {
  const pool = setupMockPool();
  try {
    pool.stock_records.set('morar::19-12-2026', {
      date: '19-12-2026',
      branchId: 'morar',
      stock: { '60x30_flat': 2, '60x30_old': 0 },
      inStock: {},
      outStock: {},
      transactions: [],
    });
    pool.stock_records.set('morar::20-12-2026', {
      date: '20-12-2026',
      branchId: 'morar',
      stock: { '60x30_flat': 2, '60x30_old': 0 },
      inStock: {},
      outStock: {},
      transactions: [],
    });

    const ser: BatterySerialItem = {
      serialNo: 'BAT-OPEN-1',
      modelId: '60x30_flat',
      modelName: '60×30 FLAT',
      batchNo: '60×30 FLAT',
      branchId: 'morar',
      inwardDate: '18-12-2026',
      status: 'in_stock',
      history: [
        {
          id: 'evt_open_1',
          timestamp: '2026-12-18T08:00:00.000Z',
          date: '18-12-2026',
          type: 'in',
          branchId: 'morar',
          cause: 'Opening Stock',
        },
      ],
    };
    await saveSerialWithStatus(ser, 'tester');

    const res = await adminUpdateSerialMovement({
      category: 'battery',
      serialNo: 'BAT-OPEN-1',
      eventId: 'evt_open_1',
      updates: {
        serialNo: 'BAT-OPEN-1',
        modelId: '60x30_old',
        modelName: '60×30 OLD',
        date: '18-12-2026',
        type: 'in',
        branchId: 'morar',
      },
    });

    assert.equal(res.persistedToRemote, true);
    assert.equal(res.item.modelId, '60x30_old');
    assert.equal(res.item.batchNo, '60×30 OLD');
    const day19 = pool.stock_records.get('morar::19-12-2026');
    const day20 = pool.stock_records.get('morar::20-12-2026');
    assert.equal(day19.stock['60x30_flat'], 1);
    assert.equal(day19.stock['60x30_old'], 1);
    assert.equal(day20.stock['60x30_flat'], 1);
    assert.equal(day20.stock['60x30_old'], 1);
  } finally {
    resetAdapters();
  }
});
