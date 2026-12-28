-- =============================================================================
-- V1.4 P0-4.3 (Forward Migration): Atomic Charger-Box Clearing on Factory Reset
-- & Expanded Protected Metadata Guards (service_role-only, Idempotent)
-- Volmo Stock Management System
--
-- Prerequisites:
--   All prior migrations through:
--   20261227030000_atomic_maintenance_and_individual_reconciliation_rpc.sql
--
-- Why a NEW forward migration:
--   Supabase migration tracking skips previously applied migration versions.
--   Do NOT modify 20261227030000 after it has been applied anywhere. Apply this
--   forward migration instead to upgrade:
--     1. public.rpc_factory_reset_all(JSONB)
--          - Explicitly clears charger_boxes ('{}') and charger_box_transactions
--            ('[]') atomically inside the exclusive system:maintenance lock.
--          - Rejects overwriting session_signing_secrets and
--            backup_schedule_meta alongside existing protected keys.
--     2. public.rpc_factory_reset_category(JSONB)
--          - Rejects overwriting session_signing_secrets and
--            backup_schedule_meta alongside existing protected/managed keys.
--     3. public.rpc_restore_full_snapshot(JSONB)
--          - Rejects overwriting session_signing_secrets and
--            backup_schedule_meta alongside admin_credentials,
--            branch_credentials, session_secrets, reset_epoch, reset_date_ist,
--            and backup_meta.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.rpc_factory_reset_all(
  p_payload JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_reset_epoch TEXT;
  v_today_ist TEXT;
  v_item JSONB;
  v_key TEXT;
  v_data JSONB;
  v_stock_count INT := 0;
  v_meta_count INT := 0;
BEGIN
  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'Invalid factory reset payload: expected JSON object'
      USING ERRCODE = '22023';
  END IF;

  v_reset_epoch := NULLIF(btrim(COALESCE(p_payload->>'resetEpoch', '')), '');
  v_today_ist := NULLIF(btrim(COALESCE(p_payload->>'todayIST', '')), '');
  IF v_reset_epoch IS NULL OR v_today_ist IS NULL THEN
    RAISE EXCEPTION 'Invalid factory reset payload: resetEpoch and todayIST are required'
      USING ERRCODE = '22023';
  END IF;

  -- Reject any attempt to overwrite protected auth/config metadata keys
  FOR v_item IN
    SELECT elem FROM jsonb_array_elements(COALESCE(p_payload->'metadataEntries', '[]'::jsonb)) AS elem
  LOOP
    v_key := v_item->>'key';
    IF v_key IN (
      'admin_credentials',
      'branch_credentials',
      'session_secrets',
      'session_signing_secrets',
      'backup_meta',
      'backup_schedule_meta'
    ) THEN
      RAISE EXCEPTION 'Factory reset is not allowed to overwrite protected metadata key: %', v_key
        USING ERRCODE = '22023';
    END IF;
  END LOOP;

  SET LOCAL lock_timeout = '5s';
  PERFORM pg_advisory_xact_lock(public.hash_lock_key_to_bigint('system:maintenance'));
  PERFORM pg_advisory_xact_lock(public.hash_lock_key_to_bigint('system:full_restore'));

  DELETE FROM public.stock_records;
  DELETE FROM public.battery_serials;
  DELETE FROM public.audit_logs;

  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(COALESCE(p_payload->'stockRecords', '[]'::jsonb)) AS elem
    ORDER BY elem->>'date' ASC
  LOOP
    v_key := v_item->>'date';
    v_data := v_item->'data';
    INSERT INTO public.stock_records (date, data, updated_at)
    VALUES (v_key, v_data, v_now);
    v_stock_count := v_stock_count + 1;
  END LOOP;

  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(COALESCE(p_payload->'metadataEntries', '[]'::jsonb)) AS elem
    ORDER BY elem->>'key' ASC
  LOOP
    v_key := v_item->>'key';
    v_data := v_item->'data';
    INSERT INTO public.battery_metadata (key, data, updated_at)
    VALUES (v_key, v_data, v_now)
    ON CONFLICT (key) DO UPDATE
      SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at;
    v_meta_count := v_meta_count + 1;
  END LOOP;

  -- Explicitly ensure charger box inventory and transaction logs are cleared
  -- atomically under the exclusive maintenance lock even if omitted by a caller.
  INSERT INTO public.battery_metadata (key, data, updated_at)
  VALUES
    ('charger_boxes', '{}'::jsonb, v_now),
    ('charger_box_transactions', '[]'::jsonb, v_now)
  ON CONFLICT (key) DO UPDATE
    SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at;

  INSERT INTO public.audit_logs (action, details)
  VALUES ('FACTORY_RESET', jsonb_build_object('resetEpoch', v_reset_epoch, 'todayIST', v_today_ist));

  RETURN jsonb_build_object(
    'ok', true,
    'resetEpoch', v_reset_epoch,
    'todayIST', v_today_ist,
    'stockRecords', v_stock_count,
    'metadataKeys', v_meta_count,
    'committedAt', v_now
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_factory_reset_category(
  p_payload JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_category TEXT;
  v_today_ist TEXT;
  v_now_iso TEXT;
  v_item JSONB;
  v_key TEXT;
  v_data JSONB;
  v_existing_transfers JSONB;
  v_filtered_transfers JSONB;
BEGIN
  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'Invalid category reset payload: expected JSON object'
      USING ERRCODE = '22023';
  END IF;

  v_category := NULLIF(btrim(COALESCE(p_payload->>'category', '')), '');
  v_today_ist := NULLIF(btrim(COALESCE(p_payload->>'todayIST', '')), '');
  v_now_iso := COALESCE(NULLIF(btrim(COALESCE(p_payload->>'nowIso', '')), ''), v_now::text);

  IF v_category IS NULL OR v_today_ist IS NULL THEN
    RAISE EXCEPTION 'Invalid category reset payload: category and todayIST are required'
      USING ERRCODE = '22023';
  END IF;

  FOR v_item IN
    SELECT elem FROM jsonb_array_elements(COALESCE(p_payload->'metadataEntries', '[]'::jsonb)) AS elem
  LOOP
    v_key := v_item->>'key';
    IF v_key IN (
      'admin_credentials',
      'branch_credentials',
      'session_secrets',
      'session_signing_secrets',
      'backup_meta',
      'backup_schedule_meta',
      'branch_transfers'
    ) THEN
      RAISE EXCEPTION 'Category reset cannot overwrite protected/managed metadata key directly: %', v_key
        USING ERRCODE = '22023';
    END IF;
  END LOOP;

  SET LOCAL lock_timeout = '5s';
  PERFORM pg_advisory_xact_lock(public.hash_lock_key_to_bigint('system:maintenance'));
  PERFORM pg_advisory_xact_lock(public.hash_lock_key_to_bigint('system:full_restore'));

  IF v_category = 'battery' THEN
    DELETE FROM public.stock_records;
    DELETE FROM public.battery_serials;
    FOR v_item IN
      SELECT elem
      FROM jsonb_array_elements(COALESCE(p_payload->'freshBatteryRecords', '[]'::jsonb)) AS elem
      ORDER BY elem->>'date' ASC
    LOOP
      INSERT INTO public.stock_records (date, data, updated_at)
      VALUES (v_item->>'date', v_item->'data', v_now);
    END LOOP;
  END IF;

  -- Filter branch_transfers inside PostgreSQL (preserves concurrent transfers for other categories)
  SELECT data INTO v_existing_transfers
  FROM public.battery_metadata
  WHERE key = 'branch_transfers'
  FOR UPDATE;

  SELECT COALESCE(jsonb_agg(elem), '[]'::jsonb)
    INTO v_filtered_transfers
  FROM jsonb_array_elements(COALESCE(v_existing_transfers, '[]'::jsonb)) AS elem
  WHERE COALESCE(NULLIF(elem->>'category', ''), 'battery') <> v_category;

  INSERT INTO public.battery_metadata (key, data, updated_at)
  VALUES ('branch_transfers', v_filtered_transfers, v_now)
  ON CONFLICT (key) DO UPDATE
    SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at;

  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(COALESCE(p_payload->'metadataEntries', '[]'::jsonb)) AS elem
    ORDER BY elem->>'key' ASC
  LOOP
    v_key := v_item->>'key';
    v_data := v_item->'data';
    INSERT INTO public.battery_metadata (key, data, updated_at)
    VALUES (v_key, v_data, v_now)
    ON CONFLICT (key) DO UPDATE
      SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at;
  END LOOP;

  -- Explicitly ensure charger box inventory and transaction logs are cleared on charger reset
  -- even if omitted by a caller.
  IF v_category = 'charger' THEN
    INSERT INTO public.battery_metadata (key, data, updated_at)
    VALUES
      ('charger_boxes', '{}'::jsonb, v_now),
      ('charger_box_transactions', '[]'::jsonb, v_now)
    ON CONFLICT (key) DO UPDATE
      SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at;
  END IF;

  INSERT INTO public.audit_logs (action, details)
  VALUES (
    'FACTORY_RESET_CATEGORY',
    jsonb_build_object('category', v_category, 'todayIST', v_today_ist, 'timestamp', v_now_iso)
  );

  RETURN jsonb_build_object(
    'ok', true,
    'category', v_category,
    'todayIST', v_today_ist,
    'committedAt', v_now
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_restore_full_snapshot(
  p_payload JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_mode TEXT;
  v_has_serials BOOLEAN;
  v_item JSONB;
  v_key TEXT;
  v_data JSONB;
  v_stock_written INT := 0;
  v_serials_written INT := 0;
  v_meta_written INT := 0;
  v_tombstones_written INT := 0;
  v_expected_stock_count INT;
  v_expected_serial_count INT;
  v_actual_stock_count INT;
  v_actual_serial_count INT;
  v_safety_sha TEXT;
BEGIN
  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'Invalid restore payload: expected JSON object'
      USING ERRCODE = '22023';
  END IF;

  v_mode := COALESCE(p_payload->>'mode', '');
  IF v_mode NOT IN ('replace', 'merge') THEN
    RAISE EXCEPTION 'Invalid restore mode: expected replace or merge'
      USING ERRCODE = '22023';
  END IF;

  v_has_serials := COALESCE((p_payload->>'hasSerials')::boolean, false);
  v_safety_sha := NULLIF(btrim(COALESCE(p_payload->>'safetyBackupSha256', '')), '');

  -- Never allow backup restore to overwrite excluded auth/config metadata keys
  FOR v_item IN
    SELECT elem FROM jsonb_array_elements(COALESCE(p_payload->'metadataEntries', '[]'::jsonb)) AS elem
  LOOP
    v_key := v_item->>'key';
    IF v_key IN (
      'admin_credentials',
      'branch_credentials',
      'session_secrets',
      'session_signing_secrets',
      'reset_epoch',
      'reset_date_ist',
      'backup_meta',
      'backup_schedule_meta'
    ) THEN
      RAISE EXCEPTION 'Restore is not allowed to overwrite protected metadata key: %', v_key
        USING ERRCODE = '22023';
    END IF;
  END LOOP;

  SET LOCAL lock_timeout = '5s';
  PERFORM pg_advisory_xact_lock(public.hash_lock_key_to_bigint('system:maintenance'));
  PERFORM pg_advisory_xact_lock(public.hash_lock_key_to_bigint('system:full_restore'));

  IF v_mode = 'replace' THEN
    DELETE FROM public.stock_records;
    FOR v_item IN
      SELECT elem
      FROM jsonb_array_elements(COALESCE(p_payload->'stockRecords', '[]'::jsonb)) AS elem
      ORDER BY elem->>'date' ASC
    LOOP
      INSERT INTO public.stock_records (date, data, updated_at)
      VALUES (v_item->>'date', v_item->'data', v_now);
      v_stock_written := v_stock_written + 1;
    END LOOP;
  ELSE
    FOR v_item IN
      SELECT elem
      FROM jsonb_array_elements(COALESCE(p_payload->'stockRecords', '[]'::jsonb)) AS elem
      ORDER BY elem->>'date' ASC
    LOOP
      INSERT INTO public.stock_records (date, data, updated_at)
      VALUES (v_item->>'date', v_item->'data', v_now)
      ON CONFLICT (date) DO UPDATE
        SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at;
      v_stock_written := v_stock_written + 1;
    END LOOP;
  END IF;

  IF v_has_serials THEN
    IF v_mode = 'replace' THEN
      DELETE FROM public.battery_serials;
      FOR v_item IN
        SELECT elem
        FROM jsonb_array_elements(COALESCE(p_payload->'batterySerials', '[]'::jsonb)) AS elem
        ORDER BY elem->>'serialNo' ASC
      LOOP
        INSERT INTO public.battery_serials (serial_no, data, updated_at)
        VALUES (v_item->>'serialNo', v_item->'data', v_now);
        v_serials_written := v_serials_written + 1;
      END LOOP;
    ELSE
      FOR v_item IN
        SELECT elem
        FROM jsonb_array_elements(COALESCE(p_payload->'batterySerials', '[]'::jsonb)) AS elem
        ORDER BY elem->>'serialNo' ASC
      LOOP
        INSERT INTO public.battery_serials (serial_no, data, updated_at)
        VALUES (v_item->>'serialNo', v_item->'data', v_now)
        ON CONFLICT (serial_no) DO UPDATE
          SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at;
        v_serials_written := v_serials_written + 1;
      END LOOP;
    END IF;
  END IF;

  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(COALESCE(p_payload->'metadataEntries', '[]'::jsonb)) AS elem
    ORDER BY elem->>'key' ASC
  LOOP
    v_key := v_item->>'key';
    v_data := v_item->'data';
    INSERT INTO public.battery_metadata (key, data, updated_at)
    VALUES (v_key, v_data, v_now)
    ON CONFLICT (key) DO UPDATE
      SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at;
    v_meta_written := v_meta_written + 1;
  END LOOP;

  -- In-transaction verification before COMMIT
  v_expected_stock_count := NULLIF(p_payload->>'expectedStockCount', '')::int;
  IF v_expected_stock_count IS NOT NULL THEN
    SELECT count(*) INTO v_actual_stock_count FROM public.stock_records;
    IF v_actual_stock_count <> v_expected_stock_count THEN
      RAISE EXCEPTION 'Post-restore stock_records count mismatch (expected %, actual %)',
        v_expected_stock_count, v_actual_stock_count
        USING ERRCODE = '22000';
    END IF;
  END IF;

  v_expected_serial_count := NULLIF(p_payload->>'expectedSerialCount', '')::int;
  IF v_has_serials AND v_expected_serial_count IS NOT NULL THEN
    SELECT count(*) INTO v_actual_serial_count FROM public.battery_serials;
    IF v_actual_serial_count <> v_expected_serial_count THEN
      RAISE EXCEPTION 'Post-restore battery_serials count mismatch (expected %, actual %)',
        v_expected_serial_count, v_actual_serial_count
        USING ERRCODE = '22000';
    END IF;
  END IF;

  -- Mandatory audit log entry in the SAME transaction
  INSERT INTO public.audit_logs (action, details)
  VALUES (
    'DATABASE_RESTORE',
    jsonb_build_object(
      'mode', v_mode,
      'stockWritten', v_stock_written,
      'serialsWritten', v_serials_written,
      'metadataWritten', v_meta_written,
      'safetyBackupSha256', v_safety_sha,
      'committedAt', v_now
    )
  );

  -- Optional tombstones in the SAME transaction
  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(COALESCE(p_payload->'tombstones', '[]'::jsonb)) AS elem
  LOOP
    INSERT INTO public.sync_tombstones (
      entity_type, entity_key, branch_id, category, deleted_at, metadata
    ) VALUES (
      v_item->>'entityType',
      v_item->>'entityKey',
      NULLIF(v_item->>'branchId', ''),
      NULLIF(v_item->>'category', ''),
      COALESCE((v_item->>'deletedAt')::timestamptz, v_now),
      jsonb_build_object('source', 'database_restore', 'mode', v_mode)
    );
    v_tombstones_written := v_tombstones_written + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'mode', v_mode,
    'stockWritten', v_stock_written,
    'serialsWritten', v_serials_written,
    'metadataWritten', v_meta_written,
    'tombstonesWritten', v_tombstones_written,
    'committedAt', v_now
  );
END;
$$;

-- Enforce service_role-only execution privileges
REVOKE ALL ON FUNCTION public.rpc_factory_reset_all(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_factory_reset_category(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_restore_full_snapshot(JSONB) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.rpc_factory_reset_all(JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_factory_reset_category(JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_restore_full_snapshot(JSONB) TO service_role;

NOTIFY pgrst, 'reload schema';

-- =============================================================================
-- VERIFICATION SQL (run manually on staging after applying migration; read-only)
-- =============================================================================
-- SELECT p.proname,
--        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
--        has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
--        has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role_exec,
--        p.prosrc LIKE '%charger_boxes%' AS has_charger_boxes_reset,
--        p.prosrc LIKE '%session_signing_secrets%' AS protects_session_signing_secrets,
--        p.prosrc LIKE '%backup_schedule_meta%' AS protects_backup_schedule_meta
-- FROM pg_proc p
-- JOIN pg_namespace n ON n.oid = p.pronamespace
-- WHERE n.nspname = 'public'
--   AND p.proname IN (
--     'rpc_factory_reset_all',
--     'rpc_factory_reset_category',
--     'rpc_restore_full_snapshot'
--   )
-- ORDER BY p.proname;
