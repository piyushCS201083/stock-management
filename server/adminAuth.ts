import crypto from 'crypto';
import type express from 'express';
import {
  ensureDbReady,
  getSessionSigningSecrets,
  getAdminConfigStatus,
  claimFirstRunAdminPassword,
  verifyAdminPassword,
  changeClaimedAdminPassword,
  getStoredAdminCredentialsStrict,
  revokeAdminTokenPersistent,
  isAdminTokenRevokedPersistent,
  consumePersistentRateLimit,
  logAudit,
  MIN_ADMIN_PASSWORD_LENGTH,
} from './db.ts';
import { createPersistentRateLimiter } from './security.ts';

export const ADMIN_TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
export const ADMIN_CLAIM_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
export const ADMIN_CLAIM_RATE_LIMIT_MAX = 5;

export interface AdminTokenClaims {
  jti: string;
  sub: string;
  role: 'admin';
  mode: 'env' | 'claimed';
  ver?: number;
  iat: number;
  exp: number;
}

export interface AdminAuthRequest extends express.Request {
  admin?: AdminTokenClaims;
}

export interface AdminAuthRouteDependencies {
  loginRateLimiter: express.RequestHandler;
  /** Optional dependency hooks used only by tests to inject adapters without duplicating auth logic. */
  ensureDbReadyFn?: typeof ensureDbReady;
  getSessionSigningSecretsFn?: typeof getSessionSigningSecrets;
  getAdminConfigStatusFn?: typeof getAdminConfigStatus;
  claimFirstRunAdminPasswordFn?: typeof claimFirstRunAdminPassword;
  verifyAdminPasswordFn?: typeof verifyAdminPassword;
  changeClaimedAdminPasswordFn?: typeof changeClaimedAdminPassword;
  getStoredAdminCredentialsStrictFn?: typeof getStoredAdminCredentialsStrict;
  revokeAdminTokenPersistentFn?: typeof revokeAdminTokenPersistent;
  isAdminTokenRevokedPersistentFn?: typeof isAdminTokenRevokedPersistent;
  consumePersistentRateLimitFn?: typeof consumePersistentRateLimit;
  logAuditFn?: typeof logAudit;
}

export function extractBearerToken(req: express.Request): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  return undefined;
}

export function createAdminAuthService(deps?: Partial<AdminAuthRouteDependencies>) {
  const ensureDbReadyFn = deps?.ensureDbReadyFn || ensureDbReady;
  const getSessionSigningSecretsFn = deps?.getSessionSigningSecretsFn || getSessionSigningSecrets;
  const getAdminConfigStatusFn = deps?.getAdminConfigStatusFn || getAdminConfigStatus;
  const claimFirstRunAdminPasswordFn = deps?.claimFirstRunAdminPasswordFn || claimFirstRunAdminPassword;
  const verifyAdminPasswordFn = deps?.verifyAdminPasswordFn || verifyAdminPassword;
  const changeClaimedAdminPasswordFn = deps?.changeClaimedAdminPasswordFn || changeClaimedAdminPassword;
  const getStoredAdminCredentialsStrictFn = deps?.getStoredAdminCredentialsStrictFn || getStoredAdminCredentialsStrict;
  const revokeAdminTokenPersistentFn = deps?.revokeAdminTokenPersistentFn || revokeAdminTokenPersistent;
  const isAdminTokenRevokedPersistentFn = deps?.isAdminTokenRevokedPersistentFn || isAdminTokenRevokedPersistent;
  const consumePersistentRateLimitFn = deps?.consumePersistentRateLimitFn || consumePersistentRateLimit;
  const logAuditFn = deps?.logAuditFn || logAudit;

  async function createAdminToken(
    sub: string,
    mode: 'env' | 'claimed',
    sessionVersion = mode === 'claimed' ? 1 : 0
  ): Promise<{ token: string; exp: number }> {
    const { adminSecret } = await getSessionSigningSecretsFn();
    const iat = Date.now();
    const exp = iat + ADMIN_TOKEN_TTL_MS;
    const payload: AdminTokenClaims = {
      jti: crypto.randomBytes(16).toString('hex'),
      sub,
      role: 'admin',
      mode,
      ver: sessionVersion,
      iat,
      exp,
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
    const sig = crypto
      .createHmac('sha256', adminSecret)
      .update(payloadB64)
      .digest('base64url');
    return { token: `${payloadB64}.${sig}`, exp };
  }

  async function verifyAdminTokenDetailed(
    token?: string
  ): Promise<{ claims: AdminTokenClaims | null; unavailable?: boolean }> {
    if (!token || typeof token !== 'string') return { claims: null };
    const parts = token.split('.');
    if (parts.length !== 2) return { claims: null };
    const [payloadB64, sigB64] = parts;
    if (!payloadB64 || !sigB64) return { claims: null };

    try {
      await ensureDbReadyFn();
    } catch {
      return { claims: null, unavailable: true };
    }

    let adminSecret: string;
    try {
      const secrets = await getSessionSigningSecretsFn();
      adminSecret = secrets.adminSecret;
    } catch {
      return { claims: null, unavailable: true };
    }

    const expectedSig = crypto
      .createHmac('sha256', adminSecret)
      .update(payloadB64)
      .digest('base64url');

    const bufA = Buffer.from(sigB64, 'utf-8');
    const bufB = Buffer.from(expectedSig, 'utf-8');
    if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
      return { claims: null };
    }

    let claims: AdminTokenClaims;
    try {
      claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf-8')) as AdminTokenClaims;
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

    // Persistent revocation check (fails closed if DB/revocation store cannot be reached)
    try {
      const revoked = await isAdminTokenRevokedPersistentFn(claims.jti);
      if (revoked) {
        return { claims: null };
      }
    } catch {
      return { claims: null, unavailable: true };
    }

    // For DB-backed admin accounts, enforce sessionVersion & sessionsInvalidatedAt
    if (claims.mode === 'claimed') {
      try {
        const stored = await getStoredAdminCredentialsStrictFn();
        if (!stored) {
          return { claims: null };
        }
        const currentVersion = Number(stored.sessionVersion || 1);
        const tokenVersion = Number(claims.ver ?? 1);
        if (tokenVersion < currentVersion) {
          return { claims: null };
        }
        if (stored.sessionsInvalidatedAt && claims.iat < stored.sessionsInvalidatedAt) {
          return { claims: null };
        }
      } catch {
        return { claims: null, unavailable: true };
      }
    }

    return { claims };
  }

  async function verifyAdminToken(token?: string): Promise<AdminTokenClaims | null> {
    const result = await verifyAdminTokenDetailed(token);
    return result.claims;
  }

  async function requireAdmin(
    req: AdminAuthRequest,
    res: express.Response,
    next: express.NextFunction
  ) {
    const token = extractBearerToken(req);
    const { claims, unavailable } = await verifyAdminTokenDetailed(token);
    if (unavailable) {
      return res.status(503).json({
        success: false,
        error: 'Admin session verification service is temporarily unavailable',
      });
    }
    if (!claims) {
      return res.status(401).json({
        success: false,
        error: 'Admin authentication required',
      });
    }
    req.admin = claims;
    next();
  }

  const adminClaimRateLimiter = createPersistentRateLimiter({
    windowMs: ADMIN_CLAIM_RATE_LIMIT_WINDOW_MS,
    maxRequests: ADMIN_CLAIM_RATE_LIMIT_MAX,
    keyPrefix: 'admin_claim',
    message: 'Too many admin setup attempts. Please wait 15 minutes before trying again.',
    consume: consumePersistentRateLimitFn,
  });

  function registerRoutes(app: express.Express, loginRateLimiter: express.RequestHandler) {
    app.get('/api/admin/status', async (req, res) => {
      try {
        const configStatus = await getAdminConfigStatusFn();
        const token = extractBearerToken(req);
        const { claims, unavailable } = await verifyAdminTokenDetailed(token);
        if (unavailable) {
          return res.status(503).json({
            success: false,
            configuredViaEnv: configStatus.configuredViaEnv,
            claimed: configStatus.claimed,
            authenticated: false,
            admin: null,
            error: 'Admin session verification service is temporarily unavailable.',
          });
        }
        res.json({
          success: true,
          configuredViaEnv: configStatus.configuredViaEnv,
          claimed: configStatus.claimed,
          authenticated: Boolean(claims),
          admin: claims
            ? {
                label: claims.sub,
                role: 'Admin',
                mode: claims.mode,
                expiresAt: new Date(claims.exp).toISOString(),
              }
            : null,
          adminLabel: configStatus.adminLabel,
        });
      } catch (err: any) {
        res.status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500).json({
          success: false,
          error: err.message,
        });
      }
    });

    app.post('/api/admin/claim', adminClaimRateLimiter, async (req, res) => {
      try {
        const { password, adminLabel } = req.body || {};
        const status = await getAdminConfigStatusFn();
        if (status.configuredViaEnv || status.claimed) {
          return res.status(403).json({
            success: false,
            error: 'Admin password is already configured. Please sign in instead.',
          });
        }
        if (typeof password !== 'string' || password.length < MIN_ADMIN_PASSWORD_LENGTH) {
          return res.status(400).json({
            success: false,
            error: `Admin password must be at least ${MIN_ADMIN_PASSWORD_LENGTH} characters long.`,
          });
        }

        const claimed = await claimFirstRunAdminPasswordFn(password, adminLabel);
        const { token, exp } = await createAdminToken(
          claimed.adminLabel,
          'claimed',
          claimed.sessionVersion
        );
        res.json({
          success: true,
          token,
          expiresAt: new Date(exp).toISOString(),
          admin: {
            label: claimed.adminLabel,
            role: 'Admin',
            mode: 'claimed',
          },
        });
      } catch (err: any) {
        res
          .status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 400)
          .json({ success: false, error: err.message || 'Claim failed' });
      }
    });

    app.post('/api/admin/login', loginRateLimiter, async (req, res) => {
      try {
        const { password, silent } = req.body || {};
        const status = await getAdminConfigStatusFn();
        if (!status.configuredViaEnv && !status.claimed) {
          return res.status(409).json({
            success: false,
            needsClaim: true,
            error: 'Admin password has not been set up yet. Complete first-run Admin setup first.',
          });
        }

        const verification = await verifyAdminPasswordFn(typeof password === 'string' ? password : '');
        if (!verification.valid) {
          if (!silent) {
            await logAuditFn('ADMIN_LOGIN_FAILED', {
              timestamp: new Date().toISOString(),
            });
          }
          return res.status(401).json({
            success: false,
            error: 'Invalid admin password.',
          });
        }

        const mode: 'env' | 'claimed' = verification.mode === 'env' ? 'env' : 'claimed';
        const { token, exp } = await createAdminToken(
          verification.adminLabel,
          mode,
          verification.sessionVersion
        );
        await logAuditFn('ADMIN_LOGIN_SUCCESS', {
          mode,
          adminLabel: verification.adminLabel,
          timestamp: new Date().toISOString(),
        });

        res.json({
          success: true,
          token,
          expiresAt: new Date(exp).toISOString(),
          admin: {
            label: verification.adminLabel,
            role: 'Admin',
            mode,
          },
        });
      } catch (err: any) {
        res
          .status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 500)
          .json({ success: false, error: err.message });
      }
    });

    app.post('/api/admin/logout', requireAdmin, async (req: AdminAuthRequest, res) => {
      try {
        if (!req.admin?.jti || !req.admin?.exp) {
          return res.status(401).json({ success: false, error: 'Admin authentication required' });
        }
        await revokeAdminTokenPersistentFn(req.admin.jti, req.admin.exp, 'logout');
        await logAuditFn('ADMIN_LOGOUT', { timestamp: new Date().toISOString() });
        res.json({ success: true });
      } catch (err: any) {
        res.status(err?.statusCode === 503 ? 503 : 500).json({
          success: false,
          error: 'Failed to revoke admin session persistently. Please try again.',
        });
      }
    });

    app.post('/api/admin/change-password', requireAdmin, async (req: AdminAuthRequest, res) => {
      try {
        const { currentPassword, newPassword } = req.body || {};
        if (typeof currentPassword !== 'string' || !currentPassword) {
          return res.status(400).json({
            success: false,
            error: 'Current admin password is required.',
          });
        }
        if (typeof newPassword !== 'string' || newPassword.length < MIN_ADMIN_PASSWORD_LENGTH) {
          return res.status(400).json({
            success: false,
            error: `New admin password must be at least ${MIN_ADMIN_PASSWORD_LENGTH} characters long.`,
          });
        }
        await changeClaimedAdminPasswordFn(currentPassword, newPassword, {
          jti: req.admin?.jti,
          exp: req.admin?.exp,
        });
        res.json({ success: true, reauthRequired: true });
      } catch (err: any) {
        res
          .status(err?.statusCode === 409 ? 409 : err?.statusCode === 503 ? 503 : 400)
          .json({ success: false, error: err.message });
      }
    });
  }

  return {
    createAdminToken,
    verifyAdminTokenDetailed,
    verifyAdminToken,
    requireAdmin,
    adminClaimRateLimiter,
    registerRoutes,
  };
}
