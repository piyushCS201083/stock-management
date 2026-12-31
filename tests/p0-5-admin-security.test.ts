import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import {
  MIN_ADMIN_PASSWORD_LENGTH,
  AuthStoreUnavailableError,
  ConcurrentWriteConflictError,
  claimFirstRunAdminPassword,
  verifyAdminPassword,
  changeClaimedAdminPassword,
  revokeAdminTokenPersistent,
  isAdminTokenRevokedPersistent,
  consumePersistentRateLimit,
  hashTokenJti,
  restoreFullDatabaseSnapshot,
  factoryResetAllData,
  verifyBranchLoginPassword,
  __setDbAdaptersForTesting,
  __setLocalDataFileForTesting,
} from '../server/db.ts';
import {
  createAdminAuthService,
  ADMIN_CLAIM_RATE_LIMIT_MAX,
  type AdminTokenClaims,
} from '../server/adminAuth.ts';
import {
  createRateLimiter,
  resolveTrustedClientIp,
} from '../server/security.ts';

function makeTempDbFile(name: string): { dir: string; filePath: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `volmo-p05-${name}-`));
  const filePath = path.join(dir, 'database.json');
  const seed = {
    records: {},
    columns: [],
    teamMembers: [],
    serials: {},
    logs: [],
  };
  fs.writeFileSync(filePath, JSON.stringify(seed, null, 2), 'utf-8');
  return {
    dir,
    filePath,
    cleanup: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    },
  };
}

/**
 * Mounts the ACTUAL production admin auth module (`server/adminAuth.ts`)
 * without starting Vite or binding port 3000.
 * Zero auth logic, token verification, middleware, or rate limiting is duplicated here.
 */
function buildProductionAuthApp(
  secret: string,
  overrides?: Parameters<typeof createAdminAuthService>[0]
) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());

  const adminAuth = createAdminAuthService({
    ensureDbReadyFn: async () => {},
    getSessionSigningSecretsFn: async () => ({ adminSecret: secret, branchSecret: secret }),
    logAuditFn: async () => {},
    ...overrides,
  });

  const loginLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxRequests: 25,
    keyPrefix: 'login_test',
    message: 'Too many login attempts.',
  });

  adminAuth.registerRoutes(app, loginLimiter);

  // Representative protected admin endpoint using the real production requireAdmin middleware
  app.get('/api/admin/analytics', adminAuth.requireAdmin, (_req, res) => {
    res.json({ success: true, data: { ok: true } });
  });
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  return { app, adminAuth };
}

async function withServer(app: express.Express, fn: (baseUrl: string) => Promise<void>) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function resetTestEnv() {
  __setDbAdaptersForTesting({
    pgPool: null,
    supabaseClient: null,
    isPostgresConnected: false,
    isSupabaseReady: false,
  });
  __setLocalDataFileForTesting(null);
}

test('P0-5.1 [LOCAL JSON / REAL AUTH ROUTES]: Valid admin token accepted, revoked token returns 401, persists across restart & multi-instance, never stores plaintext token', async () => {
  const tmp = makeTempDbFile('revoke-local');
  const origPasscode = process.env.ADMIN_PASSCODE;
  delete process.env.ADMIN_PASSCODE;
  __setLocalDataFileForTesting(tmp.filePath);
  const secret = crypto.randomBytes(32).toString('hex');

  try {
    const { app: appA } = buildProductionAuthApp(secret);
    await withServer(appA, async (urlA) => {
      // Claim password via real production POST /api/admin/claim
      const claimRes = await fetch(`${urlA}/api/admin/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'ValidPassword123!' }),
      });
      assert.equal(claimRes.status, 200);
      const claimBody = (await claimRes.json()) as any;
      assert.equal(claimBody.success, true);
      const tokenA = claimBody.token as string;
      const decoded = JSON.parse(
        Buffer.from(tokenA.split('.')[0], 'base64url').toString('utf-8')
      ) as AdminTokenClaims;

      // 1. Valid admin token accepted by real requireAdmin middleware
      const okRes = await fetch(`${urlA}/api/admin/analytics`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(okRes.status, 200);

      // Logout via real POST /api/admin/logout
      const logoutRes = await fetch(`${urlA}/api/admin/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(logoutRes.status, 200);

      // 2. Revoked token rejected with HTTP 401 on Instance A
      const afterA = await fetch(`${urlA}/api/admin/analytics`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(afterA.status, 401);

      // Disk stores ONLY SHA-256 hash of JTI, never plaintext token or raw JTI
      const rawDisk = fs.readFileSync(tmp.filePath, 'utf-8');
      assert.equal(rawDisk.includes(tokenA), false, 'plaintext token must not be stored');
      assert.equal(rawDisk.includes(decoded.jti), false, 'raw jti must not be stored');
      const parsedDisk = JSON.parse(rawDisk);
      assert.ok(parsedDisk.revokedAdminTokens?.[hashTokenJti(decoded.jti)]);

      // Simulate restart / independent Instance B reading the same persistent file
      const { app: appB } = buildProductionAuthApp(secret);
      await withServer(appB, async (urlB) => {
        const afterB = await fetch(`${urlB}/api/admin/analytics`, {
          headers: { Authorization: `Bearer ${tokenA}` },
        });
        assert.equal(afterB.status, 401);
        const statusB = (await (
          await fetch(`${urlB}/api/admin/status`, {
            headers: { Authorization: `Bearer ${tokenA}` },
          })
        ).json()) as any;
        assert.equal(statusB.authenticated, false);
      });
    });
  } finally {
    if (origPasscode !== undefined) process.env.ADMIN_PASSCODE = origPasscode;
    resetTestEnv();
    tmp.cleanup();
  }
});

test('P0-5.1 [SIMULATED PG / REAL AUTH ROUTES]: Revocation store failure fails closed with HTTP 503', async () => {
  const revoked = new Map<string, { expiresAt: string; reason: string }>();
  const origPasscode = process.env.ADMIN_PASSCODE;
  delete process.env.ADMIN_PASSCODE;
  let shouldFail = false;

  const mockPool = {
    query: async (sql: string, params: any[] = []) => {
      if (shouldFail) throw new Error('Simulated PostgreSQL connection drop');
      if (sql.includes('INSERT INTO public.admin_revoked_tokens')) {
        revoked.set(params[0], { expiresAt: params[1], reason: params[2] });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('DELETE FROM public.admin_revoked_tokens')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('SELECT 1 FROM public.admin_revoked_tokens')) {
        const row = revoked.get(params[0]);
        if (row && Date.parse(row.expiresAt) > Date.now()) {
          return { rows: [{ '?column?': 1 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  __setDbAdaptersForTesting({ pgPool: mockPool, isPostgresConnected: true, isSupabaseReady: false });
  const secret = crypto.randomBytes(32).toString('hex');

  try {
    const { app, adminAuth } = buildProductionAuthApp(secret);
    const { token, exp } = await adminAuth.createAdminToken('Env Admin', 'env', 0);
    const claims = JSON.parse(
      Buffer.from(token.split('.')[0], 'base64url').toString('utf-8')
    ) as AdminTokenClaims;

    await withServer(app, async (url) => {
      // Valid before revocation
      assert.equal(
        (await fetch(`${url}/api/admin/analytics`, { headers: { Authorization: `Bearer ${token}` } })).status,
        200
      );

      // Revoke persistently
      await revokeAdminTokenPersistent(claims.jti, exp, 'logout');
      assert.equal(revoked.has(claims.jti), false, 'raw jti must not be stored in PG');
      assert.equal(revoked.has(token), false, 'plaintext token must not be stored in PG');
      assert.equal(revoked.has(hashTokenJti(claims.jti)), true);
      assert.equal(
        (await fetch(`${url}/api/admin/analytics`, { headers: { Authorization: `Bearer ${token}` } })).status,
        401
      );

      // 3. Persistent revocation-store failure MUST produce HTTP 503 on both protected routes & /api/admin/status
      shouldFail = true;
      await assert.rejects(() => isAdminTokenRevokedPersistent(claims.jti), AuthStoreUnavailableError);
      assert.equal(
        (await fetch(`${url}/api/admin/analytics`, { headers: { Authorization: `Bearer ${token}` } })).status,
        503
      );
      const stRes = await fetch(`${url}/api/admin/status`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(stRes.status, 503);
      assert.equal(((await stRes.json()) as any).authenticated, false);
    });
  } finally {
    if (origPasscode !== undefined) process.env.ADMIN_PASSCODE = origPasscode;
    resetTestEnv();
  }
});

test('P0-5.2 [SIMULATED SUPABASE RPC / REAL AUTH ROUTES]: Password change invalidates ALL old sessions, fresh login works, old token stays 401, maintenance lock returns 409', async () => {
  const origPasscode = process.env.ADMIN_PASSCODE;
  delete process.env.ADMIN_PASSCODE;
  const revoked = new Map<string, string>();
  const buckets = new Map<string, { count: number; resetAt: number }>();
  const salt = '0123456789abcdef0123456789abcdef';
  let adminCreds: any = {
    passwordHash: crypto.scryptSync('OldStrongPwd123!', salt, 64).toString('hex'),
    salt,
    adminLabel: 'Owner',
    claimedAt: new Date().toISOString(),
    sessionVersion: 1,
    sessionsInvalidatedAt: 0,
  };
  let simulateMaintenanceLock = false;
  const rpcCalls: string[] = [];

  const mockSupabase = {
    from: (table: string) => ({
      select: () => ({
        eq: (_col: string, val: string) => ({
          maybeSingle: async () => {
            if (table === 'battery_metadata' && val === 'admin_credentials') {
              return { data: { data: adminCreds }, error: null };
            }
            return { data: null, error: null };
          },
        }),
      }),
    }),
    rpc: async (name: string, args: any) => {
      rpcCalls.push(name);
      if (name === 'rpc_revoke_admin_token') {
        assert.match(args.p_jti_hash, /^[0-9a-f]{64}$/);
        revoked.set(args.p_jti_hash, args.p_expires_at);
        return { data: { ok: true }, error: null };
      }
      if (name === 'rpc_check_admin_token_revoked') {
        const exp = revoked.get(args.p_jti_hash);
        return { data: { ok: true, revoked: Boolean(exp && Date.parse(exp) > Date.now()) }, error: null };
      }
      if (name === 'rpc_change_admin_password_and_revoke') {
        if (simulateMaintenanceLock) {
          return {
            data: null,
            error: {
              code: '40001',
              details: 'MAINTENANCE_LOCK_ACTIVE',
              message: 'Maintenance operation (factory reset or backup restore) is currently in progress.',
            },
          };
        }
        if (adminCreds.passwordHash !== args.p_expected_hash) {
          return { data: null, error: { code: '40001', details: 'CONFLICT_STALE_DATA', message: 'stale' } };
        }
        const nextVersion = Number(adminCreds.sessionVersion || 1) + 1;
        const nowMs = Date.now();
        adminCreds = {
          ...args.p_new_creds,
          sessionVersion: nextVersion,
          sessionsInvalidatedAt: nowMs,
        };
        if (args.p_caller_jti_hash) {
          revoked.set(args.p_caller_jti_hash, args.p_caller_expires_at);
        }
        return { data: { ok: true, sessionVersion: nextVersion, sessionsInvalidatedAt: nowMs }, error: null };
      }
      if (name === 'rpc_check_rate_limit') {
        const now = Date.now();
        let b = buckets.get(args.p_bucket_key);
        if (!b || b.resetAt <= now) {
          b = { count: 1, resetAt: now + Number(args.p_window_ms) };
        } else {
          b = { count: b.count + 1, resetAt: b.resetAt };
        }
        buckets.set(args.p_bucket_key, b);
        return {
          data: {
            ok: true,
            allowed: b.count <= Number(args.p_max_requests),
            count: b.count,
            retryAfterSeconds: Math.max(1, Math.ceil((b.resetAt - now) / 1000)),
            resetAt: new Date(b.resetAt).toISOString(),
          },
          error: null,
        };
      }
      return { data: null, error: { message: `Unexpected RPC ${name}` } };
    },
  };

  __setDbAdaptersForTesting({ pgPool: null, supabaseClient: mockSupabase, isPostgresConnected: false, isSupabaseReady: true });
  const secret = crypto.randomBytes(32).toString('hex');

  try {
    const { app, adminAuth } = buildProductionAuthApp(secret);
    const t1 = await adminAuth.createAdminToken('Owner', 'claimed', 1);
    const t2 = await adminAuth.createAdminToken('Owner', 'claimed', 1);

    await withServer(app, async (url) => {
      // Both tokens valid initially
      assert.equal((await fetch(`${url}/api/admin/analytics`, { headers: { Authorization: `Bearer ${t1.token}` } })).status, 200);
      assert.equal((await fetch(`${url}/api/admin/analytics`, { headers: { Authorization: `Bearer ${t2.token}` } })).status, 200);

      // Maintenance lock active -> password change rejected with HTTP 409
      simulateMaintenanceLock = true;
      const maintRes = await fetch(`${url}/api/admin/change-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t1.token}` },
        body: JSON.stringify({ currentPassword: 'OldStrongPwd123!', newPassword: 'NewStrongPwd456!' }),
      });
      assert.equal(maintRes.status, 409);
      simulateMaintenanceLock = false;

      // 4. Change password using real POST /api/admin/change-password with t1
      const chg = await fetch(`${url}/api/admin/change-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t1.token}` },
        body: JSON.stringify({ currentPassword: 'OldStrongPwd123!', newPassword: 'NewStrongPwd456!' }),
      });
      assert.equal(chg.status, 200);
      assert.equal(((await chg.json()) as any).reauthRequired, true);

      // BOTH old sessions (t1 and t2) immediately rejected with HTTP 401
      assert.equal((await fetch(`${url}/api/admin/analytics`, { headers: { Authorization: `Bearer ${t1.token}` } })).status, 401);
      assert.equal((await fetch(`${url}/api/admin/analytics`, { headers: { Authorization: `Bearer ${t2.token}` } })).status, 401);

      // Old password rejected on login
      assert.equal(
        (
          await fetch(`${url}/api/admin/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: 'OldStrongPwd123!' }),
          })
        ).status,
        401
      );

      // 5. Fresh authentication using the new password succeeds
      const loginNew = await fetch(`${url}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'NewStrongPwd456!' }),
      });
      assert.equal(loginNew.status, 200);
      const t3 = ((await loginNew.json()) as any).token as string;
      assert.equal((await fetch(`${url}/api/admin/analytics`, { headers: { Authorization: `Bearer ${t3}` } })).status, 200);

      // 6. Old tokens (t1 and t2) remain rejected with HTTP 401 even AFTER fresh login
      assert.equal((await fetch(`${url}/api/admin/analytics`, { headers: { Authorization: `Bearer ${t1.token}` } })).status, 401);
      assert.equal((await fetch(`${url}/api/admin/analytics`, { headers: { Authorization: `Bearer ${t2.token}` } })).status, 401);

      assert.ok(rpcCalls.includes('rpc_change_admin_password_and_revoke'));
      assert.ok(rpcCalls.includes('rpc_check_admin_token_revoked'));
    });
  } finally {
    if (origPasscode !== undefined) process.env.ADMIN_PASSCODE = origPasscode;
    resetTestEnv();
  }
});

test('Finding 1 [SIMULATED PG]: changeClaimedAdminPassword acquires Rank 0 shared system:maintenance BEFORE Rank 1 auth:admin_credentials, maps 55P03 to 409, and rolls back cleanly', async () => {
  const origPasscode = process.env.ADMIN_PASSCODE;
  delete process.env.ADMIN_PASSCODE;
  const oldSalt = 'abcdef0123456789abcdef0123456789';
  const oldHash = crypto.scryptSync('InitialPassword1!', oldSalt, 64).toString('hex');
  let committedCreds = {
    passwordHash: oldHash,
    salt: oldSalt,
    adminLabel: 'Owner',
    claimedAt: new Date().toISOString(),
    sessionVersion: 1,
    sessionsInvalidatedAt: 0,
  };
  let workingCreds: any = null;
  let txRolledBack = false;
  let failAtRevoke = false;
  let failMaintenanceLock55P03 = false;
  const lockOrder: string[] = [];

  const mockClient = {
    query: async (sql: string, params: any[] = []) => {
      if (sql === 'BEGIN') {
        lockOrder.length = 0;
        txRolledBack = false;
        workingCreds = { ...committedCreds };
        return { rows: [] };
      }
      if (sql.includes('pg_advisory_xact_lock_shared')) {
        if (failMaintenanceLock55P03) {
          const err: any = new Error('canceling statement due to lock timeout');
          err.code = '55P03';
          throw err;
        }
        lockOrder.push('rank0:system:maintenance:shared');
        return { rows: [] };
      }
      if (sql.includes('pg_advisory_xact_lock(')) {
        lockOrder.push('rank1:auth:admin_credentials');
        return { rows: [] };
      }
      if (sql.includes("FROM public.battery_metadata WHERE key = 'admin_credentials' FOR UPDATE")) {
        lockOrder.push('rank2:row:admin_credentials');
        return { rows: [{ data: workingCreds }] };
      }
      if (sql.includes('UPDATE public.battery_metadata')) {
        workingCreds = JSON.parse(params[0]);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO public.admin_revoked_tokens')) {
        if (failAtRevoke) throw new Error('Simulated mid-transaction revocation failure');
        return { rows: [], rowCount: 1 };
      }
      if (sql === 'ROLLBACK') {
        txRolledBack = true;
        workingCreds = null;
        return { rows: [] };
      }
      if (sql === 'COMMIT') {
        committedCreds = workingCreds;
        return { rows: [] };
      }
      return { rows: [] };
    },
    release: () => {},
  };

  const mockPool = {
    query: async (sql: string) => {
      if (sql.includes("SELECT data FROM battery_metadata WHERE key = 'admin_credentials'")) {
        return { rows: [{ data: committedCreds }] };
      }
      return { rows: [] };
    },
    connect: async () => mockClient,
  };

  __setDbAdaptersForTesting({ pgPool: mockPool, isPostgresConnected: true, isSupabaseReady: false });

  try {
    // 1. Mid-TX failure rolls back AND proves exact lock acquisition order
    failAtRevoke = true;
    await assert.rejects(
      () =>
        changeClaimedAdminPassword('InitialPassword1!', 'BrandNewPassword2!', {
          jti: '1234567890abcdef1234567890abcdef',
          exp: Date.now() + 60_000,
        }),
      AuthStoreUnavailableError
    );
    assert.deepEqual(lockOrder, [
      'rank0:system:maintenance:shared',
      'rank1:auth:admin_credentials',
      'rank2:row:admin_credentials',
    ]);
    assert.equal(txRolledBack, true);
    assert.equal(committedCreds.passwordHash, oldHash);
    assert.equal(committedCreds.sessionVersion, 1);

    // 2. Exclusive maintenance lock timeout (55P03) maps to ConcurrentWriteConflictError (HTTP 409)
    failAtRevoke = false;
    failMaintenanceLock55P03 = true;
    await assert.rejects(
      () => changeClaimedAdminPassword('InitialPassword1!', 'BrandNewPassword2!'),
      (err: any) => err instanceof ConcurrentWriteConflictError && err.statusCode === 409
    );
    assert.equal(txRolledBack, true);
    assert.equal(committedCreds.passwordHash, oldHash);
  } finally {
    if (origPasscode !== undefined) process.env.ADMIN_PASSCODE = origPasscode;
    resetTestEnv();
  }
});

test('P0-5.3 [LOCAL JSON / REAL AUTH ROUTES]: Real /api/admin/claim persistent rate limiter returns 429 + Retry-After, 503 when unavailable, and does not block unrelated admin routes', async () => {
  const tmp = makeTempDbFile('claim-ratelimit');
  const origPasscode = process.env.ADMIN_PASSCODE;
  delete process.env.ADMIN_PASSCODE;
  __setLocalDataFileForTesting(tmp.filePath);
  const secret = crypto.randomBytes(32).toString('hex');

  try {
    const { app: appA, adminAuth } = buildProductionAuthApp(secret);
    const { app: appB } = buildProductionAuthApp(secret);
    const validToken = (await adminAuth.createAdminToken('Env Admin', 'env', 0)).token;

    await withServer(appA, async (urlA) => {
      // Requests 1..3 on Instance A (attacker rotates spoofed X-Forwarded-For prefix;
      // Render's single proxy hop appends real client IP 203.0.113.10 on the right).
      for (let i = 0; i < 3; i++) {
        const res = await fetch(`${urlA}/api/admin/claim`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `198.51.100.${i}, 203.0.113.10` },
          body: JSON.stringify({ password: 'short' }),
        });
        assert.equal(res.status, 400);
        const body = (await res.json()) as any;
        assert.equal(JSON.stringify(body).includes('short'), false);
      }

      // Requests 4..5 on Instance B (shared persistent counter for 203.0.113.10)
      await withServer(appB, async (urlB) => {
        for (let i = 0; i < ADMIN_CLAIM_RATE_LIMIT_MAX - 3; i++) {
          const res = await fetch(`${urlB}/api/admin/claim`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `198.51.100.${i + 10}, 203.0.113.10` },
            body: JSON.stringify({ password: 'short' }),
          });
          assert.equal(res.status, 400);
        }

        // 7 & 8. Request 6 exceeds production max (5) -> HTTP 429 + Retry-After
        const blocked = await fetch(`${urlB}/api/admin/claim`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.99, 203.0.113.10' },
          body: JSON.stringify({ password: 'ValidLongPassword123!' }),
        });
        assert.equal(blocked.status, 429);
        assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
        const blockedBody = (await blocked.json()) as any;
        assert.equal(blockedBody.success, false);
        assert.ok(blockedBody.retryAfterSeconds >= 1);
        assert.equal(JSON.stringify(blockedBody).includes('ValidLongPassword123!'), false);

        // 10. Unrelated admin & health routes are NOT rate-limited by the claim limiter
        assert.equal((await fetch(`${urlB}/api/admin/status`)).status, 200);
        assert.equal(
          (await fetch(`${urlB}/api/admin/analytics`, { headers: { Authorization: `Bearer ${validToken}` } })).status,
          200
        );
        assert.equal((await fetch(`${urlB}/api/health`)).status, 200);
      });
    });

    // 9. Unavailable persistent rate-limit store MUST produce HTTP 503 on real /api/admin/claim
    const { app: unavailableApp } = buildProductionAuthApp(secret, {
      consumePersistentRateLimitFn: async () => {
        throw new AuthStoreUnavailableError('Simulated rate limit store outage');
      },
    });
    await withServer(unavailableApp, async (url) => {
      const res = await fetch(`${url}/api/admin/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'ValidLongPassword123!' }),
      });
      assert.equal(res.status, 503);
    });

    // Window expiry resets the persistent rate-limit bucket cleanly
    const afterExpiry = await consumePersistentRateLimit('admin_claim:expiry_test', 1000, 1);
    assert.equal(afterExpiry.allowed, true);
    assert.equal((await consumePersistentRateLimit('admin_claim:expiry_test', 1000, 1)).allowed, false);
    const raw = JSON.parse(fs.readFileSync(tmp.filePath, 'utf-8'));
    raw.apiRateLimits['admin_claim:expiry_test'].resetAt = Date.now() - 1000;
    fs.writeFileSync(tmp.filePath, JSON.stringify(raw, null, 2), 'utf-8');
    assert.equal((await consumePersistentRateLimit('admin_claim:expiry_test', 1000, 1)).allowed, true);

    assert.equal(
      resolveTrustedClientIp({
        ip: '203.0.113.10',
        headers: { 'x-forwarded-for': '198.51.100.99, 203.0.113.10' },
        socket: { remoteAddress: '10.0.0.1' },
      } as any),
      '203.0.113.10'
    );
  } finally {
    if (origPasscode !== undefined) process.env.ADMIN_PASSCODE = origPasscode;
    resetTestEnv();
    tmp.cleanup();
  }
});

test('P0-5.4 [LOCAL JSON]: 10-character minimum enforced without truncation, and revocation/rate-limit state survives reset & restore', async () => {
  const tmp = makeTempDbFile('pwd-length');
  const origPasscode = process.env.ADMIN_PASSCODE;
  delete process.env.ADMIN_PASSCODE;
  __setLocalDataFileForTesting(tmp.filePath);

  try {
    assert.equal(MIN_ADMIN_PASSWORD_LENGTH, 10);
    await assert.rejects(() => claimFirstRunAdminPassword('12345678'), /at least 10 characters long/);
    await assert.rejects(() => claimFirstRunAdminPassword('123456789'), /at least 10 characters long/);

    const claimed = await claimFirstRunAdminPassword('1234567890', 'Owner');
    assert.equal(claimed.success, true);
    assert.equal((await verifyAdminPassword('1234567890')).valid, true);
    assert.equal((await verifyAdminPassword('123456789')).valid, false);

    await assert.rejects(
      () => changeClaimedAdminPassword('1234567890', 'short9chr'),
      (err: any) => /at least 10 characters long/.test(err.message) && !err.message.includes('short9chr')
    );

    // Long password (> 128 chars) is NOT silently truncated
    const longPrefix = 'A'.repeat(140);
    await changeClaimedAdminPassword('1234567890', `${longPrefix}Z`);
    assert.equal((await verifyAdminPassword(`${longPrefix}Z`)).valid, true);
    assert.equal((await verifyAdminPassword(`${longPrefix}Y`)).valid, false);

    // Revoked tokens and rate limits survive local factory reset & restore
    const tokJti = 'fedcba9876543210fedcba9876543210';
    await revokeAdminTokenPersistent(tokJti, Date.now() + 3600_000, 'logout');
    await consumePersistentRateLimit('admin_claim:persist_check', 60_000, 5);

    await factoryResetAllData({ confirmed: true, confirmationPhrase: 'RESET ALL' });
    const afterReset = JSON.parse(fs.readFileSync(tmp.filePath, 'utf-8'));
    assert.ok(afterReset.revokedAdminTokens?.[hashTokenJti(tokJti)]);
    assert.ok(afterReset.apiRateLimits?.['admin_claim:persist_check']);

    await restoreFullDatabaseSnapshot({ records: {}, serials: {}, columns: [], teamMembers: [] } as any, { mode: 'replace' });
    const afterRestore = JSON.parse(fs.readFileSync(tmp.filePath, 'utf-8'));
    assert.ok(afterRestore.revokedAdminTokens?.[hashTokenJti(tokJti)]);
    assert.ok(afterRestore.apiRateLimits?.['admin_claim:persist_check']);
  } finally {
    if (origPasscode !== undefined) process.env.ADMIN_PASSCODE = origPasscode;
    resetTestEnv();
    tmp.cleanup();
  }
});

test('P0-5 Regression & Forward Migration Invariants: Branch auth intact, server.ts delegates to server/adminAuth.ts, and 20261228020000 enforces Rank 0 before Rank 1', async () => {
  const branchRes = await verifyBranchLoginPassword('chandravadni_naka', 'definitely-wrong-xyz');
  assert.equal(branchRes.valid, false);

  const serverSrc = fs.readFileSync(path.resolve('server.ts'), 'utf-8');
  assert.equal(serverSrc.includes('revokedTokenJtis'), false);
  assert.match(serverSrc, /app\.set\('trust proxy',\s*1\)/);
  assert.match(serverSrc, /createAdminAuthService\(\)/);
  assert.match(serverSrc, /adminAuth\.registerRoutes\(app,\s*loginRateLimiter\)/);

  const modalSrc = fs.readFileSync(path.resolve('src/components/AdminPortalModal.tsx'), 'utf-8');
  assert.match(modalSrc, /Create Admin Password \(min 10 characters\)/);
  assert.match(modalSrc, /New Password \(min 10 chars\)/);

  // Verify forward migration 20261228020000 enforces Rank 0 assert_maintenance_lock_shared() BEFORE Rank 1 auth:admin_credentials
  const mig2 = fs.readFileSync(
    path.resolve('supabase/migrations/20261228020000_p0_5_password_change_maintenance_lock.sql'),
    'utf-8'
  );
  const execSql = mig2.replace(/--.*$/gm, '');
  const posMaint = execSql.indexOf('PERFORM public.assert_maintenance_lock_shared();');
  const posAuth = execSql.indexOf("hash_lock_key_to_bigint('auth:admin_credentials')");
  assert.ok(posMaint !== -1, 'must call assert_maintenance_lock_shared()');
  assert.ok(posAuth !== -1, 'must acquire auth:admin_credentials');
  assert.ok(posMaint < posAuth, 'Rank 0 system:maintenance MUST be acquired BEFORE Rank 1 auth:admin_credentials');
  assert.match(mig2, /REVOKE ALL ON FUNCTION public\.rpc_change_admin_password_and_revoke/);
  assert.match(mig2, /NOTIFY pgrst, 'reload schema'/);
});
