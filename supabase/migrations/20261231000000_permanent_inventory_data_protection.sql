-- =============================================================================
-- PERMANENT INVENTORY DATA PROTECTION (Forward Migration, Safe & Idempotent)
-- Volmo Stock Management System
--
-- Prerequisites:
--   All prior migrations through:
--   20261230020000_fix_reconciliation_rpc_42p10.sql
--
-- Safety guarantees:
--   - NO DROP TABLE, NO TRUNCATE, NO table recreations.
--   - Does NOT modify or delete any existing inventory rows or audit history.
--   - Safe to re-run (uses CREATE OR REPLACE FUNCTION + guarded DO blocks).
--
-- Enforces database-level protections inside PostgreSQL itself:
--   1. public.rpc_apply_reconciliation_bulk(JSONB)
--        - Rejects unapproved bulk deletions in batterySerialDeletes.
--        - Rejects unapproved key removals from charger_serials, vehicle_serials,
--          chassis_serials, motor_serials, and controller_serials metadata maps.
--        - Caps authorized bulk reconciliation deletes at maxApprovedDeletes (<= 50).
--        - Validates expectedBranchId when provided, non-empty adminUserId/reason,
--          canonical advisory lock ordering, FOR UPDATE row locks, optimistic
--          concurrency checks, idempotency, and atomic audit + tombstone commits.
--   2. public.rpc_apply_individual_reconciliation_correction(JSONB)
--        - Requires individualDeleteAuthorized = true, non-empty adminUserId,
--          and reason (>= 10 chars) for any individual serial deletion.
--        - Blocks deleting more than 1 serial key per individual correction.
--        - Validates expectedBranchId when provided.
--   3. public.rpc_factory_reset_all(JSONB)
--        - Requires confirmed = true and confirmationPhrase = 'RESET ALL'.
--        - Preserves existing public.audit_logs history (never deletes audit logs).
--   4. public.rpc_factory_reset_branch(JSONB)
--        - Requires confirmed = true and confirmationPhrase = 'RESET BRANCH'.
--   5. public.rpc_factory_reset_category(JSONB)
--        - Requires confirmed = true and confirmationPhrase = 'RESET CATEGORY'.
--   6. public.rpc_restore_full_snapshot(JSONB)
--        - For mode = 'replace', requires confirmed = true and
--          confirmationPhrase = 'RESTORE REPLACE'.
--   7. public.fn_count_inventory_records()
--        - Read-only helper returning live row/serial counts across all 6 categories.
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
  v_admin_user_id TEXT;
  v_audit_reason TEXT;
  v_allow_bulk_delete BOOLEAN;
  v_deletion_reason TEXT;
  v_max_approved_deletes INT;
  v_expected_branch_id TEXT;
  v_default_branch TEXT := 'chandravadni_naka';
  v_total_serials_removed INT := 0;
  v_meta_keys_removed INT := 0;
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
  v_delete_array_len INT := 0;
  v_serial_map_keys TEXT[] := ARRAY[
    'charger_serials',
    'vehicle_serials',
    'chassis_serials',
    'motor_serials',
    'controller_serials'
  ];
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
  v_admin_user_id := NULLIF(btrim(COALESCE(v_audit->>'adminUserId', '')), '');
  v_audit_reason := NULLIF(btrim(COALESCE(v_audit->>'reason', '')), '');

  IF v_correction_id IS NULL OR v_report_id IS NULL OR v_discrepancy_id IS NULL THEN
    RAISE EXCEPTION 'Invalid reconciliation auditRecord: correctionId, reportId, and discrepancyId are required'
      USING ERRCODE = '22023';
  END IF;

  IF v_admin_user_id IS NULL THEN
    RAISE EXCEPTION 'Invalid reconciliation auditRecord: adminUserId is required'
      USING ERRCODE = '22023';
  END IF;

  v_allow_bulk_delete := COALESCE((p_payload->>'allowBulkSerialDeletion')::boolean, false);
  v_deletion_reason := btrim(COALESCE(p_payload->>'deletionReason', ''));
  v_max_approved_deletes := COALESCE(NULLIF(btrim(COALESCE(p_payload->>'maxApprovedDeletes', '')), '')::int, 0);
  v_expected_branch_id := NULLIF(btrim(COALESCE(p_payload->>'expectedBranchId', '')), '');

  v_delete_array_len := jsonb_array_length(COALESCE(p_payload->'batterySerialDeletes', '[]'::jsonb));
  IF v_delete_array_len > 0 THEN
    IF NOT v_allow_bulk_delete THEN
      RAISE EXCEPTION 'Unapproved bulk battery serial deletion blocked (% record(s)). Automatic serial deletion is permanently disabled in PostgreSQL.',
        v_delete_array_len
        USING ERRCODE = '42501', DETAIL = 'BULK_SERIAL_DELETE_BLOCKED';
    END IF;
    IF length(v_deletion_reason) < 10 THEN
      RAISE EXCEPTION 'Bulk serial deletion blocked: explicit deletionReason (>= 10 characters) is required.'
        USING ERRCODE = '42501', DETAIL = 'BULK_SERIAL_DELETE_BLOCKED';
    END IF;
    IF v_max_approved_deletes < 1 OR v_max_approved_deletes > 50 OR v_delete_array_len > v_max_approved_deletes THEN
      RAISE EXCEPTION 'Bulk serial deletion blocked: requested % deletion(s) exceeds approved cap % (hard max 50).',
        v_delete_array_len, v_max_approved_deletes
        USING ERRCODE = '42501', DETAIL = 'BULK_SERIAL_DELETE_BLOCKED';
    END IF;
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

  -- Lock & verify battery serial updates (and branch ownership if scoped)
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
    IF v_expected_branch_id IS NOT NULL
       AND COALESCE(NULLIF(btrim(COALESCE(v_current_data->>'branchId', '')), ''), v_default_branch) <> v_expected_branch_id THEN
      RAISE EXCEPTION 'Branch ownership violation for battery serial %: expected %, found %',
        v_key, v_expected_branch_id, COALESCE(NULLIF(v_current_data->>'branchId', ''), v_default_branch)
        USING ERRCODE = '42501', DETAIL = 'BRANCH_OWNERSHIP_MISMATCH';
    END IF;
  END LOOP;

  -- Lock & verify battery serial deletes (already guarded by allowBulkSerialDeletion above)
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
    IF v_expected_branch_id IS NOT NULL
       AND COALESCE(NULLIF(btrim(COALESCE(v_current_data->>'branchId', '')), ''), v_default_branch) <> v_expected_branch_id THEN
      RAISE EXCEPTION 'Branch ownership violation for battery serial delete %: expected %, found %',
        v_key, v_expected_branch_id, COALESCE(NULLIF(v_current_data->>'branchId', ''), v_default_branch)
        USING ERRCODE = '42501', DETAIL = 'BRANCH_OWNERSHIP_MISMATCH';
    END IF;
    v_total_serials_removed := v_total_serials_removed + 1;
  END LOOP;

  -- Lock & verify stock_records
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

  -- Lock & verify metadataUpserts + BLOCK unapproved removal of serials from non-battery maps
  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(COALESCE(p_payload->'metadataUpserts', '[]'::jsonb)) AS elem
    ORDER BY elem->>'key' ASC
  LOOP
    v_key := v_item->>'key';
    v_expected_exists := COALESCE((v_item->>'expectedExists')::boolean, false);
    v_expected_data := v_item->'expectedData';
    v_new_data := v_item->'data';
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

    IF v_key = ANY(v_serial_map_keys) THEN
      IF v_new_data IS NULL OR jsonb_typeof(v_new_data) <> 'object' THEN
        RAISE EXCEPTION 'Invalid serial map payload for %: expected JSON object', v_key
          USING ERRCODE = '22023';
      END IF;
      IF v_found AND jsonb_typeof(v_current_data) = 'object' THEN
        IF v_expected_branch_id IS NOT NULL THEN
          IF EXISTS (
            SELECT 1
            FROM jsonb_each(v_current_data) AS old_kv(k, v)
            WHERE (NOT (v_new_data ? old_kv.k) OR (v_new_data->old_kv.k) IS DISTINCT FROM old_kv.v)
              AND COALESCE(
                NULLIF(btrim(COALESCE(old_kv.v->>'branchId', '')), ''),
                CASE WHEN v_key IN ('chassis_serials', 'motor_serials', 'controller_serials') THEN 'vehicle_factory' ELSE v_default_branch END
              ) <> v_expected_branch_id
          ) THEN
            RAISE EXCEPTION 'Branch ownership violation in %: attempted to modify or remove a serial belonging to another branch (expected %).',
              v_key, v_expected_branch_id
              USING ERRCODE = '42501', DETAIL = 'BRANCH_OWNERSHIP_MISMATCH';
          END IF;
        END IF;

        SELECT count(*)
          INTO v_meta_keys_removed
        FROM jsonb_object_keys(v_current_data) AS old_key
        WHERE NOT (v_new_data ? old_key);

        IF v_meta_keys_removed > 0 THEN
          v_total_serials_removed := v_total_serials_removed + v_meta_keys_removed;
          IF NOT v_allow_bulk_delete THEN
            RAISE EXCEPTION 'Unapproved removal of % serial record(s) from % blocked in PostgreSQL.',
              v_meta_keys_removed, v_key
              USING ERRCODE = '42501', DETAIL = 'BULK_SERIAL_DELETE_BLOCKED';
          END IF;
          IF length(v_deletion_reason) < 10 THEN
            RAISE EXCEPTION 'Serial map removal from % blocked: explicit deletionReason (>= 10 characters) is required.',
              v_key
              USING ERRCODE = '42501', DETAIL = 'BULK_SERIAL_DELETE_BLOCKED';
          END IF;
          IF v_max_approved_deletes < 1 OR v_max_approved_deletes > 50 OR v_total_serials_removed > v_max_approved_deletes THEN
            RAISE EXCEPTION 'Bulk serial removal blocked: total removed % exceeds approved cap % (hard max 50).',
              v_total_serials_removed, v_max_approved_deletes
              USING ERRCODE = '42501', DETAIL = 'BULK_SERIAL_DELETE_BLOCKED';
          END IF;
        END IF;
      END IF;
    END IF;
  END LOOP;

  -- Apply battery serial updates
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

  -- Apply explicitly authorized battery serial deletes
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

  -- Apply stock_records upserts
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

  -- Apply metadata upserts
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

  -- Atomic audit record insert (any failure rolls back ALL changes above)
  INSERT INTO public.reconciliation_correction_audits (
    correction_id, report_id, discrepancy_id, category, model_id, model_name,
    serial_no, action, original_values, corrected_values, admin_user_id,
    approved_at, corrected_at, reason, related_transaction_ref, snapshot_version
  ) VALUES (
    v_correction_id, v_report_id, v_discrepancy_id,
    COALESCE(v_audit->>'category', 'battery'),
    COALESCE(v_audit->>'modelId', 'bulk'),
    COALESCE(v_audit->>'modelName', 'Safe Reconciliation'),
    NULLIF(v_audit->>'serialNo', ''),
    COALESCE(v_audit->>'action', 'bulk_excess_serial_cleanup'),
    COALESCE(v_audit->'originalValues', '{}'::jsonb),
    COALESCE(v_audit->'correctedValues', '{}'::jsonb),
    v_admin_user_id,
    COALESCE((v_audit->>'approvedAt')::timestamptz, v_now),
    COALESCE((v_audit->>'correctedAt')::timestamptz, v_now),
    COALESCE(v_audit_reason, 'Admin-confirmed safe reconciliation'),
    NULLIF(v_audit->>'relatedTransactionRef', ''),
    COALESCE(v_audit->>'snapshotVersion', 'direct')
  );

  -- Atomic tombstone inserts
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
  v_admin_user_id TEXT;
  v_reason TEXT;
  v_ind_delete_auth BOOLEAN;
  v_expected_branch_id TEXT;
  v_default_branch TEXT := 'chandravadni_naka';
  v_removed_count INT := 0;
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
  v_ind_delete_auth := COALESCE((p_payload->>'individualDeleteAuthorized')::boolean, false);
  v_expected_branch_id := NULLIF(btrim(COALESCE(p_payload->>'expectedBranchId', '')), '');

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
  v_admin_user_id := NULLIF(btrim(COALESCE(v_audit->>'adminUserId', '')), '');
  v_reason := btrim(COALESCE(v_audit->>'reason', ''));

  IF v_correction_id IS NULL OR v_report_id IS NULL OR v_discrepancy_id IS NULL THEN
    RAISE EXCEPTION 'Invalid individual reconciliation auditRecord: correctionId, reportId, and discrepancyId are required'
      USING ERRCODE = '22023';
  END IF;

  IF v_admin_user_id IS NULL THEN
    RAISE EXCEPTION 'Invalid individual reconciliation auditRecord: adminUserId is required'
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

    IF v_expected_branch_id IS NOT NULL
       AND COALESCE(NULLIF(btrim(COALESCE(v_current_data->>'branchId', '')), ''), v_default_branch) <> v_expected_branch_id THEN
      RAISE EXCEPTION 'Branch ownership violation for battery serial %: expected %, found %',
        v_target_key, v_expected_branch_id, COALESCE(NULLIF(v_current_data->>'branchId', ''), v_default_branch)
        USING ERRCODE = '42501', DETAIL = 'BRANCH_OWNERSHIP_MISMATCH';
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
      IF NOT v_ind_delete_auth THEN
        RAISE EXCEPTION 'Individual battery serial deletion blocked: explicit individualDeleteAuthorized=true is required.'
          USING ERRCODE = '42501', DETAIL = 'INDIVIDUAL_DELETE_NOT_AUTHORIZED';
      END IF;
      IF length(v_reason) < 10 THEN
        RAISE EXCEPTION 'Individual battery serial deletion blocked: audit reason (>= 10 characters) is required.'
          USING ERRCODE = '42501', DETAIL = 'INDIVIDUAL_DELETE_NOT_AUTHORIZED';
      END IF;
      IF v_expected_branch_id IS NULL THEN
        RAISE EXCEPTION 'Individual battery serial deletion blocked: expectedBranchId is required for branch ownership verification.'
          USING ERRCODE = '42501', DETAIL = 'BRANCH_OWNERSHIP_REQUIRED';
      END IF;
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
    IF (v_category = 'charger' AND v_meta_key <> 'charger_serials')
       OR (v_category = 'vehicle' AND v_meta_key <> 'vehicle_serials')
       OR (v_category = 'chassis' AND v_meta_key <> 'chassis_serials')
       OR (v_category = 'motor' AND v_meta_key <> 'motor_serials')
       OR (v_category = 'controller' AND v_meta_key <> 'controller_serials')
       OR v_category NOT IN ('charger', 'vehicle', 'chassis', 'motor', 'controller') THEN
      RAISE EXCEPTION 'Invalid non-battery reconciliation category/metaKey pairing: % / %',
        v_category, v_meta_key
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

    IF v_expected_branch_id IS NOT NULL
       AND jsonb_typeof(v_current_data) = 'object'
       AND (v_current_data ? v_target_key)
       AND COALESCE(
         NULLIF(btrim(COALESCE((v_current_data->v_target_key)->>'branchId', '')), ''),
         CASE WHEN v_category IN ('chassis', 'motor', 'controller') THEN 'vehicle_factory' ELSE v_default_branch END
       ) <> v_expected_branch_id THEN
      RAISE EXCEPTION 'Branch ownership violation for % serial %: expected %, found %',
        v_category,
        v_target_key,
        v_expected_branch_id,
        COALESCE(
          NULLIF(btrim(COALESCE((v_current_data->v_target_key)->>'branchId', '')), ''),
          CASE WHEN v_category IN ('chassis', 'motor', 'controller') THEN 'vehicle_factory' ELSE v_default_branch END
        )
        USING ERRCODE = '42501', DETAIL = 'BRANCH_OWNERSHIP_MISMATCH';
    END IF;

    IF jsonb_typeof(v_current_data) = 'object' THEN
      SELECT count(*)
        INTO v_removed_count
      FROM jsonb_object_keys(v_current_data) AS old_key
      WHERE NOT (v_new_data ? old_key);

      IF v_removed_count > 1 THEN
        RAISE EXCEPTION 'Individual reconciliation cannot delete % serials at once from %.',
          v_removed_count, v_meta_key
          USING ERRCODE = '42501', DETAIL = 'BULK_SERIAL_DELETE_BLOCKED';
      END IF;
      IF v_removed_count = 1 THEN
        IF NOT v_ind_delete_auth THEN
          RAISE EXCEPTION 'Individual serial deletion from % blocked: explicit individualDeleteAuthorized=true is required.',
            v_meta_key
            USING ERRCODE = '42501', DETAIL = 'INDIVIDUAL_DELETE_NOT_AUTHORIZED';
        END IF;
        IF length(v_reason) < 10 THEN
          RAISE EXCEPTION 'Individual serial deletion from % blocked: audit reason (>= 10 characters) is required.',
            v_meta_key
            USING ERRCODE = '42501', DETAIL = 'INDIVIDUAL_DELETE_NOT_AUTHORIZED';
        END IF;
        IF v_expected_branch_id IS NULL THEN
          RAISE EXCEPTION 'Individual serial deletion from % blocked: expectedBranchId is required for branch ownership verification.',
            v_meta_key
            USING ERRCODE = '42501', DETAIL = 'BRANCH_OWNERSHIP_REQUIRED';
        END IF;
        IF EXISTS (
          SELECT 1
          FROM jsonb_object_keys(v_current_data) AS old_key
          WHERE NOT (v_new_data ? old_key)
            AND old_key <> v_target_key
        ) THEN
          RAISE EXCEPTION 'Individual serial deletion from % blocked: removed key does not match targetKey %.',
            v_meta_key, v_target_key
            USING ERRCODE = '42501', DETAIL = 'TARGET_KEY_MISMATCH';
        END IF;
      END IF;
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
    v_admin_user_id,
    COALESCE((v_audit->>'approvedAt')::timestamptz, v_now),
    COALESCE((v_audit->>'correctedAt')::timestamptz, v_now),
    v_reason,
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

-- Factory Reset ALL: require explicit confirmation + preserve audit_logs history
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

  IF COALESCE((p_payload->>'confirmed')::boolean, false) <> true
     OR upper(btrim(COALESCE(p_payload->>'confirmationPhrase', ''))) <> 'RESET ALL' THEN
    RAISE EXCEPTION 'Factory reset blocked: confirmed=true and confirmationPhrase="RESET ALL" are required in PostgreSQL.'
      USING ERRCODE = '42501', DETAIL = 'DESTRUCTIVE_OP_CONFIRMATION_REQUIRED';
  END IF;

  v_reset_epoch := NULLIF(btrim(COALESCE(p_payload->>'resetEpoch', '')), '');
  v_today_ist := NULLIF(btrim(COALESCE(p_payload->>'todayIST', '')), '');
  IF v_reset_epoch IS NULL OR v_today_ist IS NULL THEN
    RAISE EXCEPTION 'Invalid factory reset payload: resetEpoch and todayIST are required'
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
  -- Audit trail is preserved permanently; never delete public.audit_logs.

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

  INSERT INTO public.battery_metadata (key, data, updated_at)
  VALUES
    ('charger_boxes', '{}'::jsonb, v_now),
    ('charger_box_transactions', '[]'::jsonb, v_now)
  ON CONFLICT (key) DO UPDATE
    SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at;

  INSERT INTO public.audit_logs (action, details)
  VALUES (
    'FACTORY_RESET',
    jsonb_build_object(
      'resetEpoch', v_reset_epoch,
      'todayIST', v_today_ist,
      'auditHistoryPreserved', true
    )
  );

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

-- Factory Reset BRANCH: require explicit confirmation inside PostgreSQL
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

  IF COALESCE((p_payload->>'confirmed')::boolean, false) <> true
     OR upper(btrim(COALESCE(p_payload->>'confirmationPhrase', ''))) <> 'RESET BRANCH' THEN
    RAISE EXCEPTION 'Branch factory reset blocked: confirmed=true and confirmationPhrase="RESET BRANCH" are required in PostgreSQL.'
      USING ERRCODE = '42501', DETAIL = 'DESTRUCTIVE_OP_CONFIRMATION_REQUIRED';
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

-- Factory Reset CATEGORY: require explicit confirmation inside PostgreSQL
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

  IF COALESCE((p_payload->>'confirmed')::boolean, false) <> true
     OR upper(btrim(COALESCE(p_payload->>'confirmationPhrase', ''))) <> 'RESET CATEGORY' THEN
    RAISE EXCEPTION 'Category factory reset blocked: confirmed=true and confirmationPhrase="RESET CATEGORY" are required in PostgreSQL.'
      USING ERRCODE = '42501', DETAIL = 'DESTRUCTIVE_OP_CONFIRMATION_REQUIRED';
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

-- Restore Full Snapshot: require explicit confirmation for destructive replace mode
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

  IF v_mode = 'replace' THEN
    IF COALESCE((p_payload->>'confirmed')::boolean, false) <> true
       OR upper(btrim(COALESCE(p_payload->>'confirmationPhrase', ''))) <> 'RESTORE REPLACE' THEN
      RAISE EXCEPTION 'Replace restore blocked: confirmed=true and confirmationPhrase="RESTORE REPLACE" are required in PostgreSQL.'
        USING ERRCODE = '42501', DETAIL = 'DESTRUCTIVE_OP_CONFIRMATION_REQUIRED';
    END IF;
  END IF;

  v_has_serials := COALESCE((p_payload->>'hasSerials')::boolean, false);
  v_safety_sha := NULLIF(btrim(COALESCE(p_payload->>'safetyBackupSha256', '')), '');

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

-- Read-only helper for dry-run previews across all 6 inventory categories
CREATE OR REPLACE FUNCTION public.fn_count_inventory_records()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
STABLE
AS $$
DECLARE
  v_stock_records INT := 0;
  v_battery_serials INT := 0;
  v_charger_serials INT := 0;
  v_vehicle_serials INT := 0;
  v_chassis_serials INT := 0;
  v_motor_serials INT := 0;
  v_controller_serials INT := 0;
BEGIN
  SELECT count(*) INTO v_stock_records FROM public.stock_records;
  SELECT count(*) INTO v_battery_serials FROM public.battery_serials;

  SELECT COALESCE((SELECT count(*) FROM jsonb_object_keys(CASE WHEN jsonb_typeof(data) = 'object' THEN data ELSE '{}'::jsonb END)), 0)
    INTO v_charger_serials FROM public.battery_metadata WHERE key = 'charger_serials';
  SELECT COALESCE((SELECT count(*) FROM jsonb_object_keys(CASE WHEN jsonb_typeof(data) = 'object' THEN data ELSE '{}'::jsonb END)), 0)
    INTO v_vehicle_serials FROM public.battery_metadata WHERE key = 'vehicle_serials';
  SELECT COALESCE((SELECT count(*) FROM jsonb_object_keys(CASE WHEN jsonb_typeof(data) = 'object' THEN data ELSE '{}'::jsonb END)), 0)
    INTO v_chassis_serials FROM public.battery_metadata WHERE key = 'chassis_serials';
  SELECT COALESCE((SELECT count(*) FROM jsonb_object_keys(CASE WHEN jsonb_typeof(data) = 'object' THEN data ELSE '{}'::jsonb END)), 0)
    INTO v_motor_serials FROM public.battery_metadata WHERE key = 'motor_serials';
  SELECT COALESCE((SELECT count(*) FROM jsonb_object_keys(CASE WHEN jsonb_typeof(data) = 'object' THEN data ELSE '{}'::jsonb END)), 0)
    INTO v_controller_serials FROM public.battery_metadata WHERE key = 'controller_serials';

  RETURN jsonb_build_object(
    'stockRecords', v_stock_records,
    'batterySerials', v_battery_serials,
    'chargerSerials', COALESCE(v_charger_serials, 0),
    'vehicleSerials', COALESCE(v_vehicle_serials, 0),
    'chassisSerials', COALESCE(v_chassis_serials, 0),
    'motorSerials', COALESCE(v_motor_serials, 0),
    'controllerSerials', COALESCE(v_controller_serials, 0)
  );
END;
$$;

-- Strict least-privilege access (service_role only)
REVOKE ALL ON FUNCTION public.rpc_apply_reconciliation_bulk(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_apply_individual_reconciliation_correction(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_factory_reset_all(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_factory_reset_branch(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_factory_reset_category(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_restore_full_snapshot(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_count_inventory_records() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.rpc_apply_reconciliation_bulk(JSONB) TO service_role;
    GRANT EXECUTE ON FUNCTION public.rpc_apply_individual_reconciliation_correction(JSONB) TO service_role;
    GRANT EXECUTE ON FUNCTION public.rpc_factory_reset_all(JSONB) TO service_role;
    GRANT EXECUTE ON FUNCTION public.rpc_factory_reset_branch(JSONB) TO service_role;
    GRANT EXECUTE ON FUNCTION public.rpc_factory_reset_category(JSONB) TO service_role;
    GRANT EXECUTE ON FUNCTION public.rpc_restore_full_snapshot(JSONB) TO service_role;
    GRANT EXECUTE ON FUNCTION public.fn_count_inventory_records() TO service_role;
  END IF;
END
$$;

NOTIFY pgrst, 'reload schema';
