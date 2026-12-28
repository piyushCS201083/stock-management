-- =============================================================================
-- V1.4.0-alpha P0-5 (Forward Migration): Admin Auth & Session Security Hardening
-- Volmo Stock Management System
--
-- Prerequisites:
--   All prior migrations through:
--   20261228000000_factory_reset_charger_boxes_and_protected_keys.sql
--
-- Safety / P0-4.3 interaction:
--   - Forward-only, additive, idempotent migration. Does NOT modify or delete
--     any prior migration or existing inventory/reconciliation RPC.
--   - Uses dedicated tables (public.admin_revoked_tokens, public.api_rate_limits)
--     so high-churn revocation/rate-limit records never pollute battery_metadata
--     sync pages, exports, restores, or factory resets.
--   - rpc_change_admin_password_and_revoke acquires only a dedicated
--     'auth:admin_credentials' advisory xact lock (never 'system:maintenance'
--     or 'system:full_restore'), eliminating deadlock risk with P0-4.3 locks.
--   - Stores ONLY SHA-256 hashes of token JTIs (never plaintext tokens/JTIs)
--     and hashed IP bucket keys.
--   - All tables enable RLS and all tables/functions are service_role-only.
-- =============================================================================

-- 1. Persistent admin token revocation table (hashed JTIs only)
CREATE TABLE IF NOT EXISTS public.admin_revoked_tokens (
  jti_hash VARCHAR(64) PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL,
  reason VARCHAR(40) NOT NULL DEFAULT 'logout',
  revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_admin_revoked_tokens_expires_at
  ON public.admin_revoked_tokens (expires_at);

ALTER TABLE public.admin_revoked_tokens ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "service_role_all_admin_revoked_tokens" ON public.admin_revoked_tokens;
CREATE POLICY "service_role_all_admin_revoked_tokens"
  ON public.admin_revoked_tokens
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE ALL ON TABLE public.admin_revoked_tokens FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.admin_revoked_tokens TO service_role;

-- 2. Persistent distributed API rate-limit bucket table
CREATE TABLE IF NOT EXISTS public.api_rate_limits (
  bucket_key VARCHAR(160) PRIMARY KEY,
  window_count INTEGER NOT NULL DEFAULT 1,
  reset_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_api_rate_limits_reset_at
  ON public.api_rate_limits (reset_at);

ALTER TABLE public.api_rate_limits ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "service_role_all_api_rate_limits" ON public.api_rate_limits;
CREATE POLICY "service_role_all_api_rate_limits"
  ON public.api_rate_limits
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE ALL ON TABLE public.api_rate_limits FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.api_rate_limits TO service_role;

-- 3. RPC: Revoke a single admin token by SHA-256 hash of its JTI
CREATE OR REPLACE FUNCTION public.rpc_revoke_admin_token(
  p_jti_hash TEXT,
  p_expires_at TIMESTAMPTZ,
  p_reason TEXT DEFAULT 'logout'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_reason TEXT := COALESCE(NULLIF(left(btrim(p_reason), 40), ''), 'logout');
BEGIN
  IF p_jti_hash IS NULL OR p_jti_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid jti_hash: expected 64-char lowercase hex SHA-256'
      USING ERRCODE = '22023';
  END IF;

  IF p_expires_at IS NULL THEN
    RAISE EXCEPTION 'Invalid expires_at: timestamp is required'
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.admin_revoked_tokens (jti_hash, expires_at, reason, revoked_at)
  VALUES (p_jti_hash, p_expires_at, v_reason, v_now)
  ON CONFLICT (jti_hash) DO UPDATE
    SET expires_at = GREATEST(public.admin_revoked_tokens.expires_at, EXCLUDED.expires_at),
        reason = EXCLUDED.reason,
        revoked_at = EXCLUDED.revoked_at;

  -- Opportunistic bounded cleanup of expired entries
  DELETE FROM public.admin_revoked_tokens
  WHERE jti_hash IN (
    SELECT jti_hash
    FROM public.admin_revoked_tokens
    WHERE expires_at < v_now
    ORDER BY expires_at ASC
    LIMIT 100
  );

  RETURN jsonb_build_object('ok', true, 'revokedAt', v_now);
END;
$$;

-- 4. RPC: Check whether an admin token JTI hash is persistently revoked
CREATE OR REPLACE FUNCTION public.rpc_check_admin_token_revoked(
  p_jti_hash TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_exists BOOLEAN := false;
BEGIN
  IF p_jti_hash IS NULL OR p_jti_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid jti_hash: expected 64-char lowercase hex SHA-256'
      USING ERRCODE = '22023';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.admin_revoked_tokens
    WHERE jti_hash = p_jti_hash
      AND expires_at > NOW()
  ) INTO v_exists;

  RETURN jsonb_build_object('ok', true, 'revoked', v_exists);
END;
$$;

-- 5. RPC: Atomically change admin password, bump sessionVersion, set
--    sessionsInvalidatedAt, optionally revoke caller token, and write audit log
CREATE OR REPLACE FUNCTION public.rpc_change_admin_password_and_revoke(
  p_expected_hash TEXT,
  p_new_creds JSONB,
  p_caller_jti_hash TEXT DEFAULT NULL,
  p_caller_expires_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_now_ms BIGINT := floor(extract(epoch FROM v_now) * 1000)::bigint;
  v_existing JSONB;
  v_current_hash TEXT;
  v_current_version INT;
  v_next_version INT;
  v_merged_creds JSONB;
BEGIN
  IF p_expected_hash IS NULL OR btrim(p_expected_hash) = '' THEN
    RAISE EXCEPTION 'Expected current password hash is required'
      USING ERRCODE = '22023';
  END IF;

  IF p_new_creds IS NULL OR jsonb_typeof(p_new_creds) <> 'object'
     OR COALESCE(p_new_creds->>'passwordHash', '') = ''
     OR COALESCE(p_new_creds->>'salt', '') = '' THEN
    RAISE EXCEPTION 'Invalid new admin credentials payload'
      USING ERRCODE = '22023';
  END IF;

  SET LOCAL lock_timeout = '5s';
  -- Dedicated auth lock (independent of system:maintenance to avoid deadlocks with P0-4.3)
  PERFORM pg_advisory_xact_lock(public.hash_lock_key_to_bigint('auth:admin_credentials'));

  SELECT data INTO v_existing
  FROM public.battery_metadata
  WHERE key = 'admin_credentials'
  FOR UPDATE;

  IF v_existing IS NULL THEN
    RAISE EXCEPTION 'Admin credentials are not configured'
      USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
  END IF;

  v_current_hash := v_existing->>'passwordHash';
  IF v_current_hash IS DISTINCT FROM p_expected_hash THEN
    RAISE EXCEPTION 'Admin credentials were concurrently modified'
      USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
  END IF;

  v_current_version := COALESCE(NULLIF(v_existing->>'sessionVersion', '')::int, 1);
  v_next_version := v_current_version + 1;

  v_merged_creds := p_new_creds || jsonb_build_object(
    'sessionVersion', v_next_version,
    'sessionsInvalidatedAt', v_now_ms,
    'updatedAt', v_now
  );

  UPDATE public.battery_metadata
  SET data = v_merged_creds,
      updated_at = v_now
  WHERE key = 'admin_credentials';

  IF p_caller_jti_hash IS NOT NULL AND p_caller_jti_hash <> '' THEN
    IF p_caller_jti_hash !~ '^[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'Invalid caller jti_hash format'
        USING ERRCODE = '22023';
    END IF;
    INSERT INTO public.admin_revoked_tokens (jti_hash, expires_at, reason, revoked_at)
    VALUES (
      p_caller_jti_hash,
      COALESCE(p_caller_expires_at, v_now + interval '12 hours'),
      'password_change',
      v_now
    )
    ON CONFLICT (jti_hash) DO UPDATE
      SET expires_at = GREATEST(public.admin_revoked_tokens.expires_at, EXCLUDED.expires_at),
          reason = EXCLUDED.reason,
          revoked_at = EXCLUDED.revoked_at;
  END IF;

  INSERT INTO public.audit_logs (action, details)
  VALUES (
    'ADMIN_PASSWORD_CHANGED',
    jsonb_build_object(
      'timestamp', v_now,
      'sessionVersion', v_next_version,
      'sessionsInvalidated', true
    )
  );

  RETURN jsonb_build_object(
    'ok', true,
    'sessionVersion', v_next_version,
    'sessionsInvalidatedAt', v_now_ms,
    'updatedAt', v_now
  );
END;
$$;

-- 6. RPC: Atomic cross-instance rate limiter bucket increment/reset
CREATE OR REPLACE FUNCTION public.rpc_check_rate_limit(
  p_bucket_key TEXT,
  p_window_ms BIGINT,
  p_max_requests INT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_count INT;
  v_reset_at TIMESTAMPTZ;
  v_retry_after INT;
  v_new_reset_at TIMESTAMPTZ;
BEGIN
  IF p_bucket_key IS NULL OR btrim(p_bucket_key) = '' OR char_length(p_bucket_key) > 160 THEN
    RAISE EXCEPTION 'Invalid rate limit bucket key'
      USING ERRCODE = '22023';
  END IF;
  IF p_window_ms IS NULL OR p_window_ms <= 0 OR p_window_ms > 86400000 THEN
    RAISE EXCEPTION 'Invalid rate limit window_ms'
      USING ERRCODE = '22023';
  END IF;
  IF p_max_requests IS NULL OR p_max_requests <= 0 OR p_max_requests > 10000 THEN
    RAISE EXCEPTION 'Invalid rate limit max_requests'
      USING ERRCODE = '22023';
  END IF;

  v_new_reset_at := v_now + (p_window_ms || ' milliseconds')::interval;

  INSERT INTO public.api_rate_limits (bucket_key, window_count, reset_at, updated_at)
  VALUES (p_bucket_key, 1, v_new_reset_at, v_now)
  ON CONFLICT (bucket_key) DO UPDATE
    SET window_count = CASE
          WHEN public.api_rate_limits.reset_at <= v_now THEN 1
          ELSE public.api_rate_limits.window_count + 1
        END,
        reset_at = CASE
          WHEN public.api_rate_limits.reset_at <= v_now THEN v_new_reset_at
          ELSE public.api_rate_limits.reset_at
        END,
        updated_at = v_now
  RETURNING window_count, reset_at INTO v_count, v_reset_at;

  -- Opportunistic bounded cleanup of expired buckets
  DELETE FROM public.api_rate_limits
  WHERE bucket_key IN (
    SELECT bucket_key
    FROM public.api_rate_limits
    WHERE reset_at < v_now
    ORDER BY reset_at ASC
    LIMIT 100
  );

  v_retry_after := GREATEST(1, ceil(extract(epoch FROM (v_reset_at - v_now)))::int);

  RETURN jsonb_build_object(
    'ok', true,
    'allowed', v_count <= p_max_requests,
    'count', v_count,
    'retryAfterSeconds', v_retry_after,
    'resetAt', v_reset_at
  );
END;
$$;

-- 7. Strict service_role-only function privileges
REVOKE ALL ON FUNCTION public.rpc_revoke_admin_token(TEXT, TIMESTAMPTZ, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_check_admin_token_revoked(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_change_admin_password_and_revoke(TEXT, JSONB, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_check_rate_limit(TEXT, BIGINT, INT) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.rpc_revoke_admin_token(TEXT, TIMESTAMPTZ, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_check_admin_token_revoked(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_change_admin_password_and_revoke(TEXT, JSONB, TEXT, TIMESTAMPTZ) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_check_rate_limit(TEXT, BIGINT, INT) TO service_role;

NOTIFY pgrst, 'reload schema';

-- =============================================================================
-- READ-ONLY VERIFICATION SQL (run manually in staging after applying)
-- =============================================================================
-- SELECT tablename, rowsecurity
-- FROM pg_tables
-- WHERE schemaname = 'public'
--   AND tablename IN ('admin_revoked_tokens', 'api_rate_limits');
--
-- SELECT p.proname,
--        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
--        has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
--        has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role_exec
-- FROM pg_proc p
-- JOIN pg_namespace n ON n.oid = p.pronamespace
-- WHERE n.nspname = 'public'
--   AND p.proname IN (
--     'rpc_revoke_admin_token',
--     'rpc_check_admin_token_revoked',
--     'rpc_change_admin_password_and_revoke',
--     'rpc_check_rate_limit'
--   )
-- ORDER BY p.proname;
