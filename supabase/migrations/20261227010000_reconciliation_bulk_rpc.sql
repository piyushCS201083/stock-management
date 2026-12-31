-- =============================================================================
-- V1.4 P0-4.3: Atomic Transactional Bulk Reconciliation RPC (Additive, Idempotent)
-- Volmo Stock Management System
--
-- Moves the complete Supabase bulk serial-stock reconciliation operation into
-- ONE PostgreSQL transaction executed server-side via service_role:
--   1. Deterministic canonical SHA-256 advisory locks (matches Node.js
--      hashLockKeyToBigInt() in server/db.ts so direct PG and Supabase REST
--      instances serialize on identical lock IDs).
--   2. Database-enforced idempotency on (report_id, discrepancy_id) via
--      public.reconciliation_correction_audits UNIQUE constraint.
--   3. Targeted SELECT ... FOR UPDATE row locking and stale-data revalidation
--      on ONLY the exact rows/keys being modified (never deletes or overwrites
--      unrelated concurrent records).
--   4. Atomic commit/rollback of:
--        - public.battery_serials (targeted UPDATE / DELETE)
--        - public.stock_records (targeted INSERT/UPDATE)
--        - public.battery_metadata (targeted locked INSERT/UPDATE)
--        - public.reconciliation_correction_audits (strict INSERT)
--        - public.sync_tombstones (strict INSERT)
--
-- Prerequisites:
--   - 20261122000000_init_stock_register.sql
--   - 20261223020000_keyset_sync_rpc_and_audit.sql
--   - 20261227000000_reconciliation_correction_audit.sql
--
-- Safe to run repeatedly via `supabase db push` or Supabase Dashboard -> SQL Editor.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Advisory lock hash helper matching Node.js hashLockKeyToBigInt(key)
--    Uses PostgreSQL built-in sha256(bytea) — no external extensions required.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.hash_lock_key_to_bigint(p_key TEXT)
RETURNS BIGINT
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT (
    ((get_byte(h, 0)::bigint) << 56) |
    ((get_byte(h, 1)::bigint) << 48) |
    ((get_byte(h, 2)::bigint) << 40) |
    ((get_byte(h, 3)::bigint) << 32) |
    ((get_byte(h, 4)::bigint) << 24) |
    ((get_byte(h, 5)::bigint) << 16) |
    ((get_byte(h, 6)::bigint) << 8)  |
    (get_byte(h, 7)::bigint)
  )
  FROM (SELECT sha256(convert_to(COALESCE(p_key, ''), 'UTF8')) AS h) s;
$$;

-- -----------------------------------------------------------------------------
-- 2. Atomic bulk reconciliation transaction RPC
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_apply_reconciliation_bulk(
  p_payload JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_audit JSONB;
  v_correction_id TEXT;
  v_report_id TEXT;
  v_discrepancy_id TEXT;
  v_lock_key TEXT;
  v_item JSONB;
  v_key TEXT;
  v_expected_exists BOOLEAN;
  v_expected_data JSONB;
  v_new_data JSONB;
  v_current_data JSONB;
  v_found BOOLEAN;
  v_battery_updated INT := 0;
  v_battery_deleted INT := 0;
  v_stock_upserted INT := 0;
  v_metadata_upserted INT := 0;
  v_tombstones_inserted INT := 0;
  v_now TIMESTAMPTZ := NOW();
  v_deleted_at TIMESTAMPTZ;
BEGIN
  -- 0. Basic payload validation
  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'Invalid reconciliation payload: expected JSON object'
      USING ERRCODE = '22023';
  END IF;

  v_audit := p_payload->'auditRecord';
  IF v_audit IS NULL OR jsonb_typeof(v_audit) <> 'object' THEN
    RAISE EXCEPTION 'Invalid reconciliation payload: missing auditRecord'
      USING ERRCODE = '22023';
  END IF;

  v_correction_id := NULLIF(btrim(COALESCE(v_audit->>'correctionId', '')), '');
  v_report_id := NULLIF(btrim(COALESCE(v_audit->>'reportId', '')), '');
  v_discrepancy_id := NULLIF(btrim(COALESCE(v_audit->>'discrepancyId', '')), '');

  IF v_correction_id IS NULL OR v_report_id IS NULL OR v_discrepancy_id IS NULL THEN
    RAISE EXCEPTION 'Invalid reconciliation auditRecord: correctionId, reportId, and discrepancyId are required'
      USING ERRCODE = '22023';
  END IF;

  -- 1. Acquire canonical sorted transaction-scoped advisory locks
  --    Matches sortDbLockKeysCanonical() + hashLockKeyToBigInt() in server/db.ts
  FOR v_lock_key IN
    SELECT elem
    FROM (
      SELECT DISTINCT elem
      FROM jsonb_array_elements_text(
        COALESCE(p_payload->'lockKeys', '["reconciliation:bulk"]'::jsonb)
      ) AS elem
      WHERE elem IS NOT NULL AND btrim(elem) <> ''
    ) AS lock_keys
    ORDER BY
      CASE elem
        WHEN 'system:full_restore' THEN 0
        WHEN 'meta:branch_transfers' THEN 1
        WHEN 'atomic:charger_box_store' THEN 2
        WHEN 'meta:charger_ledgers' THEN 3
        WHEN 'meta:charger_serials' THEN 4
        ELSE 100
      END ASC,
      elem ASC
  LOOP
    PERFORM pg_advisory_xact_lock(public.hash_lock_key_to_bigint(v_lock_key));
  END LOOP;

  -- 2. Database-enforced idempotency check (backed by UNIQUE constraint on table)
  IF EXISTS (
    SELECT 1
    FROM public.reconciliation_correction_audits
    WHERE report_id = v_report_id
      AND discrepancy_id = v_discrepancy_id
  ) THEN
    RAISE EXCEPTION 'Duplicate reconciliation correction audit for report % and discrepancy %',
      v_report_id, v_discrepancy_id
      USING ERRCODE = '23505', DETAIL = 'DUPLICATE_RECONCILIATION_CORRECTION';
  END IF;

  -- 3. Lock & revalidate ONLY exact affected rows BEFORE mutating anything.
  --    Any concurrent change or deletion raises 40001 (serialization_failure),
  --    rolling back the entire transaction without touching unrelated rows.

  -- 3a. Validate battery_serials updates (sorted by serial_no to prevent lock inversion)
  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(COALESCE(p_payload->'batterySerialUpdates', '[]'::jsonb)) AS elem
    ORDER BY elem->>'serialNo' ASC
  LOOP
    v_key := v_item->>'serialNo';
    v_expected_data := v_item->'expectedData';
    IF v_key IS NULL OR btrim(v_key) = '' THEN
      RAISE EXCEPTION 'Invalid batterySerialUpdates entry: missing serialNo'
        USING ERRCODE = '22023';
    END IF;

    SELECT bs.data INTO v_current_data
    FROM public.battery_serials bs
    WHERE bs.serial_no = v_key
    FOR UPDATE;
    v_found := FOUND;

    IF NOT v_found OR v_current_data IS DISTINCT FROM v_expected_data THEN
      RAISE EXCEPTION 'Stale or concurrently modified battery serial: %', v_key
        USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
    END IF;
  END LOOP;

  -- 3b. Validate battery_serials deletes
  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(COALESCE(p_payload->'batterySerialDeletes', '[]'::jsonb)) AS elem
    ORDER BY elem->>'serialNo' ASC
  LOOP
    v_key := v_item->>'serialNo';
    v_expected_data := v_item->'expectedData';
    IF v_key IS NULL OR btrim(v_key) = '' THEN
      RAISE EXCEPTION 'Invalid batterySerialDeletes entry: missing serialNo'
        USING ERRCODE = '22023';
    END IF;

    SELECT bs.data INTO v_current_data
    FROM public.battery_serials bs
    WHERE bs.serial_no = v_key
    FOR UPDATE;
    v_found := FOUND;

    IF NOT v_found OR v_current_data IS DISTINCT FROM v_expected_data THEN
      RAISE EXCEPTION 'Stale or concurrently modified battery serial before delete: %', v_key
        USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
    END IF;
  END LOOP;

  -- 3c. Validate stock_records upserts (actual table name: public.stock_records)
  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(COALESCE(p_payload->'stockRecordUpserts', '[]'::jsonb)) AS elem
    ORDER BY elem->>'date' ASC
  LOOP
    v_key := v_item->>'date';
    v_expected_exists := COALESCE((v_item->>'expectedExists')::boolean, false);
    v_expected_data := v_item->'expectedData';
    IF v_key IS NULL OR btrim(v_key) = '' THEN
      RAISE EXCEPTION 'Invalid stockRecordUpserts entry: missing date key'
        USING ERRCODE = '22023';
    END IF;

    SELECT sr.data INTO v_current_data
    FROM public.stock_records sr
    WHERE sr.date = v_key
    FOR UPDATE;
    v_found := FOUND;

    IF v_expected_exists THEN
      IF NOT v_found OR v_current_data IS DISTINCT FROM v_expected_data THEN
        RAISE EXCEPTION 'Stale or concurrently modified stock record: %', v_key
          USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
      END IF;
    ELSE
      IF v_found THEN
        RAISE EXCEPTION 'Stock record inserted concurrently: %', v_key
          USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
      END IF;
    END IF;
  END LOOP;

  -- 3d. Validate battery_metadata upserts (charger/vehicle/component maps, branch_transfers)
  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(COALESCE(p_payload->'metadataUpserts', '[]'::jsonb)) AS elem
    ORDER BY elem->>'key' ASC
  LOOP
    v_key := v_item->>'key';
    v_expected_exists := COALESCE((v_item->>'expectedExists')::boolean, false);
    v_expected_data := v_item->'expectedData';
    IF v_key IS NULL OR btrim(v_key) = '' THEN
      RAISE EXCEPTION 'Invalid metadataUpserts entry: missing key'
        USING ERRCODE = '22023';
    END IF;

    SELECT bm.data INTO v_current_data
    FROM public.battery_metadata bm
    WHERE bm.key = v_key
    FOR UPDATE;
    v_found := FOUND;

    IF v_expected_exists THEN
      IF NOT v_found OR v_current_data IS DISTINCT FROM v_expected_data THEN
        RAISE EXCEPTION 'Stale or concurrently modified metadata key: %', v_key
          USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
      END IF;
    ELSE
      IF v_found THEN
        RAISE EXCEPTION 'Metadata key inserted concurrently: %', v_key
          USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
      END IF;
    END IF;
  END LOOP;

  -- 4. Apply targeted inventory mutations (ALL inside this single transaction)
  --    STRICT OPTIMISTIC CONCURRENCY:
  --      - Existing rows use conditional UPDATE/DELETE matching v_expected_data.
  --      - Missing rows use plain INSERT (NO ON CONFLICT DO UPDATE!) so any
  --        concurrent insertion between step 3 and step 4 raises unique_violation
  --        (23505), which is converted to 40001 / CONFLICT_CONCURRENT_INSERT and
  --        rolls back the entire transaction cleanly.

  -- 4a. battery_serials updates (conditional on expected state)
  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(COALESCE(p_payload->'batterySerialUpdates', '[]'::jsonb)) AS elem
    ORDER BY elem->>'serialNo' ASC
  LOOP
    v_key := v_item->>'serialNo';
    v_expected_data := v_item->'expectedData';
    v_new_data := v_item->'data';
    UPDATE public.battery_serials
    SET data = v_new_data,
        updated_at = v_now
    WHERE serial_no = v_key
      AND data IS NOT DISTINCT FROM v_expected_data;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Stale or concurrently modified battery serial during update: %', v_key
        USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
    END IF;
    v_battery_updated := v_battery_updated + 1;
  END LOOP;

  -- 4b. battery_serials deletes (conditional on expected state)
  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(COALESCE(p_payload->'batterySerialDeletes', '[]'::jsonb)) AS elem
    ORDER BY elem->>'serialNo' ASC
  LOOP
    v_key := v_item->>'serialNo';
    v_expected_data := v_item->'expectedData';
    DELETE FROM public.battery_serials
    WHERE serial_no = v_key
      AND data IS NOT DISTINCT FROM v_expected_data;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Stale or concurrently modified battery serial during delete: %', v_key
        USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
    END IF;
    v_battery_deleted := v_battery_deleted + 1;
  END LOOP;

  -- 4c. stock_records mutations (NO ON CONFLICT DO UPDATE!)
  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(COALESCE(p_payload->'stockRecordUpserts', '[]'::jsonb)) AS elem
    ORDER BY elem->>'date' ASC
  LOOP
    v_key := v_item->>'date';
    v_expected_exists := COALESCE((v_item->>'expectedExists')::boolean, false);
    v_expected_data := v_item->'expectedData';
    v_new_data := v_item->'data';
    IF v_expected_exists THEN
      UPDATE public.stock_records
      SET data = v_new_data,
          updated_at = v_now
      WHERE date = v_key
        AND data IS NOT DISTINCT FROM v_expected_data;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Stale or concurrently modified stock record during update: %', v_key
          USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
      END IF;
    ELSE
      BEGIN
        INSERT INTO public.stock_records (date, data, updated_at)
        VALUES (v_key, v_new_data, v_now);
      EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'Stock record inserted concurrently before mutation: %', v_key
          USING ERRCODE = '40001', DETAIL = 'CONFLICT_CONCURRENT_INSERT';
      END;
    END IF;
    v_stock_upserted := v_stock_upserted + 1;
  END LOOP;

  -- 4d. battery_metadata mutations (NO ON CONFLICT DO UPDATE!)
  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(COALESCE(p_payload->'metadataUpserts', '[]'::jsonb)) AS elem
    ORDER BY elem->>'key' ASC
  LOOP
    v_key := v_item->>'key';
    v_expected_exists := COALESCE((v_item->>'expectedExists')::boolean, false);
    v_expected_data := v_item->'expectedData';
    v_new_data := v_item->'data';
    IF v_expected_exists THEN
      UPDATE public.battery_metadata
      SET data = v_new_data,
          updated_at = v_now
      WHERE key = v_key
        AND data IS NOT DISTINCT FROM v_expected_data;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Stale or concurrently modified metadata key during update: %', v_key
          USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
      END IF;
    ELSE
      BEGIN
        INSERT INTO public.battery_metadata (key, data, updated_at)
        VALUES (v_key, v_new_data, v_now);
      EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'Metadata key inserted concurrently before mutation: %', v_key
          USING ERRCODE = '40001', DETAIL = 'CONFLICT_CONCURRENT_INSERT';
      END;
    END IF;
    v_metadata_upserted := v_metadata_upserted + 1;
  END LOOP;

  -- 5. Mandatory strict audit record insert (same transaction)
  INSERT INTO public.reconciliation_correction_audits (
    correction_id,
    report_id,
    discrepancy_id,
    category,
    model_id,
    model_name,
    serial_no,
    action,
    original_values,
    corrected_values,
    admin_user_id,
    approved_at,
    corrected_at,
    reason,
    related_transaction_ref,
    snapshot_version
  ) VALUES (
    v_correction_id,
    v_report_id,
    v_discrepancy_id,
    COALESCE(v_audit->>'category', 'battery'),
    COALESCE(v_audit->>'modelId', 'bulk'),
    COALESCE(v_audit->>'modelName', 'Bulk Excess Serial Cleanup'),
    NULLIF(v_audit->>'serialNo', ''),
    COALESCE(v_audit->>'action', 'bulk_excess_serial_cleanup'),
    COALESCE(v_audit->'originalValues', '{}'::jsonb),
    COALESCE(v_audit->'correctedValues', '{}'::jsonb),
    COALESCE(v_audit->>'adminUserId', 'admin'),
    COALESCE((v_audit->>'approvedAt')::timestamptz, v_now),
    COALESCE((v_audit->>'correctedAt')::timestamptz, v_now),
    COALESCE(v_audit->>'reason', 'Admin-confirmed bulk excess/zero-stock serial reconciliation'),
    NULLIF(v_audit->>'relatedTransactionRef', ''),
    COALESCE(v_audit->>'snapshotVersion', 'direct')
  );

  -- 6. Mandatory sync tombstones insert (same transaction — any error rolls back
  --    ALL mutations AND the audit record inserted above!)
  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(COALESCE(p_payload->'tombstones', '[]'::jsonb)) AS elem
  LOOP
    v_deleted_at := COALESCE((v_item->>'deletedAt')::timestamptz, v_now);
    INSERT INTO public.sync_tombstones (
      entity_type,
      entity_key,
      branch_id,
      category,
      deleted_at,
      metadata
    ) VALUES (
      v_item->>'entityType',
      v_item->>'entityKey',
      NULLIF(v_item->>'branchId', ''),
      NULLIF(v_item->>'category', ''),
      v_deleted_at,
      jsonb_build_object(
        'source', 'reconciliation_bulk',
        'correctionId', v_correction_id,
        'reportId', v_report_id
      )
    );
    v_tombstones_inserted := v_tombstones_inserted + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'correctionId', v_correction_id,
    'reportId', v_report_id,
    'discrepancyId', v_discrepancy_id,
    'batteryUpdated', v_battery_updated,
    'batteryDeleted', v_battery_deleted,
    'stockUpserted', v_stock_upserted,
    'metadataUpserted', v_metadata_upserted,
    'tombstonesInserted', v_tombstones_inserted,
    'committedAt', v_now
  );
END;
$$;

-- Restrict RPC execution strictly to service_role (never anon/authenticated/PUBLIC)
REVOKE ALL ON FUNCTION public.hash_lock_key_to_bigint(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_apply_reconciliation_bulk(JSONB) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.hash_lock_key_to_bigint(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_apply_reconciliation_bulk(JSONB) TO service_role;

-- Refresh PostgREST schema cache so the new RPC is immediately callable
NOTIFY pgrst, 'reload schema';

-- =============================================================================
-- VERIFICATION SQL (run manually after applying migration; read-only)
-- =============================================================================
-- SELECT routine_name, security_type
-- FROM information_schema.routines
-- WHERE routine_schema = 'public'
--   AND routine_name IN ('hash_lock_key_to_bigint', 'rpc_apply_reconciliation_bulk')
-- ORDER BY routine_name;
--
-- SELECT grantee, privilege_type
-- FROM information_schema.routine_privileges
-- WHERE routine_schema = 'public'
--   AND routine_name = 'rpc_apply_reconciliation_bulk';
--
-- =============================================================================
-- ROLLBACK SQL (run ONLY if reverting this migration; preserves ALL data)
-- =============================================================================
-- DROP FUNCTION IF EXISTS public.rpc_apply_reconciliation_bulk(JSONB);
-- DROP FUNCTION IF EXISTS public.hash_lock_key_to_bigint(TEXT);
-- NOTIFY pgrst, 'reload schema';
