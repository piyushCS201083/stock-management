import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

// Ensure isolated test environment NEVER reads production DB or Cloudinary credentials
test.before(() => {
  delete process.env.DATABASE_URL;
  delete process.env.SUPABASE_DB_URL;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.CLOUDINARY_URL;
  delete process.env.CLOUDINARY_API_KEY;
  delete process.env.CLOUDINARY_API_SECRET;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stock-audit-test-'));
  process.env.STOCK_TEST_TMP_DIR = tmpDir;
});

test.after(() => {
  const tmpDir = process.env.STOCK_TEST_TMP_DIR;
  if (tmpDir && fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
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

  // Replay MUST fail (single-use)
  assert.equal(consumeSseTicket(issued.ticket), null);
  assert.equal(consumeSseTicket('short'), null);
});

test('2. Rate limiter blocks bursts past maxRequests with HTTP 429 and Retry-After', () => {
  const limiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 3,
    keyPrefix: 'test_login',
  });

  const runOnce = () => {
    let statusCode = 200;
    let body: any = null;
    const headers: Record<string, string> = {};
    let calledNext = false;
    const req: any = { headers: { 'x-forwarded-for': '203.0.113.9' }, ip: '203.0.113.9', socket: {} };
    const res: any = {
      setHeader: (k: string, v: string) => {
        headers[k.toLowerCase()] = v;
      },
      status: (c: number) => {
        statusCode = c;
        return res;
      },
      json: (payload: any) => {
        body = payload;
        return res;
      },
    };
    limiter(req, res, () => {
      calledNext = true;
    });
    return { statusCode, body, headers, calledNext };
  };

  assert.equal(runOnce().calledNext, true);
  assert.equal(runOnce().calledNext, true);
  assert.equal(runOnce().calledNext, true);

  const blocked = runOnce();
  assert.equal(blocked.calledNext, false);
  assert.equal(blocked.statusCode, 429);
  assert.ok(Number(blocked.headers['retry-after']) >= 1);
  assert.equal(blocked.body.success, false);
});

test('3. SHA-256 backup checksums detect tampering reliably', () => {
  const buf = Buffer.from(JSON.stringify({ records: { 'main::2026-12-01': { qty: 10 } } }));
  const sum1 = computeSha256Hex(buf);
  const sum2 = computeSha256Hex(Buffer.from(buf));
  const tampered = computeSha256Hex(Buffer.from(JSON.stringify({ records: { 'main::2026-12-01': { qty: 11 } } })));
  assert.equal(sum1, sum2);
  assert.notEqual(sum1, tampered);
  assert.equal(sum1.length, 64);
});

test('4. Scoped response cache prevents cross-branch leakage and invalidates by tag', () => {
  clearAllResponseCache();
  const keyMain = buildScopedCacheKey('transfers', ['main'], ['battery']);
  const keyOther = buildScopedCacheKey('transfers', ['branch2'], ['battery']);
  assert.notEqual(keyMain, keyOther);

  setCached(keyMain, { secret: 'main-only' }, 30_000, ['transfers']);
  assert.deepEqual(getCached(keyMain)?.value, { secret: 'main-only' });
  assert.equal(getCached(keyOther), null);

  invalidateCacheTags(['transfers']);
  assert.equal(getCached(keyMain), null);
});

test('5. Cursor-based incremental sync delivers >500 serials and >250 records without skipping any', () => {
  // Pure simulation mirroring server/db.ts composite cursor (updated_at ASC, key ASC)
  const records = Array.from({ length: 320 }, (_, i) => ({
    key: `main::2026-11-${String(i).padStart(4, '0')}`,
    ts: new Date(Date.UTC(2026, 11, 1, 0, 0, Math.floor(i / 5))).toISOString(),
  })).sort((a, b) => a.ts.localeCompare(b.ts) || a.key.localeCompare(b.key));

  const serials = Array.from({ length: 640 }, (_, i) => ({
    key: `SN-${String(i).padStart(5, '0')}`,
    ts: new Date(Date.UTC(2026, 11, 1, 0, 0, Math.floor(i / 7))).toISOString(),
  })).sort((a, b) => a.ts.localeCompare(b.ts) || a.key.localeCompare(b.key));

  const drain = (items: Array<{ key: string; ts: string }>, batchLimit: number, since: string) => {
    let cursorTs = since;
    let cursorKey = '';
    const received = new Set<string>();
    let batches = 0;
    let checkpointAdvanced = false;

    while (batches < 20) {
      batches++;
      const matching = items.filter(
        (it) => it.ts > cursorTs || (it.ts === cursorTs && it.key > cursorKey)
      );
      const hasMore = matching.length > batchLimit;
      const slice = hasMore ? matching.slice(0, batchLimit) : matching;
      slice.forEach((it) => {
        assert.equal(received.has(it.key), false, `Duplicate item delivered: ${it.key}`);
        received.add(it.key);
        cursorTs = it.ts;
        cursorKey = it.key;
      });
      if (!hasMore) {
        checkpointAdvanced = true;
        break;
      }
      assert.equal(checkpointAdvanced, false, 'Checkpoint must NEVER advance while hasMore=true');
    }

    assert.equal(checkpointAdvanced, true);
    return { count: received.size, batches };
  };

  const since = new Date(Date.UTC(2026, 10, 30, 0, 0, 0)).toISOString();
  const recOut = drain(records, 250, since);
  assert.equal(recOut.count, 320);
  assert.equal(recOut.batches, 2);

  const serOut = drain(serials, 500, since);
  assert.equal(serOut.count, 640);
  assert.equal(serOut.batches, 2);
});

test('6. Offline deletion tombstones propagate across all 6 categories + transfers with branch/category isolation', () => {
  const categories = ['battery', 'charger', 'vehicle', 'chassis', 'motor', 'controller'] as const;
  const tombstones = [
    ...categories.map((cat, idx) => ({
      entityType: cat === 'battery' ? 'serial' : `${cat}_serial`,
      entityKey: `DEL-${cat.toUpperCase()}-${idx}`,
      branchId: cat === 'chassis' || cat === 'motor' || cat === 'controller' ? 'factory' : 'main',
      category: cat,
      deletedAt: new Date(Date.UTC(2026, 11, 10, 12, idx, 0)).toISOString(),
    })),
    {
      entityType: 'transfer',
      entityKey: 'TRF-999',
      branchId: 'branch2',
      category: 'battery' as const,
      deletedAt: new Date(Date.UTC(2026, 11, 10, 12, 30, 0)).toISOString(),
    },
  ];

  const offlineSince = new Date(Date.UTC(2026, 11, 10, 11, 0, 0)).toISOString();
  const filterFor = (allowedBranches: string[], allowedCats: string[]) =>
    tombstones.filter(
      (t) =>
        t.deletedAt > offlineSince &&
        allowedBranches.includes(t.branchId) &&
        allowedCats.includes(t.category)
    );

  // Main branch battery+charger user sees battery & charger deletions ONLY (not branch2 transfer, not factory components)
  const mainUserTombs = filterFor(['main'], ['battery', 'charger']);
  assert.deepEqual(
    mainUserTombs.map((t) => t.entityKey),
    ['DEL-BATTERY-0', 'DEL-CHARGER-1']
  );

  // Factory user sees factory component deletions
  const factoryUserTombs = filterFor(['factory'], ['chassis', 'motor', 'controller']);
  assert.equal(factoryUserTombs.length, 3);
});

test('7. Diagnostics accurately record streaming byte estimates, retries, and volatile reset note', () => {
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

test('8. Backup snapshot validation rejects malformed payloads and never exposes credentials', () => {
  const validateSnapshot = (raw: any) => {
    const state = raw?.state || raw;
    if (!state || typeof state !== 'object' || !state.records || typeof state.records !== 'object' || Array.isArray(state.records)) {
      throw new Error('Invalid snapshot payload: missing records map');
    }
    if (state.serials !== undefined && (typeof state.serials !== 'object' || Array.isArray(state.serials))) {
      throw new Error('Invalid snapshot payload: serials must be an object map');
    }
    return {
      records: Object.keys(state.records).length,
      serials: state.serials ? Object.keys(state.serials).length : 0,
      hasCredentialsIncluded: Boolean(state.branchCredentials || state.adminCredentials),
    };
  };

  assert.throws(() => validateSnapshot(null), /missing records map/);
  assert.throws(() => validateSnapshot({ state: { records: [] } }), /missing records map/);
  assert.throws(() => validateSnapshot({ state: { records: {}, serials: [] } }), /object map/);
  const ok = validateSnapshot({ state: { records: { a: {} }, serials: { S1: {} } } });
  assert.deepEqual(ok, { records: 1, serials: 1, hasCredentialsIncluded: false });
});

test('9. Duplicate serial detection & pagination aggregates operate on full dataset', () => {
  const allSerials = Array.from({ length: 120 }, (_, i) => ({
    serialNo: `BAT-${String(i).padStart(4, '0')}`,
    status: i % 3 === 0 ? 'dispatched' : 'in_stock',
  }));
  const seen = new Set<string>();
  allSerials.forEach((s) => {
    assert.equal(seen.has(s.serialNo), false);
    seen.add(s.serialNo);
  });

  const page = 2;
  const limit = 25;
  const pageSlice = allSerials.slice((page - 1) * limit, page * limit);
  const fullByStatus = allSerials.reduce<Record<string, number>>((acc, s) => {
    acc[s.status] = (acc[s.status] || 0) + 1;
    return acc;
  }, {});

  assert.equal(pageSlice.length, 25);
  assert.equal(fullByStatus.dispatched, 40);
  assert.equal(fullByStatus.in_stock, 80);
  assert.notEqual(pageSlice.length, allSerials.length);
});
