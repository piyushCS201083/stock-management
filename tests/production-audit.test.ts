import test from 'node:test';
import assert from 'node:assert/strict';
import {
  consumeSseTicket,
  createRateLimiter,
  issueSseTicket,
  computeSha256Hex,
} from '../server/security.ts';
import {
  buildScopedCacheKey,
  clearAllResponseCache,
  getCached,
  invalidateCacheTags,
  setCached,
} from '../server/responseCache.ts';
import {
  getBandwidthDiagnostics,
  recordCloudinaryUploadAttempt,
  recordGeminiOcrError,
  recordGeminiOcrRequest,
  recordGeminiOcrRetry,
  recordHttpResponse,
  resetBandwidthDiagnostics,
} from '../server/diagnostics.ts';
import {
  __setDbAdaptersForTesting,
  getIncrementalSyncDelta,
  getRecordsPage,
  getSerialsPage,
  getSyncTombstonesSince,
  recordSyncTombstone,
  type IncrementalSyncCursor,
} from '../server/db.ts';

// Helper: compare ISO timestamps with full microsecond precision (mirrors PostgreSQL TIMESTAMPTZ)
function cmpMicroIso(a: string, b: string): number {
  const pa = Date.parse(a);
  const pb = Date.parse(b);
  if (Number.isFinite(pa) && Number.isFinite(pb) && pa !== pb) {
    return pa < pb ? -1 : 1;
  }
  const frac = (s: string) => {
    const m = String(s).match(/\.(\d+)/);
    return m ? m[1].padEnd(6, '0').slice(0, 6) : '000000';
  };
  const fa = frac(a);
  const fb = frac(b);
  if (fa !== fb) return fa < fb ? -1 : 1;
  return 0;
}

interface MockDbData {
  records: Array<{ date: string; data: any; updated_at: string }>;
  serials: Array<{ serial_no: string; data: any; updated_at: string }>;
  metadata: Array<{ key: string; data: any; updated_at: string }>;
  tombstones: Array<{
    id: number;
    entity_type: string;
    entity_key: string;
    branch_id: string | null;
    category: string | null;
    deleted_at: string;
  }>;
}

// Isolated in-memory PostgreSQL pool executing exact tuple keyset semantics
function createMockPgPool(store: MockDbData, capturedSql: string[] = []) {
  return {
    async query(sql: string, params: any[] = []) {
      capturedSql.push(sql.replace(/\s+/g, ' ').trim());

      if (sql.includes('FROM stock_records') && sql.includes('WHERE (updated_at, date::text) >')) {
        const [ts, key, limit] = params;
        const rows = store.records
          .filter((r) => {
            const c = cmpMicroIso(r.updated_at, ts);
            return c > 0 || (c === 0 && r.date > key);
          })
          .sort((a, b) => cmpMicroIso(a.updated_at, b.updated_at) || a.date.localeCompare(b.date))
          .slice(0, Number(limit))
          .map((r) => ({ ...r, cursor_ts: r.updated_at }));
        return { rows, rowCount: rows.length };
      }

      if (sql.includes('FROM battery_serials') && sql.includes('WHERE (updated_at, serial_no::text) >')) {
        const [ts, key, limit] = params;
        const rows = store.serials
          .filter((s) => {
            const c = cmpMicroIso(s.updated_at, ts);
            return c > 0 || (c === 0 && s.serial_no > key);
          })
          .sort((a, b) => cmpMicroIso(a.updated_at, b.updated_at) || a.serial_no.localeCompare(b.serial_no))
          .slice(0, Number(limit))
          .map((s) => ({ ...s, cursor_ts: s.updated_at }));
        return { rows, rowCount: rows.length };
      }

      if (sql.includes('FROM battery_metadata') && sql.includes('WHERE (updated_at, key::text) >')) {
        const [ts, key, limit] = params;
        const excluded = new Set([
          'admin_credentials',
          'branch_credentials',
          'session_signing_secrets',
          'backup_meta',
          'sync_tombstones',
        ]);
        const rows = store.metadata
          .filter((m) => !excluded.has(m.key))
          .filter((m) => {
            const c = cmpMicroIso(m.updated_at, ts);
            return c > 0 || (c === 0 && m.key > key);
          })
          .sort((a, b) => cmpMicroIso(a.updated_at, b.updated_at) || a.key.localeCompare(b.key))
          .slice(0, Number(limit))
          .map((m) => ({ ...m, cursor_ts: m.updated_at }));
        return { rows, rowCount: rows.length };
      }

      if (sql.includes('INSERT INTO sync_tombstones')) {
        const [entity_type, entity_key, branch_id, category, deleted_at] = params;
        const nextId = store.tombstones.reduce((m, t) => Math.max(m, t.id), 0) + 1;
        const row = { id: nextId, entity_type, entity_key, branch_id, category, deleted_at };
        store.tombstones.push(row);
        return { rows: [{ id: nextId, cursor_ts: deleted_at }], rowCount: 1 };
      }

      if (sql.includes('FROM sync_tombstones') && sql.includes('WHERE (deleted_at, id) >')) {
        const [ts, id, limit] = params;
        const rows = store.tombstones
          .filter((t) => {
            const c = cmpMicroIso(t.deleted_at, ts);
            return c > 0 || (c === 0 && t.id > Number(id));
          })
          .sort((a, b) => cmpMicroIso(a.deleted_at, b.deleted_at) || a.id - b.id)
          .slice(0, Number(limit))
          .map((t) => ({ ...t, cursor_ts: t.deleted_at }));
        return { rows, rowCount: rows.length };
      }

      if (sql.includes('FROM sync_tombstones') && sql.includes('WHERE deleted_at >')) {
        const [ts] = params;
        const rows = store.tombstones
          .filter((t) => cmpMicroIso(t.deleted_at, ts) > 0)
          .sort((a, b) => cmpMicroIso(a.deleted_at, b.deleted_at) || a.id - b.id)
          .map((t) => ({ ...t, cursor_ts: t.deleted_at }));
        return { rows, rowCount: rows.length };
      }

      if (sql.includes('SELECT COUNT(*)::int AS cnt FROM stock_records')) {
        return { rows: [{ cnt: store.records.length }], rowCount: 1 };
      }

      if (sql.includes('FROM stock_records') && sql.includes('OFFSET')) {
        const limit = Number(params[params.length - 2] ?? 25);
        const offset = Number(params[params.length - 1] ?? 0);
        const ordered = [...store.records].sort(
          (a, b) => cmpMicroIso(b.updated_at, a.updated_at) || b.date.localeCompare(a.date)
        );
        const slice = ordered.slice(offset, offset + limit);
        return { rows: slice, rowCount: slice.length };
      }

      if (sql.includes('SELECT COUNT(*)::int AS cnt FROM battery_serials')) {
        return { rows: [{ cnt: store.serials.length }], rowCount: 1 };
      }

      if (sql.includes('GROUP BY st') && sql.includes('FROM battery_serials')) {
        const map = new Map<string, number>();
        store.serials.forEach((s) => {
          const st = String(s.data?.status || 'unknown').toLowerCase();
          map.set(st, (map.get(st) || 0) + 1);
        });
        const rows = Array.from(map.entries()).map(([st, cnt]) => ({ st, cnt }));
        return { rows, rowCount: rows.length };
      }

      if (sql.includes('FROM battery_serials') && sql.includes('OFFSET')) {
        const limit = Number(params[params.length - 2] ?? 25);
        const offset = Number(params[params.length - 1] ?? 0);
        const ordered = [...store.serials].sort(
          (a, b) => cmpMicroIso(b.updated_at, a.updated_at) || a.serial_no.localeCompare(b.serial_no)
        );
        const slice = ordered.slice(offset, offset + limit);
        return { rows: slice, rowCount: slice.length };
      }

      throw new Error(`Unhandled mock PG SQL: ${sql}`);
    },
  };
}

// Isolated mock Supabase REST client supporting both RPC and PostgREST .or() keyset fallback
function createMockSupabaseClient(
  store: MockDbData,
  opts: { rpcMissing?: boolean; capturedOrFilters?: string[]; capturedRpcCalls?: string[] } = {}
) {
  const excludedMeta = new Set([
    'admin_credentials',
    'branch_credentials',
    'session_signing_secrets',
    'backup_meta',
    'sync_tombstones',
  ]);

  const parseOrFilter = (orExpr: string) => {
    // Matches: col.gt."ts",and(col.eq."ts",key.gt."k")  OR numeric id variant
    const strMatch = orExpr.match(/^([a-z_]+)\.gt\."([^"]+)",and\(\1\.eq\."([^"]+)",([a-z_]+)\.gt\."(.*)"\)$/);
    if (strMatch) {
      return { tsCol: strMatch[1], ts: strMatch[2], keyCol: strMatch[4], key: strMatch[5].replace(/\\"/g, '"'), isNum: false };
    }
    const numMatch = orExpr.match(/^([a-z_]+)\.gt\."([^"]+)",and\(\1\.eq\."([^"]+)",([a-z_]+)\.gt\.(\d+)\)$/);
    if (numMatch) {
      return { tsCol: numMatch[1], ts: numMatch[2], keyCol: numMatch[4], key: Number(numMatch[5]), isNum: true };
    }
    throw new Error(`Unexpected PostgREST .or() filter format: ${orExpr}`);
  };

  return {
    async rpc(fnName: string, args: any) {
      opts.capturedRpcCalls?.push(fnName);
      if (opts.rpcMissing) {
        return { data: null, error: { code: 'PGRST202', message: `Could not find the function public.${fnName}` } };
      }
      if (fnName === 'rpc_sync_records_page') {
        const rows = store.records
          .filter((r) => {
            const c = cmpMicroIso(r.updated_at, args.p_cursor_ts);
            return c > 0 || (c === 0 && r.date > (args.p_cursor_key || ''));
          })
          .sort((a, b) => cmpMicroIso(a.updated_at, b.updated_at) || a.date.localeCompare(b.date))
          .slice(0, Number(args.p_limit))
          .map((r) => ({ ...r, cursor_ts: r.updated_at }));
        return { data: rows, error: null };
      }
      if (fnName === 'rpc_sync_serials_page') {
        const rows = store.serials
          .filter((s) => {
            const c = cmpMicroIso(s.updated_at, args.p_cursor_ts);
            return c > 0 || (c === 0 && s.serial_no > (args.p_cursor_key || ''));
          })
          .sort((a, b) => cmpMicroIso(a.updated_at, b.updated_at) || a.serial_no.localeCompare(b.serial_no))
          .slice(0, Number(args.p_limit))
          .map((s) => ({ ...s, cursor_ts: s.updated_at }));
        return { data: rows, error: null };
      }
      if (fnName === 'rpc_sync_tombstones_page') {
        const rows = store.tombstones
          .filter((t) => {
            const c = cmpMicroIso(t.deleted_at, args.p_cursor_ts);
            return c > 0 || (c === 0 && t.id > Number(args.p_cursor_id || 0));
          })
          .sort((a, b) => cmpMicroIso(a.deleted_at, b.deleted_at) || a.id - b.id)
          .slice(0, Number(args.p_limit))
          .map((t) => ({ ...t, cursor_ts: t.deleted_at }));
        return { data: rows, error: null };
      }
      if (fnName === 'rpc_sync_metadata_page') {
        const rows = store.metadata
          .filter((m) => !excludedMeta.has(m.key))
          .filter((m) => {
            const c = cmpMicroIso(m.updated_at, args.p_cursor_ts);
            return c > 0 || (c === 0 && m.key > (args.p_cursor_key || ''));
          })
          .sort((a, b) => cmpMicroIso(a.updated_at, b.updated_at) || a.key.localeCompare(b.key))
          .slice(0, Number(args.p_limit))
          .map((m) => ({ ...m, cursor_ts: m.updated_at }));
        return { data: rows, error: null };
      }
      return { data: null, error: { code: 'PGRST202', message: `Unknown mock RPC ${fnName}` } };
    },
    from(table: string) {
      let orExpr = '';
      let excludeMeta = false;
      const orders: Array<{ col: string; asc: boolean }> = [];
      let limitVal = 1000;
      const builder: any = {
        select: () => builder,
        or: (expr: string) => {
          orExpr = expr;
          opts.capturedOrFilters?.push(`${table}:${expr}`);
          return builder;
        },
        not: (col: string, op: string) => {
          if (table === 'battery_metadata' && col === 'key' && op === 'in') excludeMeta = true;
          return builder;
        },
        order: (col: string, o?: { ascending?: boolean }) => {
          orders.push({ col, asc: o?.ascending !== false });
          return builder;
        },
        limit: (n: number) => {
          limitVal = n;
          let rows: any[] = [];
          if (table === 'stock_records') rows = [...store.records];
          else if (table === 'battery_serials') rows = [...store.serials];
          else if (table === 'battery_metadata') rows = store.metadata.filter((m) => !excludeMeta || !excludedMeta.has(m.key));
          else if (table === 'sync_tombstones') rows = [...store.tombstones];

          if (orExpr) {
            const p = parseOrFilter(orExpr);
            rows = rows.filter((r) => {
              const c = cmpMicroIso(r[p.tsCol], p.ts);
              if (c > 0) return true;
              if (c < 0) return false;
              return p.isNum ? Number(r[p.keyCol]) > Number(p.key) : String(r[p.keyCol]) > String(p.key);
            });
          }
          rows.sort((a, b) => {
            for (const o of orders) {
              const av = a[o.col];
              const bv = b[o.col];
              let cmp = 0;
              if (o.col === 'updated_at' || o.col === 'deleted_at') cmp = cmpMicroIso(String(av), String(bv));
              else if (typeof av === 'number' && typeof bv === 'number') cmp = av - bv;
              else cmp = String(av).localeCompare(String(bv));
              if (cmp !== 0) return o.asc ? cmp : -cmp;
            }
            return 0;
          });
          return Promise.resolve({ data: rows.slice(0, limitVal), error: null });
        },
      };
      return builder;
    },
  };
}

function buildLargeDataset(): MockDbData {
  const sharedTs = '2026-12-10T10:00:00.123456Z';
  const records = Array.from({ length: 1000 }, (_, i) => {
    const branchId = i % 5 === 0 ? 'branch2' : 'main';
    const ts = i < 400 ? sharedTs : `2026-12-10T10:00:${String(Math.floor(i / 20)).padStart(2, '0')}.${String(100000 + i).padStart(6, '0')}Z`;
    return {
      date: `${branchId}::2026-12-${String(i).padStart(4, '0')}`,
      data: { date: `2026-12-${String(i).padStart(4, '0')}`, branchId, total: i },
      updated_at: ts,
    };
  });

  const serials = Array.from({ length: 2000 }, (_, i) => {
    const branchId = i % 4 === 0 ? 'branch2' : 'main';
    const ts = i < 800 ? sharedTs : `2026-12-10T10:01:${String(Math.floor((i - 800) / 30)).padStart(2, '0')}.${String(200000 + i).padStart(6, '0')}Z`;
    return {
      serial_no: `BAT-${String(i).padStart(5, '0')}`,
      data: {
        serialNo: `BAT-${String(i).padStart(5, '0')}`,
        branchId,
        status: i % 3 === 0 ? 'dispatched' : 'in_stock',
      },
      updated_at: ts,
    };
  });

  const metadata = [
    { key: 'columns', data: [{ id: 'c1', label: '60V 30Ah' }], updated_at: '2026-12-10T09:59:50.000001Z' },
    { key: 'team_members', data: [{ id: 'tm1', name: 'Operator A' }], updated_at: '2026-12-10T09:59:51.000001Z' },
    { key: 'branch_transfers', data: [
      { id: 'tr_main', fromBranchId: 'main', toBranchId: 'branch2', category: 'battery' },
      { id: 'tr_other', fromBranchId: 'branch3', toBranchId: 'branch4', category: 'charger' },
    ], updated_at: '2026-12-10T09:59:52.000001Z' },
    { key: 'manufacturing_logs', data: { m1: { id: 'm1', qty: 5 } }, updated_at: '2026-12-10T09:59:53.000001Z' },
    { key: 'chassis_columns', data: [{ id: 'ch1', label: 'Chassis A' }], updated_at: '2026-12-10T09:59:54.000001Z' },
    { key: 'system_meta', data: { resetEpoch: '2026-12-01T00:00:00.000Z', resetDateIST: '01-12-2026' }, updated_at: '2026-12-10T09:59:55.000001Z' },
    // Secret/internal rows that MUST NEVER be returned
    { key: 'admin_credentials', data: { passwordHash: 'SHOULD_NEVER_LEAK' }, updated_at: '2026-12-10T09:59:56.000001Z' },
    { key: 'branch_credentials', data: { main: { passwordHash: 'SHOULD_NEVER_LEAK' } }, updated_at: '2026-12-10T09:59:57.000001Z' },
    { key: 'session_signing_secrets', data: { admin: 'SHOULD_NEVER_LEAK' }, updated_at: '2026-12-10T09:59:58.000001Z' },
    { key: 'backup_meta', data: { lock: { ownerId: 'x' } }, updated_at: '2026-12-10T09:59:59.000001Z' },
  ];

  return { records, serials, metadata, tombstones: [] };
}

test.before(() => {
  delete process.env.DATABASE_URL;
  delete process.env.SUPABASE_DB_URL;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.CLOUDINARY_URL;
  delete process.env.CLOUDINARY_API_KEY;
  delete process.env.CLOUDINARY_API_SECRET;
});

test.afterEach(() => {
  __setDbAdaptersForTesting({
    pgPool: null,
    isPostgresConnected: false,
    supabaseClient: null,
    isSupabaseReady: false,
    tombstonesTableAvailable: null,
    resetTombstoneCache: true,
    resetRpcWarning: true,
  });
});

test('1. SSE tickets are single-use and carry exact branch/category permissions', () => {
  const issued = issueSseTicket({
    loginId: 'branch_a',
    role: 'branch',
    branchId: 'main',
    allowedBranchIds: ['main'],
    allowedCategories: ['battery', 'charger'],
    label: 'Main Branch',
  });
  assert.ok(issued.ticket.length >= 24);
  assert.equal(issued.expiresInMs, 60000);

  const first = consumeSseTicket(issued.ticket);
  assert.ok(first);
  assert.equal(first.loginId, 'branch_a');
  assert.deepEqual(first.allowedBranchIds, ['main']);
  assert.deepEqual(first.allowedCategories, ['battery', 'charger']);
  assert.equal(consumeSseTicket(issued.ticket), null);
});

test('2. Rate limiter blocks bursts past maxRequests with HTTP 429 and Retry-After', () => {
  const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 3, keyPrefix: 'test_login' });
  const runOnce = () => {
    let statusCode = 200;
    const headers: Record<string, string> = {};
    let calledNext = false;
    const req: any = { headers: { 'x-forwarded-for': '203.0.113.9' }, ip: '203.0.113.9', socket: {} };
    const res: any = {
      setHeader: (k: string, v: string) => { headers[k.toLowerCase()] = v; },
      status: (c: number) => { statusCode = c; return res; },
      json: () => res,
    };
    limiter(req, res, () => { calledNext = true; });
    return { statusCode, headers, calledNext };
  };
  assert.equal(runOnce().calledNext, true);
  assert.equal(runOnce().calledNext, true);
  assert.equal(runOnce().calledNext, true);
  const blocked = runOnce();
  assert.equal(blocked.calledNext, false);
  assert.equal(blocked.statusCode, 429);
  assert.ok(Number(blocked.headers['retry-after']) >= 1);
});

test('3. SHA-256 checksums and scoped cache prevent tampering and cross-branch leakage', () => {
  const buf = Buffer.from(JSON.stringify({ records: { 'main::2026-12-01': { qty: 10 } } }));
  assert.equal(computeSha256Hex(buf).length, 64);
  assert.notEqual(computeSha256Hex(buf), computeSha256Hex(Buffer.from('tampered')));

  clearAllResponseCache();
  const keyMain = buildScopedCacheKey('transfers', ['main'], ['battery']);
  const keyOther = buildScopedCacheKey('transfers', ['branch2'], ['battery']);
  setCached(keyMain, { secret: 'main-only' }, 30_000, ['transfers']);
  assert.deepEqual(getCached(keyMain)?.value, { secret: 'main-only' });
  assert.equal(getCached(keyOther), null);
  invalidateCacheTags(['transfers']);
  assert.equal(getCached(keyMain), null);
});

test('4. REAL getIncrementalSyncDelta (PostgreSQL): drains 1,000 records + 2,000 serials with identical timestamps, microsecond cursors & mid-sync inserts', async () => {
  const store = buildLargeDataset();
  const sqlLog: string[] = [];
  __setDbAdaptersForTesting({
    pgPool: createMockPgPool(store, sqlLog),
    isPostgresConnected: true,
    tombstonesTableAvailable: true,
  });

  const since = '2026-12-10T09:00:00.000Z';
  let cursor: IncrementalSyncCursor | null = null;
  const seenRecords = new Set<string>();
  const seenSerials = new Set<string>();
  const seenMeta = new Set<string>();
  let batches = 0;
  let insertedMidSync = false;
  let finalCheckpoint: string | undefined;

  while (batches < 25) {
    batches++;
    const delta = await getIncrementalSyncDelta({
      since,
      cursor,
      recordBatchLimit: 250,
      serialBatchLimit: 500,
      metaBatchLimit: 2,
      allowedBranchIds: [],
      allowedCategories: ['battery', 'charger', 'vehicle', 'chassis', 'motor', 'controller'],
      isMaster: true,
    });

    Object.keys(delta.records).forEach((k) => {
      assert.equal(seenRecords.has(k), false, `Duplicate record ${k}`);
      seenRecords.add(k);
    });
    Object.keys(delta.serials).forEach((k) => {
      assert.equal(seenSerials.has(k), false, `Duplicate serial ${k}`);
      seenSerials.add(k);
    });
    delta.changedMetaKeys.forEach((k) => {
      assert.equal(seenMeta.has(k), false, `Duplicate meta key fetched ${k}`);
      seenMeta.add(k);
    });

    if (batches === 2 && !insertedMidSync) {
      insertedMidSync = true;
      store.records.push({ date: 'main::2026-12-9999', data: { branchId: 'main' }, updated_at: '2026-12-10T10:05:00.000001Z' });
      store.serials.push({ serial_no: 'BAT-99999', data: { serialNo: 'BAT-99999', branchId: 'main' }, updated_at: '2026-12-10T10:05:00.000002Z' });
    }

    if (delta.hasMore) {
      assert.equal(delta.checkpointAt, undefined, 'checkpointAt MUST be undefined while hasMore=true');
      assert.ok(delta.nextCursor);
      cursor = delta.nextCursor;
    } else {
      assert.ok(delta.checkpointAt, 'checkpointAt MUST be set when hasMore=false');
      finalCheckpoint = delta.checkpointAt;
      break;
    }
  }

  assert.ok(finalCheckpoint);
  assert.equal(seenRecords.size, 1001, 'All 1,000 initial records + 1 mid-sync insert received');
  assert.equal(seenSerials.size, 2001, 'All 2,000 initial serials + 1 mid-sync insert received');
  assert.deepEqual(
    Array.from(seenMeta).sort(),
    ['branch_transfers', 'chassis_columns', 'columns', 'manufacturing_logs', 'system_meta', 'team_members']
  );
  assert.ok(sqlLog.some((s) => s.includes('(updated_at, date::text) >')));
  assert.ok(sqlLog.some((s) => s.includes('(updated_at, serial_no::text) >')));
  assert.ok(sqlLog.some((s) => s.includes('(updated_at, key::text) >')));
});

test('5. REAL getIncrementalSyncDelta: metadata sync respects metaDone, never refetches unnecessarily & enforces branch/category permissions', async () => {
  const store = buildLargeDataset();
  const sqlLog: string[] = [];
  __setDbAdaptersForTesting({
    pgPool: createMockPgPool(store, sqlLog),
    isPostgresConnected: true,
    tombstonesTableAvailable: true,
  });

  // Initial sync for a restricted main-branch battery-only user
  const batch1 = await getIncrementalSyncDelta({
    since: '2026-12-10T09:00:00.000Z',
    cursor: { metaDone: false },
    recordBatchLimit: 100,
    serialBatchLimit: 100,
    metaBatchLimit: 50,
    allowedBranchIds: ['main'],
    allowedCategories: ['battery'],
    isMaster: false,
  });

  assert.equal(batch1.nextCursor?.metaDone, true, 'metaDone becomes true only after metadata query finishes');
  assert.ok(batch1.columns?.length === 1);
  assert.ok(batch1.teamMembers?.length === 1);
  assert.equal(batch1.chassisColumns, undefined, 'Battery-only user must NOT receive chassis_columns');
  assert.equal(batch1.manufacturingLogs, undefined, 'Main branch user must NOT receive factory manufacturing_logs');
  assert.deepEqual(
    batch1.transfers?.map((t) => t.id),
    ['tr_main'],
    'Only authorized main-branch battery transfers returned'
  );
  // Ensure every returned record/serial belongs to main branch
  Object.values(batch1.records).forEach((r: any) => assert.equal(r.branchId, 'main'));
  Object.values(batch1.serials).forEach((s: any) => assert.equal(s.branchId, 'main'));

  // Continuation batch with metaDone=true MUST NOT re-query battery_metadata
  const metaQueriesBefore = sqlLog.filter((s) => s.includes('FROM battery_metadata')).length;
  const batch2 = await getIncrementalSyncDelta({
    since: '2026-12-10T09:00:00.000Z',
    cursor: batch1.nextCursor,
    recordBatchLimit: 100,
    serialBatchLimit: 100,
    metaBatchLimit: 50,
    allowedBranchIds: ['main'],
    allowedCategories: ['battery'],
    isMaster: false,
  });
  const metaQueriesAfter = sqlLog.filter((s) => s.includes('FROM battery_metadata')).length;
  assert.equal(metaQueriesAfter, metaQueriesBefore, 'Metadata MUST NOT be queried again when cursor.metaDone=true');
  assert.equal(batch2.changedMetaKeys.length, 0);

  // Reconnect with fresh cursor (null) picks up newly updated metadata
  store.metadata.push({ key: 'team_members_noop', data: {}, updated_at: '2026-12-10T11:00:00.000000Z' });
  const tmRow = store.metadata.find((m) => m.key === 'team_members')!;
  tmRow.data = [{ id: 'tm1', name: 'Operator A' }, { id: 'tm2', name: 'Operator B' }];
  tmRow.updated_at = '2026-12-10T11:00:05.000000Z';

  const reconnect = await getIncrementalSyncDelta({
    since: '2026-12-10T10:30:00.000Z',
    cursor: null,
    allowedBranchIds: ['main'],
    allowedCategories: ['battery'],
    isMaster: false,
  });
  assert.equal(reconnect.teamMembers?.length, 2, 'Reconnect sync picks up newly updated team_members');
});

test('6. REAL getIncrementalSyncDelta (Supabase REST RPC + PostgREST .or() fallback): zero skips with 1,000 records & 2,000 serials sharing timestamps', async () => {
  const store = buildLargeDataset();
  const rpcCalls: string[] = [];
  __setDbAdaptersForTesting({
    supabaseClient: createMockSupabaseClient(store, { rpcMissing: false, capturedRpcCalls: rpcCalls }),
    isSupabaseReady: true,
    tombstonesTableAvailable: true,
  });

  const drainAll = async () => {
    let cursor: IncrementalSyncCursor | null = null;
    const recs = new Set<string>();
    const sers = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const d = await getIncrementalSyncDelta({
        since: '2026-12-10T09:00:00.000Z',
        cursor,
        recordBatchLimit: 250,
        serialBatchLimit: 500,
        allowedBranchIds: [],
        allowedCategories: ['battery', 'charger', 'vehicle', 'chassis', 'motor', 'controller'],
        isMaster: true,
      });
      Object.keys(d.records).forEach((k) => { assert.equal(recs.has(k), false); recs.add(k); });
      Object.keys(d.serials).forEach((k) => { assert.equal(sers.has(k), false); sers.add(k); });
      if (!d.hasMore) return { recs: recs.size, sers: sers.size, hasCheckpoint: Boolean(d.checkpointAt) };
      assert.equal(d.checkpointAt, undefined);
      cursor = d.nextCursor || null;
    }
    throw new Error('Did not finish draining');
  };

  const rpcResult = await drainAll();
  assert.deepEqual(rpcResult, { recs: 1000, sers: 2000, hasCheckpoint: true });
  assert.ok(rpcCalls.includes('rpc_sync_records_page'));
  assert.ok(rpcCalls.includes('rpc_sync_serials_page'));
  assert.ok(rpcCalls.includes('rpc_sync_metadata_page'));
  assert.ok(rpcCalls.includes('rpc_sync_tombstones_page'));

  // Now verify PostgREST DB-level .or() fallback when RPCs return PGRST202
  const orFilters: string[] = [];
  __setDbAdaptersForTesting({
    supabaseClient: createMockSupabaseClient(store, { rpcMissing: true, capturedOrFilters: orFilters }),
    isSupabaseReady: true,
    tombstonesTableAvailable: true,
    resetRpcWarning: true,
  });
  const fallbackResult = await drainAll();
  assert.deepEqual(fallbackResult, { recs: 1000, sers: 2000, hasCheckpoint: true });
  assert.ok(orFilters.some((f) => f.startsWith('stock_records:updated_at.gt.')));
  assert.ok(orFilters.some((f) => f.startsWith('battery_serials:updated_at.gt.')));
  assert.ok(orFilters.some((f) => f.startsWith('battery_metadata:updated_at.gt.')));
});

test('7. REAL recordSyncTombstone + getSyncTombstonesSince + getIncrementalSyncDelta across all 6 categories & identical deleted_at', async () => {
  const store: MockDbData = { records: [], serials: [], metadata: [], tombstones: [] };
  __setDbAdaptersForTesting({
    pgPool: createMockPgPool(store),
    isPostgresConnected: true,
    tombstonesTableAvailable: true,
    resetTombstoneCache: true,
  });

  await recordSyncTombstone('serial', 'DUP-KEY', 'main', 'battery');
  await recordSyncTombstone('charger_serial', 'DUP-KEY', 'main', 'charger');
  await recordSyncTombstone('vehicle_serial', 'VEH-1', 'main', 'vehicle');
  await recordSyncTombstone('chassis_serial', 'CH-1', 'factory', 'chassis');
  await recordSyncTombstone('motor_serial', 'MO-1', 'factory', 'motor');
  await recordSyncTombstone('controller_serial', 'CT-1', 'factory', 'controller');
  await recordSyncTombstone('transfer', 'TRF-1', 'branch2', 'battery');

  // Force identical deleted_at timestamps to prove unique BIGSERIAL `id` tie-breaking prevents drops
  const sameTs = '2026-12-10T12:00:00.555555Z';
  store.tombstones.forEach((t) => { t.deleted_at = sameTs; });

  const allFromQuery = await getSyncTombstonesSince('2026-12-10T11:00:00.000Z', [], ['battery', 'charger', 'vehicle', 'chassis', 'motor', 'controller']);
  assert.equal(allFromQuery.length, 7);

  // Main battery+charger user sees ONLY their 2 tombstones (both named DUP-KEY, differentiated by id!)
  const deltaMain = await getIncrementalSyncDelta({
    since: '2026-12-10T11:00:00.000Z',
    allowedBranchIds: ['main'],
    allowedCategories: ['battery', 'charger'],
    isMaster: false,
  });
  assert.deepEqual(
    deltaMain.tombstones.map((t) => t.entityType).sort(),
    ['charger_serial', 'serial']
  );

  // Factory user sees all 3 component tombstones
  const deltaFactory = await getIncrementalSyncDelta({
    since: '2026-12-10T11:00:00.000Z',
    allowedBranchIds: ['factory'],
    allowedCategories: ['chassis', 'motor', 'controller'],
    isMaster: false,
  });
  assert.deepEqual(
    deltaFactory.tombstones.map((t) => t.entityType).sort(),
    ['chassis_serial', 'controller_serial', 'motor_serial']
  );
});

test('8. REAL getRecordsPage + getSerialsPage return DB-paginated slices with full-dataset aggregates', async () => {
  const store = buildLargeDataset();
  __setDbAdaptersForTesting({
    pgPool: createMockPgPool(store),
    isPostgresConnected: true,
  });

  const recPage = await getRecordsPage({
    allowedBranchIds: [],
    isMaster: true,
    page: 2,
    limit: 25,
  });
  assert.equal(Object.keys(recPage.data).length, 25);
  assert.equal(recPage.totalCount, 1000);
  assert.equal(recPage.pagination.totalPages, 40);
  assert.equal(recPage.pagination.hasMore, true);

  const serPage = await getSerialsPage({
    allowedBranchIds: [],
    isMaster: true,
    page: 3,
    limit: 50,
  });
  assert.equal(Object.keys(serPage.data).length, 50);
  assert.equal(serPage.totalCount, 2000);
  assert.equal(serPage.aggregates.totalAuthorizedSerials, 2000);
  assert.equal(serPage.aggregates.byStatus.dispatched, 667);
  assert.equal(serPage.aggregates.byStatus.in_stock, 1333);
});

test('9. Diagnostics accurately record streaming byte estimates, retries, and volatile reset note', () => {
  resetBandwidthDiagnostics();
  recordHttpResponse({
    method: 'GET',
    path: '/api/records',
    rawBytes: 10000,
    wireBytes: 2500,
    gzipped: true,
    statusCode: 200,
  });
  recordCloudinaryUploadAttempt(false);
  recordCloudinaryUploadAttempt(true);
  recordGeminiOcrRequest(42000);
  recordGeminiOcrRetry();
  recordGeminiOcrError();

  const snap = getBandwidthDiagnostics();
  assert.equal(snap.http.totalRequests, 1);
  assert.equal(snap.http.estimatedBytesSaved, 7500);
  assert.equal(snap.http.gzipResponses, 1);
  assert.equal(snap.external.cloudinaryUploadAttempts, 2);
  assert.equal(snap.external.cloudinaryUploadRetries, 1);
  assert.equal(snap.external.geminiOcrRequests, 1);
  assert.equal(snap.external.geminiOcrRetries, 1);
  assert.equal(snap.external.geminiOcrErrors, 1);
  assert.match(snap.persistenceNote, /reset/i);
});
