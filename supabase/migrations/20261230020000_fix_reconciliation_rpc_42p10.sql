-- =============================================================================
-- Forward Fix Migration: Resolve PostgreSQL ERRCODE 42P10 in Reconciliation RPCs
--
-- Root cause:
--   Both public.rpc_apply_reconciliation_bulk(JSONB) and
--   public.rpc_apply_individual_reconciliation_correction(JSONB) used:
--     SELECT DISTINCT elem ... ORDER BY CASE elem ... END ASC, elem ASC
--   PostgreSQL rejects this with:
--     ERROR 42P10: for SELECT DISTINCT, ORDER BY expressions must appear in select list
--
-- Fix:
--   Wrap SELECT DISTINCT elem in a subquery before applying ORDER BY, preserving
--   exact canonical advisory lock ordering and deduplication semantics.
--
-- Safe, additive, and idempotent to run on live Supabase (Dashboard -> SQL Editor
-- or supabase db push). Preserves all data, constraints, and service_role-only access.
-- =============================================================================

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
    SELECT elem
    FROM (
      SELECT DISTINCT elem
      FROM jsonb_array_elements_text(
        COALESCE(p_payload->'lockKeys', '["reconciliation:individual"]'::jsonb)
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

DO $$
BEGIN
  REVOKE ALL ON FUNCTION public.rpc_apply_reconciliation_bulk(JSONB) FROM PUBLIC;
  REVOKE ALL ON FUNCTION public.rpc_apply_individual_reconciliation_correction(JSONB) FROM PUBLIC;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.rpc_apply_reconciliation_bulk(JSONB) FROM anon;
    REVOKE ALL ON FUNCTION public.rpc_apply_individual_reconciliation_correction(JSONB) FROM anon;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.rpc_apply_reconciliation_bulk(JSONB) FROM authenticated;
    REVOKE ALL ON FUNCTION public.rpc_apply_individual_reconciliation_correction(JSONB) FROM authenticated;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.rpc_apply_reconciliation_bulk(JSONB) TO service_role;
    GRANT EXECUTE ON FUNCTION public.rpc_apply_individual_reconciliation_correction(JSONB) TO service_role;
  END IF;
END;
$$;

NOTIFY pgrst, 'reload schema';
