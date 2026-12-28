-- =============================================================================
-- V1.4.0-alpha P0-5 Follow-up (Forward Migration): Enforce Rank 0 Shared
-- system:maintenance Lock in rpc_change_admin_password_and_revoke
-- Volmo Stock Management System
--
-- Prerequisites:
--   All prior migrations through:
--   20261228010000_p0_5_admin_security_hardening.sql
--
-- Why this forward migration is required:
--   admin_credentials lives inside public.battery_metadata, which is locked by
--   full restore / maintenance operations (LOCK TABLE stock_records,
--   battery_serials, battery_metadata IN SHARE ROW EXCLUSIVE MODE in direct PG
--   mode, and exclusive system:maintenance locks in factory reset / restore
--   RPCs). admin_credentials is NOT exempt from Rank 0 maintenance-lock rules.
--
--   Lock ordering (strict DAG — deadlock-free):
--     - Maintenance ops (reset/restore):
--         Rank 0: system:maintenance (EXCLUSIVE)
--         Rank 1: system:full_restore (EXCLUSIVE)
--     - Password change (this RPC & server/db.ts direct PG path):
--         Rank 0: system:maintenance (SHARED via assert_maintenance_lock_shared())
--         Rank 1: auth:admin_credentials (EXCLUSIVE)
--         Rank 2: row lock FOR UPDATE on battery_metadata WHERE key = 'admin_credentials'
--
--   Do NOT modify 20261228010000 or any prior P0-4.3 migration.
-- =============================================================================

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
  -- Rank 0: shared system:maintenance lock FIRST (fails fast with 40001 /
  -- DETAIL 'MAINTENANCE_LOCK_ACTIVE' if any reset or full restore is active).
  PERFORM public.assert_maintenance_lock_shared();
  -- Rank 1: dedicated auth serialization lock (preserved).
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

REVOKE ALL ON FUNCTION public.rpc_change_admin_password_and_revoke(TEXT, JSONB, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_change_admin_password_and_revoke(TEXT, JSONB, TEXT, TIMESTAMPTZ) TO service_role;

NOTIFY pgrst, 'reload schema';

-- =============================================================================
-- READ-ONLY VERIFICATION SQL (run manually in staging after applying)
-- =============================================================================
-- SELECT p.proname,
--        p.prosrc LIKE '%assert_maintenance_lock_shared%' AS checks_maintenance_lock,
--        p.prosrc LIKE '%auth:admin_credentials%' AS acquires_auth_lock,
--        position('assert_maintenance_lock_shared' in p.prosrc)
--          < position('auth:admin_credentials' in p.prosrc) AS rank0_before_rank1,
--        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
--        has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
--        has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role_exec
-- FROM pg_proc p
-- JOIN pg_namespace n ON n.oid = p.pronamespace
-- WHERE n.nspname = 'public'
--   AND p.proname = 'rpc_change_admin_password_and_revoke';
