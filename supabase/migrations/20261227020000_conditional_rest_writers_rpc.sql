-- =============================================================================
-- V1.4 P0-4.3: Database-Enforced Conditional Write RPCs for Supabase REST Writers
-- Volmo Stock Management System
--
-- Prevents stale-write overwrites between competing Supabase REST writers and
-- atomic reconciliation transactions (rpc_apply_reconciliation_bulk).
-- Every mutation verifies expected row existence and expected JSONB data inside
-- PostgreSQL:
--   - expectedExists = true  -> conditional UPDATE ... WHERE pk = key AND
--                               data IS NOT DISTINCT FROM expected_data
--                               (raises ERRCODE 40001 / CONFLICT_STALE_DATA)
--   - expectedExists = false -> plain INSERT (NO ON CONFLICT DO UPDATE!)
--                               (unique_violation -> ERRCODE 40001 /
--                                CONFLICT_CONCURRENT_INSERT)
--   - conditional DELETE     -> DELETE ... WHERE pk = key AND
--                               data IS NOT DISTINCT FROM expected_data
--                               (raises 40001 if row still exists with newer data)
--
-- Safe to run repeatedly via `supabase db push` or Supabase Dashboard -> SQL Editor.
-- Prerequisites:
--   - 20261122000000_init_stock_register.sql
--   - 20261223020000_keyset_sync_rpc_and_audit.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Conditional stock_records write & delete RPCs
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

-- -----------------------------------------------------------------------------
-- 2. Conditional battery_serials write, bulk write & delete RPCs
-- -----------------------------------------------------------------------------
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

-- -----------------------------------------------------------------------------
-- 3. Conditional battery_metadata single & batch write RPCs
-- -----------------------------------------------------------------------------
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

-- Restrict RPC execution strictly to service_role (never PUBLIC/anon/authenticated)
REVOKE ALL ON FUNCTION public.rpc_conditional_write_stock_record(TEXT, BOOLEAN, JSONB, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_conditional_delete_stock_record(TEXT, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_conditional_write_battery_serial(TEXT, BOOLEAN, JSONB, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_conditional_delete_battery_serial(TEXT, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_conditional_bulk_write_battery_serials(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_conditional_write_metadata(TEXT, BOOLEAN, JSONB, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_conditional_write_metadata_batch(JSONB) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.rpc_conditional_write_stock_record(TEXT, BOOLEAN, JSONB, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_conditional_delete_stock_record(TEXT, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_conditional_write_battery_serial(TEXT, BOOLEAN, JSONB, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_conditional_delete_battery_serial(TEXT, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_conditional_bulk_write_battery_serials(JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_conditional_write_metadata(TEXT, BOOLEAN, JSONB, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_conditional_write_metadata_batch(JSONB) TO service_role;

NOTIFY pgrst, 'reload schema';

-- =============================================================================
-- ROLLBACK SQL (run ONLY if reverting this migration; preserves ALL data)
-- =============================================================================
-- DROP FUNCTION IF EXISTS public.rpc_conditional_write_metadata_batch(JSONB);
-- DROP FUNCTION IF EXISTS public.rpc_conditional_write_metadata(TEXT, BOOLEAN, JSONB, JSONB);
-- DROP FUNCTION IF EXISTS public.rpc_conditional_bulk_write_battery_serials(JSONB);
-- DROP FUNCTION IF EXISTS public.rpc_conditional_delete_battery_serial(TEXT, JSONB);
-- DROP FUNCTION IF EXISTS public.rpc_conditional_write_battery_serial(TEXT, BOOLEAN, JSONB, JSONB);
-- DROP FUNCTION IF EXISTS public.rpc_conditional_delete_stock_record(TEXT, JSONB);
-- DROP FUNCTION IF EXISTS public.rpc_conditional_write_stock_record(TEXT, BOOLEAN, JSONB, JSONB);
-- NOTIFY pgrst, 'reload schema';
