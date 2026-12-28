-- =============================================================================
-- V1.4 P0-4.3 (Round 3): Atomic Individual Reconciliation, Shared Maintenance
-- Lock, Factory Reset RPCs, Full Snapshot Restore RPC, and Negative-Stock
-- Cleanup RPC (Additive, Idempotent, service_role-only)
-- Volmo Stock Management System
--
-- Prerequisites (run in order):
--   1. 20261122000000_init_stock_register.sql
--   2. 20261223000000_optimization_indexes_and_tombstones.sql
--   3. 20261223010000_second_stage_tombstones_and_indexes.sql
--   4. 20261223020000_keyset_sync_rpc_and_audit.sql
--   5. 20261224000000_charger_box_inventory.sql
--   6. 20261227000000_reconciliation_correction_audit.sql
--   7. 20261227010000_reconciliation_bulk_rpc.sql
--   8. 20261227020000_conditional_rest_writers_rpc.sql
--
-- What this migration adds:
--   1. Explicit REVOKE ALL on public.reconciliation_correction_audits from
--      PUBLIC, anon, authenticated (defense-in-depth alongside RLS).
--   2. Shared database-enforced maintenance lock (`system:maintenance`):
--        - Normal writers (all 7 conditional REST RPCs, bulk reconciliation RPC,
--          individual reconciliation RPC, negative-stock cleanup RPC) call
--          pg_try_advisory_xact_lock_shared(hash_lock_key_to_bigint('system:maintenance'))
--          and fail fast with ERRCODE 40001 / DETAIL 'MAINTENANCE_LOCK_ACTIVE'
--          if any exclusive reset or full backup restore is running.
--        - Exclusive maintenance RPCs (factory reset all/branch/category and
--          full snapshot restore) set `SET LOCAL lock_timeout = '5s'` and
--          acquire pg_advisory_xact_lock(hash_lock_key_to_bigint('system:maintenance'))
--          in EXCLUSIVE mode across the entire transaction.
--   3. public.rpc_apply_individual_reconciliation_correction(JSONB):
--        Single-transaction individual serial correction with row locking,
--        expected-state JSONB comparison inside PostgreSQL, database-enforced
--        idempotency on (report_id, discrepancy_id), mandatory audit insert,
--        and optional tombstone insert.
--   4. public.rpc_factory_reset_all(JSONB)
--      public.rpc_factory_reset_branch(JSONB)
--      public.rpc_factory_reset_category(JSONB)
--        Atomic single-transaction resets under exclusive maintenance lock.
--        Branch & category resets filter JSONB maps inside PostgreSQL so
--        concurrent writes to unaffected branches/categories are preserved.
--   5. public.rpc_restore_full_snapshot(JSONB):
--        Atomic single-transaction full snapshot restore across stock_records,
--        battery_serials, battery_metadata (excluding auth/config keys),
--        audit_logs, and optional sync_tombstones, with in-transaction count
--        verification before commit.
--   6. public.rpc_cleanup_negative_stock_battery(JSONB):
--        Atomic conditional ledger update + serial delete + audit insert.
--
-- Safe to run repeatedly via `supabase db push` or Supabase Dashboard -> SQL Editor.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 0. Defense-in-depth privilege hardening on reconciliation_correction_audits
-- -----------------------------------------------------------------------------
REVOKE ALL ON TABLE public.reconciliation_correction_audits FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.reconciliation_correction_audits TO service_role;

-- -----------------------------------------------------------------------------
-- 0b. Shared maintenance lock helper (non-blocking for normal writers)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.assert_maintenance_lock_shared()
RETURNS VOID
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  IF NOT pg_try_advisory_xact_lock_shared(public.hash_lock_key_to_bigint('system:maintenance')) THEN
    RAISE EXCEPTION 'Maintenance operation (factory reset or backup restore) is currently in progress. Retry shortly.'
      USING ERRCODE = '40001', DETAIL = 'MAINTENANCE_LOCK_ACTIVE';
  END IF;
END;
$$;

-- -----------------------------------------------------------------------------
-- 1. Upgrade all 7 conditional REST writer RPCs to respect system:maintenance
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_conditional_write_stock_record(
  p_date TEXT,
  p_expected_exists BOOLEAN,
  p_expected_data JSONB,
  p_data JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
BEGIN
  PERFORM public.assert_maintenance_lock_shared();

  IF p_date IS NULL OR btrim(p_date) = '' OR p_data IS NULL THEN
    RAISE EXCEPTION 'Invalid stock record write payload: date and data are required'
      USING ERRCODE = '22023';
  END IF;

  IF COALESCE(p_expected_exists, false) THEN
    UPDATE public.stock_records
    SET data = p_data,
        updated_at = v_now
    WHERE date = p_date
      AND data IS NOT DISTINCT FROM p_expected_data;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Stale or concurrently modified stock record: %', p_date
        USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
    END IF;
    RETURN jsonb_build_object('ok', true, 'date', p_date, 'operation', 'update', 'updatedAt', v_now);
  ELSE
    BEGIN
      INSERT INTO public.stock_records (date, data, updated_at)
      VALUES (p_date, p_data, v_now);
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'Stock record inserted concurrently: %', p_date
        USING ERRCODE = '40001', DETAIL = 'CONFLICT_CONCURRENT_INSERT';
    END;
    RETURN jsonb_build_object('ok', true, 'date', p_date, 'operation', 'insert', 'updatedAt', v_now);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_conditional_delete_stock_record(
  p_date TEXT,
  p_expected_data JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_exists BOOLEAN;
BEGIN
  PERFORM public.assert_maintenance_lock_shared();

  IF p_date IS NULL OR btrim(p_date) = '' THEN
    RAISE EXCEPTION 'Invalid stock record delete payload: date is required'
      USING ERRCODE = '22023';
  END IF;

  DELETE FROM public.stock_records
  WHERE date = p_date
    AND data IS NOT DISTINCT FROM p_expected_data;

  IF FOUND THEN
    RETURN jsonb_build_object('ok', true, 'date', p_date, 'deleted', true);
  END IF;

  SELECT EXISTS(SELECT 1 FROM public.stock_records WHERE date = p_date) INTO v_exists;
  IF v_exists THEN
    RAISE EXCEPTION 'Stale or concurrently modified stock record before delete: %', p_date
      USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
  END IF;

  RETURN jsonb_build_object('ok', true, 'date', p_date, 'deleted', false);
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_conditional_write_battery_serial(
  p_serial_no TEXT,
  p_expected_exists BOOLEAN,
  p_expected_data JSONB,
  p_data JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
BEGIN
  PERFORM public.assert_maintenance_lock_shared();

  IF p_serial_no IS NULL OR btrim(p_serial_no) = '' OR p_data IS NULL THEN
    RAISE EXCEPTION 'Invalid battery serial write payload: serial_no and data are required'
      USING ERRCODE = '22023';
  END IF;

  IF COALESCE(p_expected_exists, false) THEN
    UPDATE public.battery_serials
    SET data = p_data,
        updated_at = v_now
    WHERE serial_no = p_serial_no
      AND data IS NOT DISTINCT FROM p_expected_data;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Stale or concurrently modified battery serial: %', p_serial_no
        USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
    END IF;
    RETURN jsonb_build_object('ok', true, 'serialNo', p_serial_no, 'operation', 'update', 'updatedAt', v_now);
  ELSE
    BEGIN
      INSERT INTO public.battery_serials (serial_no, data, updated_at)
      VALUES (p_serial_no, p_data, v_now);
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'Battery serial inserted concurrently: %', p_serial_no
        USING ERRCODE = '40001', DETAIL = 'CONFLICT_CONCURRENT_INSERT';
    END;
    RETURN jsonb_build_object('ok', true, 'serialNo', p_serial_no, 'operation', 'insert', 'updatedAt', v_now);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_conditional_delete_battery_serial(
  p_serial_no TEXT,
  p_expected_data JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_exists BOOLEAN;
BEGIN
  PERFORM public.assert_maintenance_lock_shared();

  IF p_serial_no IS NULL OR btrim(p_serial_no) = '' THEN
    RAISE EXCEPTION 'Invalid battery serial delete payload: serial_no is required'
      USING ERRCODE = '22023';
  END IF;

  DELETE FROM public.battery_serials
  WHERE serial_no = p_serial_no
    AND data IS NOT DISTINCT FROM p_expected_data;

  IF FOUND THEN
    RETURN jsonb_build_object('ok', true, 'serialNo', p_serial_no, 'deleted', true);
  END IF;

  SELECT EXISTS(SELECT 1 FROM public.battery_serials WHERE serial_no = p_serial_no) INTO v_exists;
  IF v_exists THEN
    RAISE EXCEPTION 'Stale or concurrently modified battery serial before delete: %', p_serial_no
      USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
  END IF;

  RETURN jsonb_build_object('ok', true, 'serialNo', p_serial_no, 'deleted', false);
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_conditional_bulk_write_battery_serials(
  p_items JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_item JSONB;
  v_key TEXT;
  v_expected_exists BOOLEAN;
  v_expected_data JSONB;
  v_new_data JSONB;
  v_written INT := 0;
BEGIN
  PERFORM public.assert_maintenance_lock_shared();

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' THEN
    RAISE EXCEPTION 'Invalid bulk serial write payload: expected JSON array'
      USING ERRCODE = '22023';
  END IF;

  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(p_items) AS elem
    ORDER BY elem->>'serialNo' ASC
  LOOP
    v_key := v_item->>'serialNo';
    v_expected_exists := COALESCE((v_item->>'expectedExists')::boolean, false);
    v_expected_data := v_item->'expectedData';
    v_new_data := v_item->'data';

    IF v_key IS NULL OR btrim(v_key) = '' OR v_new_data IS NULL THEN
      RAISE EXCEPTION 'Invalid bulk serial item: serialNo and data are required'
        USING ERRCODE = '22023';
    END IF;

    IF v_expected_exists THEN
      UPDATE public.battery_serials
      SET data = v_new_data,
          updated_at = v_now
      WHERE serial_no = v_key
        AND data IS NOT DISTINCT FROM v_expected_data;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Stale or concurrently modified battery serial in bulk write: %', v_key
          USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
      END IF;
    ELSE
      BEGIN
        INSERT INTO public.battery_serials (serial_no, data, updated_at)
        VALUES (v_key, v_new_data, v_now);
      EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'Battery serial inserted concurrently in bulk write: %', v_key
          USING ERRCODE = '40001', DETAIL = 'CONFLICT_CONCURRENT_INSERT';
      END;
    END IF;

    v_written := v_written + 1;
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'written', v_written, 'updatedAt', v_now);
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_conditional_write_metadata(
  p_key TEXT,
  p_expected_exists BOOLEAN,
  p_expected_data JSONB,
  p_data JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
BEGIN
  PERFORM public.assert_maintenance_lock_shared();

  IF p_key IS NULL OR btrim(p_key) = '' OR p_data IS NULL THEN
    RAISE EXCEPTION 'Invalid metadata write payload: key and data are required'
      USING ERRCODE = '22023';
  END IF;

  IF COALESCE(p_expected_exists, false) THEN
    UPDATE public.battery_metadata
    SET data = p_data,
        updated_at = v_now
    WHERE key = p_key
      AND data IS NOT DISTINCT FROM p_expected_data;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Stale or concurrently modified metadata key: %', p_key
        USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
    END IF;
    RETURN jsonb_build_object('ok', true, 'key', p_key, 'operation', 'update', 'updatedAt', v_now);
  ELSE
    BEGIN
      INSERT INTO public.battery_metadata (key, data, updated_at)
      VALUES (p_key, p_data, v_now);
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'Metadata key inserted concurrently: %', p_key
        USING ERRCODE = '40001', DETAIL = 'CONFLICT_CONCURRENT_INSERT';
    END;
    RETURN jsonb_build_object('ok', true, 'key', p_key, 'operation', 'insert', 'updatedAt', v_now);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_conditional_write_metadata_batch(
  p_items JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_item JSONB;
  v_key TEXT;
  v_expected_exists BOOLEAN;
  v_expected_data JSONB;
  v_new_data JSONB;
  v_written INT := 0;
BEGIN
  PERFORM public.assert_maintenance_lock_shared();

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' THEN
    RAISE EXCEPTION 'Invalid metadata batch payload: expected JSON array'
      USING ERRCODE = '22023';
  END IF;

  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(p_items) AS elem
    ORDER BY elem->>'key' ASC
  LOOP
    v_key := v_item->>'key';
    v_expected_exists := COALESCE((v_item->>'expectedExists')::boolean, false);
    v_expected_data := v_item->'expectedData';
    v_new_data := v_item->'data';

    IF v_key IS NULL OR btrim(v_key) = '' OR v_new_data IS NULL THEN
      RAISE EXCEPTION 'Invalid metadata batch item: key and data are required'
        USING ERRCODE = '22023';
    END IF;

    IF v_expected_exists THEN
      UPDATE public.battery_metadata
      SET data = v_new_data,
          updated_at = v_now
      WHERE key = v_key
        AND data IS NOT DISTINCT FROM v_expected_data;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Stale or concurrently modified metadata key in batch: %', v_key
          USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
      END IF;
    ELSE
      BEGIN
        INSERT INTO public.battery_metadata (key, data, updated_at)
        VALUES (v_key, v_new_data, v_now);
      EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'Metadata key inserted concurrently in batch: %', v_key
          USING ERRCODE = '40001', DETAIL = 'CONFLICT_CONCURRENT_INSERT';
      END;
    END IF;

    v_written := v_written + 1;
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'written', v_written, 'updatedAt', v_now);
END;
$$;

-- -----------------------------------------------------------------------------
-- 2. Upgrade rpc_apply_reconciliation_bulk to respect system:maintenance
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
  PERFORM public.assert_maintenance_lock_shared();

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

  FOR v_lock_key IN
    SELECT DISTINCT elem
    FROM jsonb_array_elements_text(
      COALESCE(p_payload->'lockKeys', '["reconciliation:bulk"]'::jsonb)
    ) AS elem
    WHERE elem IS NOT NULL AND btrim(elem) <> ''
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
    SELECT bs.data INTO v_current_data FROM public.battery_serials bs WHERE bs.serial_no = v_key FOR UPDATE;
    v_found := FOUND;
    IF NOT v_found OR v_current_data IS DISTINCT FROM v_expected_data THEN
      RAISE EXCEPTION 'Stale or concurrently modified battery serial: %', v_key
        USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
    END IF;
  END LOOP;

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
    SELECT bs.data INTO v_current_data FROM public.battery_serials bs WHERE bs.serial_no = v_key FOR UPDATE;
    v_found := FOUND;
    IF NOT v_found OR v_current_data IS DISTINCT FROM v_expected_data THEN
      RAISE EXCEPTION 'Stale or concurrently modified battery serial before delete: %', v_key
        USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
    END IF;
  END LOOP;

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
    SELECT sr.data INTO v_current_data FROM public.stock_records sr WHERE sr.date = v_key FOR UPDATE;
    v_found := FOUND;
    IF v_expected_exists THEN
      IF NOT v_found OR v_current_data IS DISTINCT FROM v_expected_data THEN
        RAISE EXCEPTION 'Stale or concurrently modified stock record: %', v_key
          USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
      END IF;
    ELSE
      IF v_found THEN
        RAISE EXCEPTION 'Stock record inserted concurrently: %', v_key
          USING ERRCODE = '40001', DETAIL = 'CONFLICT_CONCURRENT_INSERT';
      END IF;
    END IF;
  END LOOP;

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
    SELECT bm.data INTO v_current_data FROM public.battery_metadata bm WHERE bm.key = v_key FOR UPDATE;
    v_found := FOUND;
    IF v_expected_exists THEN
      IF NOT v_found OR v_current_data IS DISTINCT FROM v_expected_data THEN
        RAISE EXCEPTION 'Stale or concurrently modified metadata key: %', v_key
          USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
      END IF;
    ELSE
      IF v_found THEN
        RAISE EXCEPTION 'Metadata key inserted concurrently: %', v_key
          USING ERRCODE = '40001', DETAIL = 'CONFLICT_CONCURRENT_INSERT';
      END IF;
    END IF;
  END LOOP;

  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(COALESCE(p_payload->'batterySerialUpdates', '[]'::jsonb)) AS elem
    ORDER BY elem->>'serialNo' ASC
  LOOP
    v_key := v_item->>'serialNo';
    v_expected_data := v_item->'expectedData';
    v_new_data := v_item->'data';
    UPDATE public.battery_serials
    SET data = v_new_data, updated_at = v_now
    WHERE serial_no = v_key
      AND data IS NOT DISTINCT FROM v_expected_data;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Stale or concurrently modified battery serial during update: %', v_key
        USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
    END IF;
    v_battery_updated := v_battery_updated + 1;
  END LOOP;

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
      SET data = v_new_data, updated_at = v_now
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
      SET data = v_new_data, updated_at = v_now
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

  INSERT INTO public.reconciliation_correction_audits (
    correction_id, report_id, discrepancy_id, category, model_id, model_name,
    serial_no, action, original_values, corrected_values, admin_user_id,
    approved_at, corrected_at, reason, related_transaction_ref, snapshot_version
  ) VALUES (
    v_correction_id, v_report_id, v_discrepancy_id,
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

  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(COALESCE(p_payload->'tombstones', '[]'::jsonb)) AS elem
  LOOP
    v_deleted_at := COALESCE((v_item->>'deletedAt')::timestamptz, v_now);
    INSERT INTO public.sync_tombstones (
      entity_type, entity_key, branch_id, category, deleted_at, metadata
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

-- -----------------------------------------------------------------------------
-- 3. Atomic Individual Reconciliation Correction RPC
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_apply_individual_reconciliation_correction(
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
  v_target_key TEXT;
  v_meta_key TEXT;
  v_operation TEXT;
  v_expected_data JSONB;
  v_new_data JSONB;
  v_current_data JSONB;
  v_found BOOLEAN;
  v_audit JSONB;
  v_tombstone JSONB;
  v_correction_id TEXT;
  v_report_id TEXT;
  v_discrepancy_id TEXT;
  v_lock_key TEXT;
  v_tombstone_id BIGINT := NULL;
BEGIN
  PERFORM public.assert_maintenance_lock_shared();

  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'Invalid individual reconciliation payload: expected JSON object'
      USING ERRCODE = '22023';
  END IF;

  v_category := NULLIF(btrim(COALESCE(p_payload->>'category', '')), '');
  v_target_key := NULLIF(btrim(COALESCE(p_payload->>'targetKey', '')), '');
  v_meta_key := NULLIF(btrim(COALESCE(p_payload->>'metaKey', '')), '');
  v_operation := NULLIF(btrim(COALESCE(p_payload->>'operation', '')), '');
  v_expected_data := p_payload->'expectedData';
  v_new_data := p_payload->'newData';
  v_audit := p_payload->'auditRecord';
  v_tombstone := p_payload->'tombstone';

  IF v_category IS NULL OR v_target_key IS NULL OR v_operation NOT IN ('update', 'delete') THEN
    RAISE EXCEPTION 'Invalid individual reconciliation payload: category, targetKey, and operation(update|delete) are required'
      USING ERRCODE = '22023';
  END IF;

  IF v_audit IS NULL OR jsonb_typeof(v_audit) <> 'object' THEN
    RAISE EXCEPTION 'Invalid individual reconciliation payload: missing auditRecord'
      USING ERRCODE = '22023';
  END IF;

  v_correction_id := NULLIF(btrim(COALESCE(v_audit->>'correctionId', '')), '');
  v_report_id := NULLIF(btrim(COALESCE(v_audit->>'reportId', '')), '');
  v_discrepancy_id := NULLIF(btrim(COALESCE(v_audit->>'discrepancyId', '')), '');

  IF v_correction_id IS NULL OR v_report_id IS NULL OR v_discrepancy_id IS NULL THEN
    RAISE EXCEPTION 'Invalid individual reconciliation auditRecord: correctionId, reportId, and discrepancyId are required'
      USING ERRCODE = '22023';
  END IF;

  FOR v_lock_key IN
    SELECT DISTINCT elem
    FROM jsonb_array_elements_text(
      COALESCE(p_payload->'lockKeys', '["reconciliation:individual"]'::jsonb)
    ) AS elem
    WHERE elem IS NOT NULL AND btrim(elem) <> ''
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

  IF v_category = 'battery' THEN
    SELECT bs.data INTO v_current_data
    FROM public.battery_serials bs
    WHERE bs.serial_no = v_target_key
    FOR UPDATE;
    v_found := FOUND;

    IF NOT v_found OR v_current_data IS DISTINCT FROM v_expected_data THEN
      RAISE EXCEPTION 'Stale or concurrently modified battery serial: %', v_target_key
        USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
    END IF;

    IF v_operation = 'update' THEN
      IF v_new_data IS NULL OR jsonb_typeof(v_new_data) <> 'object' THEN
        RAISE EXCEPTION 'Invalid battery serial update payload: newData object required'
          USING ERRCODE = '22023';
      END IF;
      UPDATE public.battery_serials
      SET data = v_new_data, updated_at = v_now
      WHERE serial_no = v_target_key
        AND data IS NOT DISTINCT FROM v_expected_data;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Stale or concurrently modified battery serial during update: %', v_target_key
          USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
      END IF;
    ELSE
      DELETE FROM public.battery_serials
      WHERE serial_no = v_target_key
        AND data IS NOT DISTINCT FROM v_expected_data;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Stale or concurrently modified battery serial during delete: %', v_target_key
          USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
      END IF;
    END IF;
  ELSE
    IF v_meta_key IS NULL THEN
      RAISE EXCEPTION 'Invalid non-battery reconciliation payload: metaKey is required'
        USING ERRCODE = '22023';
    END IF;
    IF v_new_data IS NULL OR jsonb_typeof(v_new_data) <> 'object' THEN
      RAISE EXCEPTION 'Invalid non-battery reconciliation payload: newData map object required'
        USING ERRCODE = '22023';
    END IF;

    SELECT bm.data INTO v_current_data
    FROM public.battery_metadata bm
    WHERE bm.key = v_meta_key
    FOR UPDATE;
    v_found := FOUND;

    IF NOT v_found OR v_current_data IS DISTINCT FROM v_expected_data THEN
      RAISE EXCEPTION 'Stale or concurrently modified metadata key: %', v_meta_key
        USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
    END IF;

    UPDATE public.battery_metadata
    SET data = v_new_data, updated_at = v_now
    WHERE key = v_meta_key
      AND data IS NOT DISTINCT FROM v_expected_data;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Stale or concurrently modified metadata key during update: %', v_meta_key
        USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
    END IF;
  END IF;

  INSERT INTO public.reconciliation_correction_audits (
    correction_id, report_id, discrepancy_id, category, model_id, model_name,
    serial_no, action, original_values, corrected_values, admin_user_id,
    approved_at, corrected_at, reason, related_transaction_ref, snapshot_version
  ) VALUES (
    v_correction_id, v_report_id, v_discrepancy_id,
    COALESCE(v_audit->>'category', v_category),
    COALESCE(v_audit->>'modelId', ''),
    COALESCE(v_audit->>'modelName', ''),
    NULLIF(v_audit->>'serialNo', ''),
    COALESCE(v_audit->>'action', ''),
    COALESCE(v_audit->'originalValues', '{}'::jsonb),
    COALESCE(v_audit->'correctedValues', '{}'::jsonb),
    COALESCE(v_audit->>'adminUserId', 'admin'),
    COALESCE((v_audit->>'approvedAt')::timestamptz, v_now),
    COALESCE((v_audit->>'correctedAt')::timestamptz, v_now),
    COALESCE(v_audit->>'reason', ''),
    NULLIF(v_audit->>'relatedTransactionRef', ''),
    COALESCE(v_audit->>'snapshotVersion', 'direct')
  );

  IF v_tombstone IS NOT NULL AND jsonb_typeof(v_tombstone) = 'object' THEN
    INSERT INTO public.sync_tombstones (
      entity_type, entity_key, branch_id, category, deleted_at, metadata
    ) VALUES (
      v_tombstone->>'entityType',
      v_tombstone->>'entityKey',
      NULLIF(v_tombstone->>'branchId', ''),
      NULLIF(v_tombstone->>'category', ''),
      COALESCE((v_tombstone->>'deletedAt')::timestamptz, v_now),
      jsonb_build_object(
        'source', 'reconciliation_individual',
        'correctionId', v_correction_id,
        'reportId', v_report_id
      )
    )
    RETURNING id INTO v_tombstone_id;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'correctionId', v_correction_id,
    'reportId', v_report_id,
    'discrepancyId', v_discrepancy_id,
    'tombstoneId', v_tombstone_id,
    'committedAt', v_now
  );
END;
$$;

-- -----------------------------------------------------------------------------
-- 4. Atomic Factory Reset RPCs (EXCLUSIVE system:maintenance lock)
-- -----------------------------------------------------------------------------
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
    IF v_key IN ('admin_credentials', 'branch_credentials', 'session_secrets', 'session_signing_secrets', 'backup_meta', 'backup_schedule_meta') THEN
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

  -- Explicitly ensure charger box inventory and transaction logs are cleared atomically
  -- even if omitted by a caller.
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

CREATE OR REPLACE FUNCTION public.rpc_factory_reset_branch(
  p_payload JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_branch_id TEXT;
  v_branch_name TEXT;
  v_today_ist TEXT;
  v_fresh_key TEXT;
  v_is_factory BOOLEAN;
  v_now_iso TEXT;
  v_default_branch TEXT := 'chandravadni_naka';
  v_fresh_battery JSONB;
  v_fresh_charger JSONB;
  v_fresh_vehicle JSONB;
  v_existing JSONB;
  v_filtered JSONB;
  v_pair RECORD;
BEGIN
  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'Invalid branch reset payload: expected JSON object'
      USING ERRCODE = '22023';
  END IF;

  v_branch_id := NULLIF(btrim(COALESCE(p_payload->>'branchId', '')), '');
  v_branch_name := COALESCE(p_payload->>'branchName', v_branch_id);
  v_today_ist := NULLIF(btrim(COALESCE(p_payload->>'todayIST', '')), '');
  v_fresh_key := NULLIF(btrim(COALESCE(p_payload->>'freshKey', '')), '');
  v_is_factory := COALESCE((p_payload->>'isFactory')::boolean, false);
  v_now_iso := COALESCE(NULLIF(btrim(COALESCE(p_payload->>'nowIso', '')), ''), v_now::text);
  v_fresh_battery := p_payload->'freshBatteryRecord';
  v_fresh_charger := p_payload->'freshChargerRecord';
  v_fresh_vehicle := p_payload->'freshVehicleRecord';

  IF v_branch_id IS NULL OR v_today_ist IS NULL OR v_fresh_key IS NULL
     OR v_fresh_battery IS NULL OR v_fresh_charger IS NULL OR v_fresh_vehicle IS NULL THEN
    RAISE EXCEPTION 'Invalid branch reset payload: missing required branch fields'
      USING ERRCODE = '22023';
  END IF;

  SET LOCAL lock_timeout = '5s';
  PERFORM pg_advisory_xact_lock(public.hash_lock_key_to_bigint('system:maintenance'));
  PERFORM pg_advisory_xact_lock(public.hash_lock_key_to_bigint('system:full_restore'));

  -- Delete ONLY rows belonging to v_branch_id directly inside PostgreSQL
  DELETE FROM public.stock_records
  WHERE COALESCE(
    NULLIF(data->>'branchId', ''),
    CASE WHEN position('::' IN date) > 0 THEN split_part(date, '::', 1) ELSE v_default_branch END
  ) = v_branch_id;

  DELETE FROM public.battery_serials
  WHERE COALESCE(NULLIF(data->>'branchId', ''), v_default_branch) = v_branch_id;

  INSERT INTO public.stock_records (date, data, updated_at)
  VALUES (v_fresh_key, v_fresh_battery, v_now)
  ON CONFLICT (date) DO UPDATE
    SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at;

  -- Filter ledger JSONB maps in SQL (preserves ALL other branches' concurrent writes)
  FOR v_pair IN
    SELECT * FROM (VALUES
      ('charger_ledgers', v_fresh_charger),
      ('vehicle_ledgers', v_fresh_vehicle)
    ) AS t(meta_key, fresh_rec)
  LOOP
    SELECT data INTO v_existing FROM public.battery_metadata WHERE key = v_pair.meta_key FOR UPDATE;
    SELECT COALESCE(jsonb_object_agg(kv.key, kv.value), '{}'::jsonb)
      INTO v_filtered
    FROM jsonb_each(COALESCE(v_existing, '{}'::jsonb)) AS kv(key, value)
    WHERE COALESCE(
      NULLIF(kv.value->>'branchId', ''),
      CASE WHEN position('::' IN kv.key) > 0 THEN split_part(kv.key, '::', 1) ELSE v_default_branch END
    ) <> v_branch_id;
    v_filtered := v_filtered || jsonb_build_object(v_fresh_key, v_pair.fresh_rec);
    INSERT INTO public.battery_metadata (key, data, updated_at)
    VALUES (v_pair.meta_key, v_filtered, v_now)
    ON CONFLICT (key) DO UPDATE
      SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at;
  END LOOP;

  -- Filter serial JSONB maps in SQL (charger_serials, vehicle_serials)
  FOR v_pair IN
    SELECT * FROM (VALUES ('charger_serials'::text), ('vehicle_serials'::text)) AS t(meta_key)
  LOOP
    SELECT data INTO v_existing FROM public.battery_metadata WHERE key = v_pair.meta_key FOR UPDATE;
    SELECT COALESCE(jsonb_object_agg(kv.key, kv.value), '{}'::jsonb)
      INTO v_filtered
    FROM jsonb_each(COALESCE(v_existing, '{}'::jsonb)) AS kv(key, value)
    WHERE COALESCE(NULLIF(kv.value->>'branchId', ''), v_default_branch) <> v_branch_id;
    INSERT INTO public.battery_metadata (key, data, updated_at)
    VALUES (v_pair.meta_key, v_filtered, v_now)
    ON CONFLICT (key) DO UPDATE
      SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at;
  END LOOP;

  -- Filter record JSONB maps by key prefix (charger_records, vehicle_records)
  FOR v_pair IN
    SELECT * FROM (VALUES ('charger_records'::text), ('vehicle_records'::text)) AS t(meta_key)
  LOOP
    SELECT data INTO v_existing FROM public.battery_metadata WHERE key = v_pair.meta_key FOR UPDATE;
    SELECT COALESCE(jsonb_object_agg(kv.key, kv.value), '{}'::jsonb)
      INTO v_filtered
    FROM jsonb_each(COALESCE(v_existing, '{}'::jsonb)) AS kv(key, value)
    WHERE left(kv.key, length(v_branch_id) + 2) <> (v_branch_id || '::');
    INSERT INTO public.battery_metadata (key, data, updated_at)
    VALUES (v_pair.meta_key, v_filtered, v_now)
    ON CONFLICT (key) DO UPDATE
      SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at;
  END LOOP;

  -- Filter branch_transfers array in SQL
  SELECT data INTO v_existing FROM public.battery_metadata WHERE key = 'branch_transfers' FOR UPDATE;
  SELECT COALESCE(jsonb_agg(elem), '[]'::jsonb)
    INTO v_filtered
  FROM jsonb_array_elements(COALESCE(v_existing, '[]'::jsonb)) AS elem
  WHERE elem->>'fromBranchId' <> v_branch_id
    AND elem->>'toBranchId' <> v_branch_id;
  INSERT INTO public.battery_metadata (key, data, updated_at)
  VALUES ('branch_transfers', v_filtered, v_now)
  ON CONFLICT (key) DO UPDATE
    SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at;

  IF v_is_factory THEN
    INSERT INTO public.battery_metadata (key, data, updated_at)
    VALUES
      ('chassis_ledgers', COALESCE(p_payload->'freshChassisLedgers', '{}'::jsonb), v_now),
      ('chassis_serials', '{}'::jsonb, v_now),
      ('motor_ledgers', COALESCE(p_payload->'freshMotorLedgers', '{}'::jsonb), v_now),
      ('motor_serials', '{}'::jsonb, v_now),
      ('controller_ledgers', COALESCE(p_payload->'freshControllerLedgers', '{}'::jsonb), v_now),
      ('controller_serials', '{}'::jsonb, v_now),
      ('manufacturing_logs', '{}'::jsonb, v_now)
    ON CONFLICT (key) DO UPDATE
      SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at;
  END IF;

  INSERT INTO public.audit_logs (action, details)
  VALUES (
    'FACTORY_RESET_BRANCH',
    jsonb_build_object(
      'branchId', v_branch_id,
      'branchName', v_branch_name,
      'todayIST', v_today_ist,
      'timestamp', v_now_iso
    )
  );

  RETURN jsonb_build_object(
    'ok', true,
    'branchId', v_branch_id,
    'todayIST', v_today_ist,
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
    IF v_key IN ('admin_credentials', 'branch_credentials', 'session_secrets', 'session_signing_secrets', 'backup_meta', 'backup_schedule_meta', 'branch_transfers') THEN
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

-- -----------------------------------------------------------------------------
-- 5. Atomic Full Backup Snapshot Restore RPC (EXCLUSIVE system:maintenance lock)
-- -----------------------------------------------------------------------------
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
    IF v_key IN ('admin_credentials', 'branch_credentials', 'session_secrets', 'session_signing_secrets', 'reset_epoch', 'reset_date_ist', 'backup_meta', 'backup_schedule_meta') THEN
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

-- -----------------------------------------------------------------------------
-- 6. Atomic Negative-Stock Battery Cleanup RPC (shared maintenance lock)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_cleanup_negative_stock_battery(
  p_payload JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_item JSONB;
  v_key TEXT;
  v_expected_exists BOOLEAN;
  v_expected_data JSONB;
  v_new_data JSONB;
  v_stock_updated INT := 0;
  v_serials_deleted INT := 0;
BEGIN
  PERFORM public.assert_maintenance_lock_shared();

  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'Invalid negative-stock cleanup payload: expected JSON object'
      USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(public.hash_lock_key_to_bigint('cleanup:negative_battery'));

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
      SET data = v_new_data, updated_at = v_now
      WHERE date = v_key
        AND data IS NOT DISTINCT FROM v_expected_data;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Stale stock record during negative-stock cleanup: %', v_key
          USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
      END IF;
    ELSE
      BEGIN
        INSERT INTO public.stock_records (date, data, updated_at)
        VALUES (v_key, v_new_data, v_now);
      EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'Concurrent stock record insert during negative-stock cleanup: %', v_key
          USING ERRCODE = '40001', DETAIL = 'CONFLICT_CONCURRENT_INSERT';
      END;
    END IF;
    v_stock_updated := v_stock_updated + 1;
  END LOOP;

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
      RAISE EXCEPTION 'Stale battery serial during negative-stock cleanup: %', v_key
        USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
    END IF;
    v_serials_deleted := v_serials_deleted + 1;
  END LOOP;

  INSERT INTO public.audit_logs (action, details)
  VALUES (
    'CLEANUP_NEGATIVE_STOCK_BATTERY_V1',
    COALESCE(p_payload->'auditDetails', '{}'::jsonb)
  );

  RETURN jsonb_build_object(
    'ok', true,
    'stockUpdated', v_stock_updated,
    'serialsDeleted', v_serials_deleted,
    'committedAt', v_now
  );
END;
$$;

-- Restrict ALL RPC execution strictly to service_role (never PUBLIC/anon/authenticated)
REVOKE ALL ON FUNCTION public.assert_maintenance_lock_shared() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_conditional_write_stock_record(TEXT, BOOLEAN, JSONB, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_conditional_delete_stock_record(TEXT, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_conditional_write_battery_serial(TEXT, BOOLEAN, JSONB, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_conditional_delete_battery_serial(TEXT, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_conditional_bulk_write_battery_serials(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_conditional_write_metadata(TEXT, BOOLEAN, JSONB, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_conditional_write_metadata_batch(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_apply_reconciliation_bulk(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_apply_individual_reconciliation_correction(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_factory_reset_all(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_factory_reset_branch(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_factory_reset_category(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_restore_full_snapshot(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_cleanup_negative_stock_battery(JSONB) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.assert_maintenance_lock_shared() TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_conditional_write_stock_record(TEXT, BOOLEAN, JSONB, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_conditional_delete_stock_record(TEXT, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_conditional_write_battery_serial(TEXT, BOOLEAN, JSONB, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_conditional_delete_battery_serial(TEXT, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_conditional_bulk_write_battery_serials(JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_conditional_write_metadata(TEXT, BOOLEAN, JSONB, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_conditional_write_metadata_batch(JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_apply_reconciliation_bulk(JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_apply_individual_reconciliation_correction(JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_factory_reset_all(JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_factory_reset_branch(JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_factory_reset_category(JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_restore_full_snapshot(JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_cleanup_negative_stock_battery(JSONB) TO service_role;

NOTIFY pgrst, 'reload schema';

-- =============================================================================
-- VERIFICATION SQL (run manually after applying migration; read-only)
-- =============================================================================
-- SELECT routine_name, security_type
-- FROM information_schema.routines
-- WHERE routine_schema = 'public'
--   AND routine_name IN (
--     'assert_maintenance_lock_shared',
--     'rpc_apply_individual_reconciliation_correction',
--     'rpc_factory_reset_all',
--     'rpc_factory_reset_branch',
--     'rpc_factory_reset_category',
--     'rpc_restore_full_snapshot',
--     'rpc_cleanup_negative_stock_battery'
--   )
-- ORDER BY routine_name;
--
-- =============================================================================
-- ROLLBACK SQL (run ONLY if reverting this migration; preserves ALL data)
-- =============================================================================
-- DROP FUNCTION IF EXISTS public.rpc_cleanup_negative_stock_battery(JSONB);
-- DROP FUNCTION IF EXISTS public.rpc_restore_full_snapshot(JSONB);
-- DROP FUNCTION IF EXISTS public.rpc_factory_reset_category(JSONB);
-- DROP FUNCTION IF EXISTS public.rpc_factory_reset_branch(JSONB);
-- DROP FUNCTION IF EXISTS public.rpc_factory_reset_all(JSONB);
-- DROP FUNCTION IF EXISTS public.rpc_apply_individual_reconciliation_correction(JSONB);
-- DROP FUNCTION IF EXISTS public.assert_maintenance_lock_shared();
-- -- Note: re-run 20261227010000 and 20261227020000 if reverting those wrappers.
-- NOTIFY pgrst, 'reload schema';
