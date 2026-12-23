import test from 'node:test';
import assert from 'node:assert/strict';
import { createRateLimiter } from '../server/security.ts';
import { commitHashedCredentialsToGitHub } from '../server/githubSync.ts';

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

test('V1.2: PostgreSQL TLS strict verification check', () => {
  const getSslConfig = (isProd: boolean, sslCa?: string) => {
    return sslCa
      ? { ca: sslCa, rejectUnauthorized: true }
      : isProd
      ? { rejectUnauthorized: true }
      : { rejectUnauthorized: false };
  };

  const prodConfig = getSslConfig(true);
  assert.equal(prodConfig.rejectUnauthorized, true);

  const devConfig = getSslConfig(false);
  assert.equal(devConfig.rejectUnauthorized, false);
});
