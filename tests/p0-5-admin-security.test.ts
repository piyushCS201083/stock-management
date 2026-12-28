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
  claimFirstRunAdminPassword,
  verifyAdminPassword,
  changeClaimedAdminPassword,
  getStoredAdminCredentialsStrict,
  revokeAdminTokenPersistent,
  isAdminTokenRevokedPersistent,
  consumePersistentRateLimit,
  hashTokenJti,
  getSessionSigningSecrets,
  restoreFullDatabaseSnapshot,
  factoryResetAllData,
  getAdminConfigStatus,
  verifyBranchLoginPassword,
  __setDbAdaptersForTesting,
  __setLocalDataFileForTesting,
} from '../server/db.ts';
import {
  createPersistentRateLimiter,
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

interface AdminClaims {
  jti: string;
  sub: string;
  role: 'admin';
  mode: 'env' | 'claimed';
  ver?: number;
  iat: number;
  exp: number;
}

function signAdminToken(
  secret: string,
  sub: string,
  mode: 'env' | 'claimed',
  sessionVersion: number,
  overrides?: Partial<AdminClaims>
): { token: string; claims: AdminClaims } {
  const iat = Date.now();
  const claims: AdminClaims = {
    jti: crypto.randomBytes(16).toString('hex'),
    sub,
    role: 'admin',
    mode,
    ver: sessionVersion,
    iat,
    exp: iat + 12 * 60 * 60 * 1000,
    ...overrides,
  };
  const payloadB64 = Buffer.from(JSON.stringify(claims), 'utf-8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
  return { token: `${payloadB64}.${sig}`, claims };
}

/**
 * Mirrors server.ts's verifyAdminTokenDetailed + requireAdmin + auth routes
 * without invoking startServer()/Vite.
 */
function buildTestAuthApp(adminSecret: string) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());

  async function verifyDetailed(token?: string): Promise<{ claims: AdminClaims | null; unavailable?: boolean }> {
    if (!token || typeof token !== 'string') return { claims: null };
    const parts = token.split('.');
    if (parts.length !== 2) return { claims: null };
    const [payloadB64, sigB64] = parts;
    if (!payloadB64 || !sigB64) return { claims: null };

    const expectedSig = crypto.createHmac('sha256', adminSecret).update(payloadB64).digest('base64url');
    const a = Buffer.from(sigB64, 'utf-8');
    const b = Buffer.from(expectedSig, 'utf-8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { claims: null };

    let claims: AdminClaims;
    try {
      claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf-8')) as AdminClaims;
    } catch {
      return { claims: null };
    }
    if (
      !claims ||
      claims.role !== 'admin' ||
      typeof claims.jti !== 'string' ||
      claims.jti.length < 16 ||
      typeof claims.iat !== 'number' ||
      typeof claims.exp !== 'number' ||
      claims.exp <= Date.now()
    ) {
      return { claims: null };
    }

    try {
      if (await isAdminTokenRevokedPersistent(claims.jti)) {
        return { claims: null };
      }
    } catch {
      return { claims: null, unavailable: true };
    }

    if (claims.mode === 'claimed') {
      try {
        const stored = await getStoredAdminCredentialsStrict();
        if (!stored) return { claims: null };
        if (Number(claims.ver ?? 1) < Number(stored.sessionVersion || 1)) return { claims: null };
        if (stored.sessionsInvalidatedAt && claims.iat < stored.sessionsInvalidatedAt) return { claims: null };
      } catch {
        return { claims: null, unavailable: true };
      }
    }

    return { claims };
  }

  async function requireAdmin(req: express.Request & { admin?: AdminClaims }, res: express.Response, next: express.NextFunction) {
    const auth = req.headers.authorization;
    const token = typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : undefined;
    const { claims, unavailable } = await verifyDetailed(token);
    if (unavailable) {
      return res.status(503).json({ success: false, error: 'Admin session verification service is temporarily unavailable' });
    }
    if (!claims) {
      return res.status(401).json({ success: false, error: 'Admin authentication required' });
    }
    req.admin = claims;
    next();
  }

  const claimLimiter = createPersistentRateLimiter({
    windowMs: 60 * 1000,
    maxRequests: 5,
    keyPrefix: 'admin_claim',
    message: 'Too many admin setup attempts. Please wait before trying again.',
    consume: consumePersistentRateLimit,
  });

  app.post('/api/admin/claim', claimLimiter, async (req, res) => {
    try {
      const { password, adminLabel } = req.body || {};
      const status = await getAdminConfigStatus();
      if (status.configuredViaEnv || status.claimed) {
        return res.status(403).json({ success: false, error: 'Admin password is already configured. Please sign in instead.' });
      }
      if (typeof password !== 'string' || password.length < MIN_ADMIN_PASSWORD_LENGTH) {
        return res.status(400).json({ success: false, error: `Admin password must be at least ${MIN_ADMIN_PASSWORD_LENGTH} characters long.` });
      }
      const claimed = await claimFirstRunAdminPassword(password, adminLabel);
      const { token, claims } = signAdminToken(adminSecret, claimed.adminLabel, 'claimed', claimed.sessionVersion);
      return res.json({ success: true, token, expiresAt: new Date(claims.exp).toISOString(), admin: { label: claimed.adminLabel, mode: 'claimed' } });
    } catch (err: any) {
      return res.status(err?.statusCode === 503 ? 503 : 400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/admin/login', async (req, res) => {
    const { password } = req.body || {};
    const verification = await verifyAdminPassword(typeof password === 'string' ? password : '');
    if (!verification.valid) {
      return res.status(401).json({ success: false, error: 'Invalid admin password.' });
    }
    const mode: 'env' | 'claimed' = verification.mode === 'env' ? 'env' : 'claimed';
    const { token, claims } = signAdminToken(adminSecret, verification.adminLabel, mode, verification.sessionVersion);
    return res.json({ success: true, token, expiresAt: new Date(claims.exp).toISOString() });
  });

  app.post('/api/admin/logout', requireAdmin, async (req: express.Request & { admin?: AdminClaims }, res) => {
    try {
      await revokeAdminTokenPersistent(req.admin!.jti, req.admin!.exp, 'logout');
      return res.json({ success: true });
    } catch {
      return res.status(503).json({ success: false, error: 'Failed to revoke admin session persistently.' });
    }
  });

  app.post('/api/admin/change-password', requireAdmin, async (req: express.Request & { admin?: AdminClaims }, res) => {
    try {
      const { currentPassword, newPassword } = req.body || {};
      if (typeof currentPassword !== 'string' || !currentPassword) {
        return res.status(400).json({ success: false, error: 'Current admin password is required.' });
      }
      if (typeof newPassword !== 'string' || newPassword.length < MIN_ADMIN_PASSWORD_LENGTH) {
        return res.status(400).json({ success: false, error: `New admin password must be at least ${MIN_ADMIN_PASSWORD_LENGTH} characters long.` });
      }
      await changeClaimedAdminPassword(currentPassword, newPassword, { jti: req.admin!.jti, exp: req.admin!.exp });
      return res.json({ success: true, reauthRequired: true });
    } catch (err: any) {
      return res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 400).json({ success: false, error: err.message });
    }
  });

  app.get('/api/admin/protected', requireAdmin, (_req, res) => {
    return res.json({ success: true, data: 'ok' });
  });

  app.get('/api/health', (_req, res) => {
    return res.json({ status: 'ok' });
  });

  return app;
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
  __setDbAdaptersForTesting({ pgPool: null, supabaseClient: null, isPostgresConnected: false, isSupabaseReady: false });
  __setLocalDataFileForTesting(null);
}

test('P0-5.1 [LOCAL JSON]: Valid admin token works before revocation, revoked token is rejected, survives restart & multi-instance, and never stores plaintext token', async () => {
  const tmp = makeTempDbFile('revoke-local');
  const origPasscode = process.env.ADMIN_PASSCODE;
  delete process.env.ADMIN_PASSCODE;
  __setLocalDataFileForTesting(tmp.filePath);
  const secret = crypto.randomBytes(32).toString('hex');

  try {
    // Instance A claims admin password and logs in
    const appA = buildTestAuthApp(secret);
    await withServer(appA, async (urlA) => {
      const claimRes = await fetch(`${urlA}/api/admin/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'ValidPassword123!' }),
      });
      assert.equal(claimRes.status, 200);
      const claimBody = await claimRes.json() as any;
      assert.equal(claimBody.success, true);
      const tokenA = claimBody.token as string;
      const decoded = JSON.parse(Buffer.from(tokenA.split('.')[0], 'base64url').toString('utf-8')) as AdminClaims;

      // Valid before revocation
      const okRes = await fetch(`${urlA}/api/admin/protected`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(okRes.status, 200);

      // Logout revokes token persistently on Instance A
      const logoutRes = await fetch(`${urlA}/api/admin/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(logoutRes.status, 200);

      // Immediately rejected on Instance A
      const afterA = await fetch(`${urlA}/api/admin/protected`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(afterA.status, 401);

      // Disk stores ONLY SHA-256 hash of JTI, never plaintext token or raw JTI
      const rawDisk = fs.readFileSync(tmp.filePath, 'utf-8');
      assert.equal(rawDisk.includes(tokenA), false, 'plaintext token must not be stored');
      assert.equal(rawDisk.includes(decoded.jti), false, 'raw jti must not be stored');
      const parsedDisk = JSON.parse(rawDisk);
      assert.ok(parsedDisk.revokedAdminTokens?.[hashTokenJti(decoded.jti)], 'SHA-256 jti hash must be stored');

      // Simulate restart / independent Instance B pointing at the same persistent file
      const appB = buildTestAuthApp(secret);
      await withServer(appB, async (urlB) => {
        const afterB = await fetch(`${urlB}/api/admin/protected`, {
          headers: { Authorization: `Bearer ${tokenA}` },
        });
        assert.equal(afterB.status, 401, 'revoked token must remain rejected on Instance B after restart');
      });
    });
  } finally {
    if (origPasscode !== undefined) process.env.ADMIN_PASSCODE = origPasscode;
    resetTestEnv();
    tmp.cleanup();
  }
});

test('P0-5.1 [SIMULATED PG]: Persistent revocation & fail-closed behavior on PostgreSQL errors', async () => {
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
    const { token, claims } = signAdminToken(secret, 'Env Admin', 'env', 0);
    assert.equal(await isAdminTokenRevokedPersistent(claims.jti), false);

    await revokeAdminTokenPersistent(claims.jti, claims.exp, 'logout');
    assert.equal(revoked.has(claims.jti), false, 'raw jti must not be stored in PG');
    assert.equal(revoked.has(token), false, 'plaintext token must not be stored in PG');
    assert.equal(revoked.has(hashTokenJti(claims.jti)), true, 'SHA-256 jti_hash must be stored in PG');
    assert.equal(await isAdminTokenRevokedPersistent(claims.jti), true);

    // Fail-closed: if DB query fails, check MUST throw (and HTTP middleware returns 503)
    shouldFail = true;
    await assert.rejects(() => isAdminTokenRevokedPersistent(claims.jti), AuthStoreUnavailableError);

    const app = buildTestAuthApp(secret);
    await withServer(app, async (url) => {
      const res = await fetch(`${url}/api/admin/protected`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(res.status, 503, 'revocation check failure must fail closed with HTTP 503');
    });
  } finally {
    if (origPasscode !== undefined) process.env.ADMIN_PASSCODE = origPasscode;
    resetTestEnv();
  }
});

test('P0-5.1 & P0-5.2 [SIMULATED SUPABASE RPC]: Revocation, password change invalidation, and rate limit RPC contracts', async () => {
  const origPasscode = process.env.ADMIN_PASSCODE;
  delete process.env.ADMIN_PASSCODE;
  const revoked = new Map<string, string>();
  const buckets = new Map<string, { count: number; resetAt: number }>();
  let adminCreds: any = {
    passwordHash: crypto.scryptSync('OldStrongPwd123!', '0123456789abcdef0123456789abcdef', 64).toString('hex'),
    salt: '0123456789abcdef0123456789abcdef',
    adminLabel: 'Owner',
    claimedAt: new Date().toISOString(),
    sessionVersion: 1,
    sessionsInvalidatedAt: 0,
  };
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
        if (adminCreds.passwordHash !== args.p_expected_hash) {
          return { data: null, error: { code: '40001', message: 'CONFLICT_STALE_DATA' } };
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
    const t1 = signAdminToken(secret, 'Owner', 'claimed', 1);
    const t2 = signAdminToken(secret, 'Owner', 'claimed', 1);
    const app = buildTestAuthApp(secret);

    await withServer(app, async (url) => {
      // Both tokens valid initially
      assert.equal((await fetch(`${url}/api/admin/protected`, { headers: { Authorization: `Bearer ${t1.token}` } })).status, 200);
      assert.equal((await fetch(`${url}/api/admin/protected`, { headers: { Authorization: `Bearer ${t2.token}` } })).status, 200);

      // Change password using t1
      const chg = await fetch(`${url}/api/admin/change-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t1.token}` },
        body: JSON.stringify({ currentPassword: 'OldStrongPwd123!', newPassword: 'NewStrongPwd456!' }),
      });
      assert.equal(chg.status, 200);
      assert.equal(((await chg.json()) as any).reauthRequired, true);

      // BOTH t1 and t2 are immediately invalid!
      assert.equal((await fetch(`${url}/api/admin/protected`, { headers: { Authorization: `Bearer ${t1.token}` } })).status, 401);
      assert.equal((await fetch(`${url}/api/admin/protected`, { headers: { Authorization: `Bearer ${t2.token}` } })).status, 401);

      // Old password rejected, new password issues working session
      assert.equal((await fetch(`${url}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'OldStrongPwd123!' }),
      })).status, 401);

      const loginNew = await fetch(`${url}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'NewStrongPwd456!' }),
      });
      assert.equal(loginNew.status, 200);
      const t3 = ((await loginNew.json()) as any).token;
      assert.equal((await fetch(`${url}/api/admin/protected`, { headers: { Authorization: `Bearer ${t3}` } })).status, 200);

      assert.ok(rpcCalls.includes('rpc_change_admin_password_and_revoke'));
      assert.ok(rpcCalls.includes('rpc_check_admin_token_revoked'));
    });

    // Verify distributed rate limit RPC across calls
    for (let i = 1; i <= 5; i++) {
      const rl = await consumePersistentRateLimit('admin_claim:test', 60_000, 5);
      assert.equal(rl.allowed, true);
      assert.equal(rl.count, i);
    }
    const blocked = await consumePersistentRateLimit('admin_claim:test', 60_000, 5);
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfterSeconds >= 1);
  } finally {
    if (origPasscode !== undefined) process.env.ADMIN_PASSCODE = origPasscode;
    resetTestEnv();
  }
});

test('P0-5.2 [SIMULATED PG]: Atomic password-change transaction rolls back cleanly on error (no inconsistent state)', async () => {
  const origPasscode = process.env.ADMIN_PASSCODE;
  delete process.env.ADMIN_PASSCODE;
  const oldSalt = 'abcdef0123456789abcdef0123456789';
  const oldHash = crypto.scryptSync('InitialPassword1!', oldSalt, 64).toString('hex');
  const stored = {
    passwordHash: oldHash,
    salt: oldSalt,
    adminLabel: 'Owner',
    claimedAt: new Date().toISOString(),
    sessionVersion: 1,
    sessionsInvalidatedAt: 0,
  };
  let committedCreds = { ...stored };
  let workingCreds: any = null;
  let txRolledBack = false;
  let sawDedicatedLock = false;
  let sawMaintenanceLock = false;

  const mockClient = {
    query: async (sql: string, params: any[] = []) => {
      if (sql === 'BEGIN') {
        workingCreds = { ...committedCreds };
        return { rows: [] };
      }
      if (sql.includes('pg_advisory_xact_lock')) {
        sawDedicatedLock = true;
        return { rows: [] };
      }
      if (sql.includes('system:maintenance')) {
        sawMaintenanceLock = true;
      }
      if (sql.includes("FROM public.battery_metadata WHERE key = 'admin_credentials' FOR UPDATE")) {
        return { rows: [{ data: workingCreds }] };
      }
      if (sql.includes('UPDATE public.battery_metadata')) {
        workingCreds = JSON.parse(params[0]);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO public.admin_revoked_tokens')) {
        throw new Error('Simulated mid-transaction revocation failure');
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
    await assert.rejects(
      () => changeClaimedAdminPassword('InitialPassword1!', 'BrandNewPassword2!', { jti: '1234567890abcdef1234567890abcdef', exp: Date.now() + 60_000 }),
      AuthStoreUnavailableError
    );
    assert.equal(txRolledBack, true, 'transaction must ROLLBACK on mid-TX failure');
    assert.equal(committedCreds.passwordHash, oldHash, 'password must remain unchanged after rollback');
    assert.equal(committedCreds.sessionVersion, 1, 'sessionVersion must remain unchanged after rollback');
    assert.equal(sawDedicatedLock, true, 'must acquire dedicated auth:admin_credentials lock');
    assert.equal(sawMaintenanceLock, false, 'must NOT acquire system:maintenance lock (deadlock-free with P0-4.3)');
  } finally {
    if (origPasscode !== undefined) process.env.ADMIN_PASSCODE = origPasscode;
    resetTestEnv();
  }
});

test('P0-5.3 [LOCAL JSON]: /api/admin/claim rate limiter enforces HTTP 429, Retry-After, expiry reset, cross-instance sharing, and isolates unrelated routes', async () => {
  const tmp = makeTempDbFile('claim-ratelimit');
  const origPasscode = process.env.ADMIN_PASSCODE;
  delete process.env.ADMIN_PASSCODE;
  __setLocalDataFileForTesting(tmp.filePath);
  const secret = crypto.randomBytes(32).toString('hex');

  try {
    const appA = buildTestAuthApp(secret);
    const appB = buildTestAuthApp(secret);

    await withServer(appA, async (urlA) => {
      // Requests 1..3 on Instance A: attacker rotates spoofed X-Forwarded-For prefix,
      // while Render's single proxy hop appends real client IP 203.0.113.10 on the right.
      for (let i = 0; i < 3; i++) {
        const res = await fetch(`${urlA}/api/admin/claim`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `198.51.100.${i}, 203.0.113.10` },
          body: JSON.stringify({ password: 'short' }),
        });
        assert.equal(res.status, 400);
        const body = await res.json() as any;
        assert.equal(JSON.stringify(body).includes('short'), false, 'must not echo password');
      }

      // Requests 4..5 on Instance B (same real client IP 203.0.113.10 with different spoofed prefix -> shared persistent counter)
      await withServer(appB, async (urlB) => {
        for (let i = 0; i < 2; i++) {
          const res = await fetch(`${urlB}/api/admin/claim`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `198.51.100.${i + 10}, 203.0.113.10` },
            body: JSON.stringify({ password: 'short' }),
          });
          assert.equal(res.status, 400);
        }

        // Request 6 MUST return 429 with Retry-After header across instances!
        const blocked = await fetch(`${urlB}/api/admin/claim`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.99, 203.0.113.10' },
          body: JSON.stringify({ password: 'ValidLongPassword123!' }),
        });
        assert.equal(blocked.status, 429);
        assert.ok(Number(blocked.headers.get('retry-after')) >= 1, 'Retry-After header must be present');
        const blockedBody = await blocked.json() as any;
        assert.equal(blockedBody.success, false);
        assert.ok(blockedBody.retryAfterSeconds >= 1);
        assert.equal(JSON.stringify(blockedBody).includes('ValidLongPassword123!'), false);

        // Unrelated routes MUST NOT be blocked
        const health = await fetch(`${urlB}/api/health`);
        assert.equal(health.status, 200);
      });
    });

    // Window expiry resets the rate limiter bucket cleanly
    const raw = JSON.parse(fs.readFileSync(tmp.filePath, 'utf-8'));
    for (const key of Object.keys(raw.apiRateLimits || {})) {
      raw.apiRateLimits[key].resetAt = Date.now() - 1000;
    }
    fs.writeFileSync(tmp.filePath, JSON.stringify(raw, null, 2), 'utf-8');

    const afterExpiry = await consumePersistentRateLimit('admin_claim:expiry_test', 1000, 1);
    assert.equal(afterExpiry.allowed, true);
    assert.equal((await consumePersistentRateLimit('admin_claim:expiry_test', 1000, 1)).allowed, false);

    // Trusted client IP resolver never trusts raw spoofed X-Forwarded-For directly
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

test('P0-5.4 [LOCAL JSON]: 10-character minimum enforced on backend claim & change-password without truncating passwords', async () => {
  const tmp = makeTempDbFile('pwd-length');
  const origPasscode = process.env.ADMIN_PASSCODE;
  delete process.env.ADMIN_PASSCODE;
  __setLocalDataFileForTesting(tmp.filePath);

  try {
    assert.equal(MIN_ADMIN_PASSWORD_LENGTH, 10);

    // 8 and 9 chars rejected
    await assert.rejects(() => claimFirstRunAdminPassword('12345678'), /at least 10 characters long/);
    await assert.rejects(() => claimFirstRunAdminPassword('123456789'), /at least 10 characters long/);

    // Exactly 10 chars accepted
    const claimed = await claimFirstRunAdminPassword('1234567890', 'Owner');
    assert.equal(claimed.success, true);
    assert.equal((await verifyAdminPassword('1234567890')).valid, true);
    assert.equal((await verifyAdminPassword('123456789')).valid, false);

    // Change password rejects < 10 chars without leaking password
    await assert.rejects(
      () => changeClaimedAdminPassword('1234567890', 'short9chr'),
      (err: any) => /at least 10 characters long/.test(err.message) && !err.message.includes('short9chr')
    );

    // Long password (> 128 chars) is NOT silently truncated
    const longPrefix = 'A'.repeat(140);
    const longExact = `${longPrefix}Z`;
    const longWrong = `${longPrefix}Y`;
    await changeClaimedAdminPassword('1234567890', longExact);
    assert.equal((await verifyAdminPassword(longExact)).valid, true);
    assert.equal((await verifyAdminPassword(longWrong)).valid, false);

    // Failure response does not leak secrets or password
    const badRes = await verifyAdminPassword('wrong-candidate-pwd');
    assert.equal(badRes.valid, false);
    assert.equal(JSON.stringify(badRes).includes('wrong-candidate-pwd'), false);

    // Verify revokedAdminTokens and apiRateLimits survive local JSON restore & factory reset
    const tokJti = 'fedcba9876543210fedcba9876543210';
    await revokeAdminTokenPersistent(tokJti, Date.now() + 3600_000, 'logout');
    await consumePersistentRateLimit('admin_claim:persist_check', 60_000, 5);

    const beforeReset = JSON.parse(fs.readFileSync(tmp.filePath, 'utf-8'));
    assert.ok(beforeReset.revokedAdminTokens?.[hashTokenJti(tokJti)]);
    assert.ok(beforeReset.apiRateLimits?.['admin_claim:persist_check']);

    await factoryResetAllData();
    const afterReset = JSON.parse(fs.readFileSync(tmp.filePath, 'utf-8'));
    assert.ok(afterReset.revokedAdminTokens?.[hashTokenJti(tokJti)], 'revoked tokens must survive factory reset');
    assert.ok(afterReset.apiRateLimits?.['admin_claim:persist_check'], 'rate limits must survive factory reset');

    await restoreFullDatabaseSnapshot({ records: {}, serials: {}, columns: [], teamMembers: [] } as any, { mode: 'replace' });
    const afterRestore = JSON.parse(fs.readFileSync(tmp.filePath, 'utf-8'));
    assert.ok(afterRestore.revokedAdminTokens?.[hashTokenJti(tokJti)], 'revoked tokens must survive restore');
    assert.ok(afterRestore.apiRateLimits?.['admin_claim:persist_check'], 'rate limits must survive restore');
  } finally {
    if (origPasscode !== undefined) process.env.ADMIN_PASSCODE = origPasscode;
    resetTestEnv();
    tmp.cleanup();
  }
});

test('P0-5 Regression: Existing branch auth works, server.ts wires P0-5 controls, and forward migration preserves P0-4.3', async () => {
  // Branch login function continues to operate normally (invalid passcode rejected cleanly)
  const branchRes = await verifyBranchLoginPassword('chandravadni_naka', 'definitely-wrong-xyz');
  assert.equal(branchRes.valid, false);

  // Verify server.ts source invariants
  const serverSrc = fs.readFileSync(path.resolve('server.ts'), 'utf-8');
  assert.equal(serverSrc.includes('revokedTokenJtis'), false, 'in-memory revokedTokenJtis must be removed');
  assert.match(serverSrc, /app\.set\('trust proxy',\s*1\)/, 'trust proxy 1 must stay configured for Render');
  assert.match(serverSrc, /app\.post\('\/api\/admin\/claim',\s*adminClaimRateLimiter,/, '/api/admin/claim must apply adminClaimRateLimiter before handler');
  assert.match(serverSrc, /revokeAdminTokenPersistent\(req\.admin\.jti,\s*req\.admin\.exp,\s*'logout'\)/, 'logout must persist token revocation');
  assert.match(serverSrc, /changeClaimedAdminPassword\(currentPassword,\s*newPassword,\s*\{/, 'change-password must pass caller token to revoke sessions');
  assert.match(serverSrc, /MIN_ADMIN_PASSWORD_LENGTH/, 'server.ts must use MIN_ADMIN_PASSWORD_LENGTH');

  // Verify frontend AdminPortalModal displays 10-character minimum for admin claim/change-password
  const modalSrc = fs.readFileSync(path.resolve('src/components/AdminPortalModal.tsx'), 'utf-8');
  assert.match(modalSrc, /Create Admin Password \(min 10 characters\)/);
  assert.match(modalSrc, /New Password \(min 10 chars\)/);
  assert.match(modalSrc, /password\.length < 10/);
  assert.match(modalSrc, /newPwd\.length < 10/);

  // Verify new forward migration is RLS-protected, service_role-only, and never touches system:maintenance
  const migPath = path.resolve('supabase/migrations/20261228010000_p0_5_admin_security_hardening.sql');
  const migSql = fs.readFileSync(migPath, 'utf-8');
  assert.match(migSql, /ENABLE ROW LEVEL SECURITY/);
  assert.match(migSql, /REVOKE ALL ON TABLE public\.admin_revoked_tokens FROM PUBLIC, anon, authenticated/);
  assert.match(migSql, /REVOKE ALL ON TABLE public\.api_rate_limits FROM PUBLIC, anon, authenticated/);
  assert.match(migSql, /auth:admin_credentials/);
  assert.match(migSql, /NOTIFY pgrst, 'reload schema'/);
  // Only comments mention system:maintenance; executable SQL never acquires it
  const execSql = migSql.replace(/--.*$/gm, '');
  assert.equal(execSql.includes('system:maintenance'), false, 'P0-5 migration must not acquire system:maintenance lock');
});
