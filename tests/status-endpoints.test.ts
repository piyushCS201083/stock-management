import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { createRateLimiter } from '../server/security.ts';
import {
  registerStatusRoutes,
  sanitizeAdminDbStatusPayload,
  sanitizeDbErrorMessage,
  type RawDbStatus,
} from '../server/statusEndpoints.ts';

const SENSITIVE_SUBSTRINGS = [
  'postgresql://',
  'postgres://',
  'secret-password',
  'service-role-secret-key',
  'db.example.supabase.co',
  'anaibpuhnxlwfeypprlb',
  '/app/applet/data',
  'res.cloudinary.com',
  'my-cloud-name',
  'backup-folder',
  'DATABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
  'stack trace',
  'at Object.<anonymous>',
];

function createSensitiveRawDbStatus(overrides: Partial<RawDbStatus> = {}): RawDbStatus {
  return {
    engine: 'Supabase Connected (PostgreSQL Direct)',
    connectionState: 'supabase_connected',
    status: 'connected',
    storage: 'postgresql',
    postgresConnected: true,
    remoteConfigured: true,
    remoteRequired: true,
    remoteConnected: true,
    ephemeralStorageWarning: false,
    hasPostgresUrl: true,
    supabaseConfigured: true,
    supabaseReady: true,
    supabaseNeedsSchema: false,
    supabaseNeedsServiceKey: false,
    supabaseUsingSecretKey: true,
    supabaseJwksConfigured: true,
    supabaseLastError:
      'Error: connect ECONNREFUSED postgresql://admin:secret-password@db.example.supabase.co:5432/postgres\n at Object.<anonymous> (server/db.ts:123)',
    remoteError:
      'postgresql://admin:secret-password@db.example.supabase.co:5432/postgres failed with token service-role-secret-key',
    lastVerifiedAt: '2026-12-27T08:00:00.000Z',
    supabaseProjectRef: 'anaibpuhnxlwfeypprlb',
    storageLocation: '/app/applet/data/.runtime-db-cache.json',
    resetEpoch: 'epoch-2026-12-27',
    resetDateIST: '27-12-2026',
    cloudinary: {
      configured: true,
      cloudName: 'my-cloud-name',
      folder: 'backup-folder',
      lastBackupUrl: 'https://res.cloudinary.com/my-cloud-name/raw/upload/backup.json',
      lastExcelUrl: 'https://res.cloudinary.com/my-cloud-name/raw/upload/stock.xlsx',
      lastSerialExcelUrl: 'https://res.cloudinary.com/my-cloud-name/raw/upload/serials.xlsx',
      lastError: 'token service-role-secret-key expired',
    },
    ...overrides,
  };
}

function assertNoSensitiveLeak(rawJsonText: string) {
  for (const needle of SENSITIVE_SUBSTRINGS) {
    assert.equal(
      rawJsonText.includes(needle),
      false,
      `Response unexpectedly leaked sensitive text: ${needle}`
    );
  }
}

async function startTestServer(options?: {
  pingFn?: (force?: boolean) => Promise<RawDbStatus>;
  getStatusFn?: () => RawDbStatus;
  forceLimit?: number;
}) {
  const app = express();
  const ADMIN_TOKEN = 'valid-admin-test-token';
  const BRANCH_TOKEN = 'valid-branch-test-token';
  let pingCalls: Array<{ force: boolean }> = [];

  const requireAdmin: express.RequestHandler = (req, res, next) => {
    const auth = req.headers.authorization || '';
    if (auth === `Bearer ${ADMIN_TOKEN}`) {
      return next();
    }
    return res.status(401).json({ success: false, error: 'Admin authentication required' });
  };

  const requireBranchAccess: express.RequestHandler = (req, res, next) => {
    const auth = req.headers.authorization || '';
    if (auth === `Bearer ${BRANCH_TOKEN}` || auth === `Bearer ${ADMIN_TOKEN}`) {
      return next();
    }
    return res.status(401).json({
      success: false,
      branchAuthRequired: true,
      error: 'Branch or master login required',
    });
  };

  const forceLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: options?.forceLimit ?? 2,
    keyPrefix: 'test_db_status_force',
    message: 'Too many forced database status checks.',
  });

  const pingRemoteDb = async (force = false) => {
    pingCalls.push({ force });
    if (options?.pingFn) {
      return options.pingFn(force);
    }
    return createSensitiveRawDbStatus();
  };

  const getDbStatus = () => {
    if (options?.getStatusFn) return options.getStatusFn();
    return createSensitiveRawDbStatus();
  };

  registerStatusRoutes(app, {
    requireAdmin,
    requireBranchAccess,
    pingRemoteDb,
    getDbStatus,
    forcePingRateLimiter: forceLimiter,
    logger: { error: () => {} },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    ADMIN_TOKEN,
    BRANCH_TOKEN,
    getPingCalls: () => pingCalls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('P0-6-1: Public /api/health returns minimal safe status, ignores ?force=1, and exposes zero DB/infra details', async () => {
  const srv = await startTestServer();
  try {
    const res = await fetch(`${srv.baseUrl}/api/health?force=1`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const text = await res.text();
    assertNoSensitiveLeak(text);
    const body = JSON.parse(text);
    assert.deepEqual(Object.keys(body).sort(), ['healthy', 'service', 'status', 'timestamp']);
    assert.equal(body.status, 'ok');
    assert.equal(body.healthy, true);
    assert.equal(body.service, 'stock-management-api');
    assert.equal(Number.isFinite(Date.parse(body.timestamp)), true);
    assert.equal(srv.getPingCalls().length, 0, 'public /api/health must not trigger forced DB pings');
  } finally {
    await srv.close();
  }
});

test('P0-6-2: /api/db/status rejects missing, invalid, and branch-level authentication with HTTP 401', async () => {
  const srv = await startTestServer();
  try {
    // Missing auth
    const noAuthRes = await fetch(`${srv.baseUrl}/api/db/status`);
    assert.equal(noAuthRes.status, 401);
    assertNoSensitiveLeak(await noAuthRes.text());

    // Invalid auth
    const invalidRes = await fetch(`${srv.baseUrl}/api/db/status`, {
      headers: { Authorization: 'Bearer not-a-real-token' },
    });
    assert.equal(invalidRes.status, 401);
    assertNoSensitiveLeak(await invalidRes.text());

    // Branch-level auth MUST NOT access admin DB status
    const branchRes = await fetch(`${srv.baseUrl}/api/db/status`, {
      headers: { Authorization: `Bearer ${srv.BRANCH_TOKEN}` },
    });
    assert.equal(branchRes.status, 401);
    assertNoSensitiveLeak(await branchRes.text());

    assert.equal(srv.getPingCalls().length, 0, 'unauthorized requests must not hit database ping');
  } finally {
    await srv.close();
  }
});

test('P0-6-3: /api/db/status with valid admin auth returns only safe fields and redacts secrets/URLs/paths/cloudinary', async () => {
  const srv = await startTestServer();
  try {
    const res = await fetch(`${srv.baseUrl}/api/db/status`, {
      headers: { Authorization: `Bearer ${srv.ADMIN_TOKEN}` },
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assertNoSensitiveLeak(text);
    const body = JSON.parse(text);

    assert.equal(body.success, true);
    assert.equal(body.status, 'connected');
    assert.equal(body.connectionState, 'supabase_connected');
    assert.equal(body.storage, 'postgresql');
    assert.equal(body.postgresConnected, true);
    assert.equal(body.remoteConnected, true);
    assert.equal(body.error, 'Database connection unavailable');

    // Sensitive keys must never be present even for admins
    for (const forbidden of [
      'storageLocation',
      'supabaseProjectRef',
      'supabaseUsingSecretKey',
      'supabaseJwksConfigured',
      'hasPostgresUrl',
      'cloudinary',
      'supabaseLastError',
      'remoteError',
      'engine',
    ]) {
      assert.equal(forbidden in body, false, `Forbidden field "${forbidden}" leaked in /api/db/status`);
    }
  } finally {
    await srv.close();
  }
});

test('P0-6-4: /api/db/status handles database connection failures and unexpected exceptions safely with HTTP 503', async () => {
  const disconnectedSrv = await startTestServer({
    pingFn: async () =>
      createSensitiveRawDbStatus({
        connectionState: 'disconnected',
        status: 'disconnected',
        postgresConnected: false,
        remoteConnected: false,
        supabaseReady: false,
        remoteError:
          'FATAL: password authentication failed for user "postgres" at postgresql://postgres:secret-password@db.example.supabase.co:5432/postgres',
      }),
  });
  try {
    const res = await fetch(`${disconnectedSrv.baseUrl}/api/db/status`, {
      headers: { Authorization: `Bearer ${disconnectedSrv.ADMIN_TOKEN}` },
    });
    assert.equal(res.status, 503);
    const text = await res.text();
    assertNoSensitiveLeak(text);
    const body = JSON.parse(text);
    assert.equal(body.success, false);
    assert.equal(body.connectionState, 'disconnected');
    assert.equal(body.error, 'Database authentication or permission error');
  } finally {
    await disconnectedSrv.close();
  }

  const throwingSrv = await startTestServer({
    pingFn: async () => {
      throw new Error(
        'Unexpected failure for DATABASE_URL=postgresql://u:secret-password@db.example.supabase.co/db stack trace at Object.<anonymous>'
      );
    },
  });
  try {
    const res = await fetch(`${throwingSrv.baseUrl}/api/db/status`, {
      headers: { Authorization: `Bearer ${throwingSrv.ADMIN_TOKEN}` },
    });
    assert.equal(res.status, 503);
    const text = await res.text();
    assertNoSensitiveLeak(text);
    const body = JSON.parse(text);
    assert.equal(body.success, false);
    assert.equal(body.connectionState, 'disconnected');
    assert.equal(body.error, 'Database connection unavailable');
  } finally {
    await throwingSrv.close();
  }
});

test('P0-6-5: /api/db/status?force=1 enforces rate limiting with HTTP 429 and Retry-After', async () => {
  const srv = await startTestServer({ forceLimit: 2 });
  try {
    const headers = { Authorization: `Bearer ${srv.ADMIN_TOKEN}` };
    const r1 = await fetch(`${srv.baseUrl}/api/db/status?force=1`, { headers });
    const r2 = await fetch(`${srv.baseUrl}/api/db/status?force=1`, { headers });
    const r3 = await fetch(`${srv.baseUrl}/api/db/status?force=1`, { headers });
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 429);
    assert.ok(r3.headers.get('retry-after'));
  } finally {
    await srv.close();
  }
});

test('P0-6-6: /api/sync/status requires branch auth and returns minimal sync state without error/infra leaks', async () => {
  const srv = await startTestServer();
  try {
    const unauth = await fetch(`${srv.baseUrl}/api/sync/status`);
    assert.equal(unauth.status, 401);

    const auth = await fetch(`${srv.baseUrl}/api/sync/status`, {
      headers: { Authorization: `Bearer ${srv.BRANCH_TOKEN}` },
    });
    assert.equal(auth.status, 200);
    const text = await auth.text();
    assertNoSensitiveLeak(text);
    const body = JSON.parse(text);
    assert.equal(body.success, true);
    assert.equal(body.connectionState, 'supabase_connected');
    assert.equal(body.resetEpoch, 'epoch-2026-12-27');
    assert.equal(body.resetDateIST, '27-12-2026');
    assert.equal('error' in body, false);
    assert.equal('cloudinary' in body, false);
    assert.equal('storageLocation' in body, false);
    assert.equal('supabaseProjectRef' in body, false);
  } finally {
    await srv.close();
  }
});

test('P0-6-7: sanitizeDbErrorMessage and sanitizeAdminDbStatusPayload redact realistic secret/error formats', () => {
  assert.equal(
    sanitizeDbErrorMessage('password authentication failed for postgres://u:pw@host:5432/db'),
    'Database authentication or permission error'
  );
  assert.equal(
    sanitizeDbErrorMessage('relation "sync_tombstones" does not exist (42P01)'),
    'Database schema setup required'
  );
  assert.equal(
    sanitizeDbErrorMessage('ETIMEDOUT querying db.example.supabase.co'),
    'Database connection timed out'
  );
  assert.equal(
    sanitizeDbErrorMessage('self-signed certificate in certificate chain'),
    'Database TLS verification failed'
  );
  assert.equal(
    sanitizeDbErrorMessage('getaddrinfo ENOTFOUND db.internal.local'),
    'Database connection unreachable'
  );
  assert.equal(
    sanitizeDbErrorMessage('SUPABASE_SERVICE_ROLE_KEY is unset'),
    'Database configuration incomplete'
  );
  assert.equal(
    sanitizeDbErrorMessage('something weird with /app/applet/secret.json'),
    'Database connection unavailable'
  );
  assert.equal(
    sanitizeDbErrorMessage({ code: 'PGRST205', message: 'Could not find table in schema cache' }),
    'Database schema setup required'
  );
  assert.equal(
    sanitizeDbErrorMessage({ code: '42883', message: 'function does not exist' }),
    'Database migration required (missing RPC function)'
  );
  assert.equal(
    sanitizeDbErrorMessage({ code: '42703', message: 'column metadata does not exist' }),
    'Database migration required (missing column)'
  );
  assert.equal(
    sanitizeDbErrorMessage({ code: '23514', message: 'violates check constraint' }),
    'Database check constraint rejected the update'
  );
  assert.equal(
    sanitizeDbErrorMessage({ code: '40001', message: 'could not serialize access' }),
    'Database write conflict or lock timeout — please retry'
  );
  assert.equal(
    sanitizeDbErrorMessage({ code: 'XX999', message: 'internal detail /secret/path' }),
    'Database error (XX999)'
  );
  assert.equal(sanitizeDbErrorMessage(''), undefined);

  const sanitized = sanitizeAdminDbStatusPayload(createSensitiveRawDbStatus());
  assertNoSensitiveLeak(JSON.stringify(sanitized));
});

test('P0-6-8: package.json npm test runs all four existing suites plus status-endpoints suite', () => {
  const pkgPath = path.resolve(process.cwd(), 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
  const testScript = String(pkg?.scripts?.test || '');
  for (const suite of [
    'tests/production-audit.test.ts',
    'tests/security-phase1.test.ts',
    'tests/charger-box.test.ts',
    'tests/v13-concurrency-sync.test.ts',
    'tests/status-endpoints.test.ts',
  ]) {
    assert.ok(testScript.includes(suite), `npm test script missing suite: ${suite}`);
  }
});
