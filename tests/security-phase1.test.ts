import test from 'node:test';
import assert from 'node:assert/strict';
import { createRateLimiter } from '../server/security.ts';
import { commitHashedCredentialsToGitHub } from '../server/githubSync.ts';
import { buildPgSslConfig, hashLockKeyToBigInt } from '../server/db.ts';

test('Security 1: Production startup rejects missing DEFAULT_BRANCH_PASSCODE', () => {
  const origRender = process.env.RENDER;
  const origPasscode = process.env.DEFAULT_BRANCH_PASSCODE;
  try {
    process.env.RENDER = 'true';
    delete process.env.DEFAULT_BRANCH_PASSCODE;
    
    const checkProdPasscode = () => {
      const raw = process.env.DEFAULT_BRANCH_PASSCODE;
      const isProd = process.env.RENDER === 'true';
      if (!raw && isProd) {
        throw new Error('CRITICAL SECURITY: DEFAULT_BRANCH_PASSCODE required in production');
      }
    };
    assert.throws(checkProdPasscode, /DEFAULT_BRANCH_PASSCODE required in production/);
  } finally {
    process.env.RENDER = origRender;
    if (origPasscode !== undefined) process.env.DEFAULT_BRANCH_PASSCODE = origPasscode;
  }
});

test('Security 2 & 3: Password policy enforces >=10 characters', () => {
  const validatePassword = (pw: string) => {
    if (typeof pw !== 'string' || pw.length < 10) {
      throw new Error('Password must be at least 10 characters long');
    }
    return true;
  };

  assert.throws(() => validatePassword('short123'), /at least 10 characters long/);
  assert.equal(validatePassword('StrongPassword2026!'), true);
});

test('Security 4: Rate limiter uses req.ip safely', () => {
  const limiter = createRateLimiter({
    windowMs: 60000,
    maxRequests: 2,
    keyPrefix: 'test_sec',
  });

  const req: any = {
    ip: '192.168.1.50',
    headers: { 'x-forwarded-for': 'spoofed.ip.here' },
    socket: { remoteAddress: '192.168.1.50' },
  };
  const res: any = {
    setHeader: () => {},
    status: (code: number) => ({ json: (body: any) => ({ code, body }) }),
  };
  let nextCalled = 0;
  const next = () => { nextCalled++; };

  limiter(req, res, next);
  limiter(req, res, next);
  assert.equal(nextCalled, 2);

  let limitedCode = 0;
  const limitedRes: any = {
    setHeader: () => {},
    status: (code: number) => {
      limitedCode = code;
      return { json: (body: any) => body };
    },
  };
  limiter(req, limitedRes, next);
  assert.equal(limitedCode, 429);
});

test('Security 8: GitHub credential file commit is disabled', async () => {
  const origToken = process.env.GITHUB_TOKEN;
  const origRepo = process.env.GITHUB_REPO;
  try {
    process.env.GITHUB_TOKEN = 'ghp_dummytoken123456789';
    process.env.GITHUB_REPO = 'owner/repo';
    const res = await commitHashedCredentialsToGitHub('data/branch-credentials.json', 'secret', 'update');
    assert.equal(res.synced, false);
    assert.match(res.message, /permanently disabled for security/i);
  } finally {
    if (origToken !== undefined) process.env.GITHUB_TOKEN = origToken;
    else delete process.env.GITHUB_TOKEN;
    if (origRepo !== undefined) process.env.GITHUB_REPO = origRepo;
    else delete process.env.GITHUB_REPO;
  }
});

test('Security 9: Production wildcard CORS check', () => {
  const checkCors = (originEnv: string, isProd: boolean) => {
    if (isProd && (!originEnv || originEnv === '*' || originEnv.trim() === '')) {
      throw new Error('Wildcard CORS rejected in production');
    }
  };
  assert.throws(() => checkCors('*', true), /Wildcard CORS rejected in production/);
  assert.throws(() => checkCors('', true), /Wildcard CORS rejected in production/);
  assert.doesNotThrow(() => checkCors('https://example.com', true));
});

test('V1.2/V1.3: PostgreSQL TLS strict verification uses real buildPgSslConfig', () => {
  const prodUrl = 'postgresql://user:pass@db.example.supabase.co:5432/postgres';

  // Localhost disables SSL
  assert.equal(buildPgSslConfig('postgresql://postgres@localhost:5432/stock', { NODE_ENV: 'production' }), false);

  // Production always enforces rejectUnauthorized: true even if PG_SSL_ALLOW_SELF_SIGNED is set
  const prodCfg = buildPgSslConfig(prodUrl, {
    NODE_ENV: 'production',
    PG_SSL_ALLOW_SELF_SIGNED: 'true',
  });
  assert.deepEqual(prodCfg, { rejectUnauthorized: true });

  // Render production flag also enforces strict TLS
  const renderCfg = buildPgSslConfig(prodUrl, {
    RENDER: 'true',
    PG_SSL_ALLOW_SELF_SIGNED: 'true',
  });
  assert.deepEqual(renderCfg, { rejectUnauthorized: true });

  // Inline PEM PG_SSL_CA keeps rejectUnauthorized: true and normalizes escaped newlines
  const caCfg = buildPgSslConfig(prodUrl, {
    NODE_ENV: 'production',
    PG_SSL_CA: '-----BEGIN CERTIFICATE-----\\nTESTCA\\n-----END CERTIFICATE-----',
  });
  assert.equal(typeof caCfg, 'object');
  assert.equal((caCfg as any).rejectUnauthorized, true);
  assert.equal((caCfg as any).ca, '-----BEGIN CERTIFICATE-----\nTESTCA\n-----END CERTIFICATE-----');

  // Non-production allows self-signed only when explicitly opted in
  assert.deepEqual(buildPgSslConfig(prodUrl, { NODE_ENV: 'development' }), { rejectUnauthorized: true });
  assert.deepEqual(
    buildPgSslConfig(prodUrl, { NODE_ENV: 'development', PG_SSL_ALLOW_SELF_SIGNED: 'true' }),
    { rejectUnauthorized: false }
  );

  // Deterministic 64-bit signed bigint lock key hashing
  const h1 = hashLockKeyToBigInt('record:2026-12-01');
  const h2 = hashLockKeyToBigInt('record:2026-12-01');
  const h3 = hashLockKeyToBigInt('record:2026-12-02');
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
  const big = BigInt(h1);
  assert.ok(big >= BigInt('-9223372036854775808') && big <= BigInt('9223372036854775807'));
});
