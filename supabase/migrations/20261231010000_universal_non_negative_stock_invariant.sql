-- =============================================================================
-- UNIVERSAL NON-NEGATIVE STOCK INVARIANT (Forward Migration, Safe & Idempotent)
-- Volmo Stock Management System
--
-- Prerequisites:
--   All prior migrations through:
--   20261231000000_permanent_inventory_data_protection.sql
--
-- Safety guarantees:
--   - NO DROP TABLE, NO TRUNCATE, NO table recreations.
--   - Does NOT modify, clamp, or delete any existing historical ledger rows or
--     audit logs; triggers enforce strict non-negativity on every INSERT and
--     UPDATE across all branches, categories, and columns (while allowing
--     non-worsening healing of any pre-existing legacy negative balance).
--   - Safe to re-run (uses CREATE OR REPLACE FUNCTION, IF NOT EXISTS, and
--     DROP TRIGGER IF EXISTS + CREATE TRIGGER).
--
-- Enforces database-level protections inside PostgreSQL itself:
--   1. public.stock_write_idempotency
--        - Durable server-side idempotency store preventing duplicate inward/outward
--          application on retries or double-clicks across backend restarts.
--   2. public.fn_parse_strict_ledger_int & public.fn_assert_day_record_non_negative
--        - Enforces closingStock = opening + inStock + outStock >= 0 (with outStock <= 0,
--          inStock >= 0, whole integers only, and vehicle colourLedger non-negativity).
--   3. Triggers trg_stock_records_non_negative & trg_battery_metadata_ledgers_non_negative
--        - Protects stock_records (batteries) and battery_metadata ledger maps
--          (charger_ledgers, vehicle_ledgers, chassis_ledgers, motor_ledgers,
--          controller_ledgers) against direct SQL, RPC, and application writes.
--   4. public.rpc_atomic_commit_ledger_cascade(TEXT, JSONB, TEXT)
--        - Commits primary + forward-cascaded ledger records atomically inside a
--          single PostgreSQL transaction with optional expectedLastModified guards.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Durable Idempotency Key Store (service_role-only, RLS enabled)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.stock_write_idempotency (
  request_id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  response_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_stock_write_idempotency_created_at
  ON public.stock_write_idempotency (created_at);

ALTER TABLE public.stock_write_idempotency ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "service_role_all_stock_write_idempotency" ON public.stock_write_idempotency;
CREATE POLICY "service_role_all_stock_write_idempotency"
  ON public.stock_write_idempotency
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE ALL ON TABLE public.stock_write_idempotency FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.stock_write_idempotency TO service_role;

-- -----------------------------------------------------------------------------
-- 2. Strict Integer & Universal Non-Negative Ledger Validation Functions
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_parse_strict_ledger_int(
  p_val JSONB,
  p_field TEXT,
  p_context TEXT DEFAULT 'ledger'
)
RETURNS BIGINT
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_num NUMERIC;
BEGIN
  IF p_val IS NULL OR jsonb_typeof(p_val) = 'null' THEN
    RETURN 0;
  END IF;

  IF jsonb_typeof(p_val) <> 'number' THEN
    RAISE EXCEPTION 'Invalid numeric quantity for % (%): expected whole integer', p_field, p_context
      USING ERRCODE = '22023', DETAIL = 'NEGATIVE_STOCK_INVARIANT_VIOLATION';
  END IF;

  v_num := (p_val #>> '{}')::NUMERIC;
  IF v_num <> trunc(v_num) THEN
    RAISE EXCEPTION 'Fractional stock quantity (%) is not allowed for % (%)', v_num, p_field, p_context
      USING ERRCODE = '22023', DETAIL = 'NEGATIVE_STOCK_INVARIANT_VIOLATION';
  END IF;

  RETURN v_num::BIGINT;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_assert_day_record_non_negative(
  p_new JSONB,
  p_old JSONB DEFAULT NULL,
  p_context TEXT DEFAULT 'ledger'
)
RETURNS VOID
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_col_id TEXT;
  v_open BIGINT;
  v_in BIGINT;
  v_out BIGINT;
  v_closing BIGINT;
  v_has_old BOOLEAN;
  v_old_open BIGINT;
  v_old_in BIGINT;
  v_old_out BIGINT;
  v_old_closing BIGINT;
  v_model_id TEXT;
  v_colour_name TEXT;
  v_cell JSONB;
  v_old_cell JSONB;
  v_c_open BIGINT;
  v_c_in BIGINT;
  v_c_out BIGINT;
  v_c_closing BIGINT;
  v_old_c_open BIGINT;
  v_old_c_in BIGINT;
  v_old_c_out BIGINT;
  v_old_c_closing BIGINT;
BEGIN
  IF p_new IS NULL OR jsonb_typeof(p_new) <> 'object' THEN
    RAISE EXCEPTION 'Invalid DayRecord payload in %: expected JSON object', p_context
      USING ERRCODE = '22023', DETAIL = 'NEGATIVE_STOCK_INVARIANT_VIOLATION';
  END IF;

  v_has_old := (p_old IS NOT NULL AND jsonb_typeof(p_old) = 'object');

  FOR v_col_id IN
    SELECT DISTINCT col_key
    FROM (
      SELECT jsonb_object_keys(
        CASE WHEN jsonb_typeof(p_new->'stock') = 'object' THEN p_new->'stock' ELSE '{}'::jsonb END
      ) AS col_key
      UNION
      SELECT jsonb_object_keys(
        CASE WHEN jsonb_typeof(p_new->'inStock') = 'object' THEN p_new->'inStock' ELSE '{}'::jsonb END
      ) AS col_key
      UNION
      SELECT jsonb_object_keys(
        CASE WHEN jsonb_typeof(p_new->'outStock') = 'object' THEN p_new->'outStock' ELSE '{}'::jsonb END
      ) AS col_key
    ) AS all_cols
    ORDER BY col_key ASC
  LOOP
    v_open := public.fn_parse_strict_ledger_int(
      CASE WHEN jsonb_typeof(p_new->'stock') = 'object' THEN (p_new->'stock')->v_col_id ELSE NULL END,
      'stock.' || v_col_id,
      p_context
    );
    v_in := public.fn_parse_strict_ledger_int(
      CASE WHEN jsonb_typeof(p_new->'inStock') = 'object' THEN (p_new->'inStock')->v_col_id ELSE NULL END,
      'inStock.' || v_col_id,
      p_context
    );
    v_out := public.fn_parse_strict_ledger_int(
      CASE WHEN jsonb_typeof(p_new->'outStock') = 'object' THEN (p_new->'outStock')->v_col_id ELSE NULL END,
      'outStock.' || v_col_id,
      p_context
    );
    v_closing := v_open + v_in + v_out;

    IF v_in < 0 THEN
      RAISE EXCEPTION 'Negative inward stock (%) is not allowed for column "%" in %',
        v_in, v_col_id, p_context
        USING ERRCODE = '22023', DETAIL = 'NEGATIVE_STOCK_INVARIANT_VIOLATION';
    END IF;

    IF v_out > 0 THEN
      RAISE EXCEPTION 'Positive outward stock (+%) is not allowed for column "%" in % (must be <= 0)',
        v_out, v_col_id, p_context
        USING ERRCODE = '22023', DETAIL = 'NEGATIVE_STOCK_INVARIANT_VIOLATION';
    END IF;

    IF v_has_old THEN
      v_old_open := public.fn_parse_strict_ledger_int(
        CASE WHEN jsonb_typeof(p_old->'stock') = 'object' THEN (p_old->'stock')->v_col_id ELSE NULL END,
        'old.stock.' || v_col_id,
        p_context
      );
      v_old_in := public.fn_parse_strict_ledger_int(
        CASE WHEN jsonb_typeof(p_old->'inStock') = 'object' THEN (p_old->'inStock')->v_col_id ELSE NULL END,
        'old.inStock.' || v_col_id,
        p_context
      );
      v_old_out := public.fn_parse_strict_ledger_int(
        CASE WHEN jsonb_typeof(p_old->'outStock') = 'object' THEN (p_old->'outStock')->v_col_id ELSE NULL END,
        'old.outStock.' || v_col_id,
        p_context
      );
      v_old_closing := v_old_open + v_old_in + v_old_out;
    ELSE
      v_old_open := 0;
      v_old_out := 0;
      v_old_closing := 0;
    END IF;

    IF v_open < 0 AND NOT (
      v_has_old
      AND v_old_open < 0
      AND v_open >= v_old_open
      AND NOT COALESCE((p_new->>'hasManualOpeningOverride')::BOOLEAN, false)
    ) THEN
      RAISE EXCEPTION 'Negative opening stock (%) is not allowed for column "%" in %',
        v_open, v_col_id, p_context
        USING ERRCODE = '22023', DETAIL = 'NEGATIVE_STOCK_INVARIANT_VIOLATION';
    END IF;

    IF v_closing < 0 AND (
      NOT v_has_old
      OR v_old_closing >= 0
      OR v_closing < v_old_closing
      OR abs(v_out) > abs(v_old_out)
    ) THEN
      RAISE EXCEPTION 'Negative closing stock (%) is not allowed for column "%" in % (opening=%, in=%, out=%)',
        v_closing, v_col_id, p_context, v_open, v_in, v_out
        USING ERRCODE = '22023', DETAIL = 'NEGATIVE_STOCK_INVARIANT_VIOLATION';
    END IF;
  END LOOP;

  -- Enforce vehicle colourLedger breakdown invariant when present
  IF jsonb_typeof(p_new->'colourLedger') = 'object' THEN
    FOR v_model_id IN
      SELECT key FROM jsonb_each(p_new->'colourLedger') WHERE jsonb_typeof(value) = 'object'
    LOOP
      FOR v_colour_name, v_cell IN
        SELECT key, value FROM jsonb_each((p_new->'colourLedger')->v_model_id)
      LOOP
        IF jsonb_typeof(v_cell) <> 'object' THEN
          CONTINUE;
        END IF;

        v_c_open := public.fn_parse_strict_ledger_int(v_cell->'opening', 'colourLedger.opening', p_context);
        v_c_in := public.fn_parse_strict_ledger_int(v_cell->'in', 'colourLedger.in', p_context);
        v_c_out := public.fn_parse_strict_ledger_int(v_cell->'out', 'colourLedger.out', p_context);
        v_c_closing := v_c_open + v_c_in + v_c_out;

        IF v_c_in < 0 OR v_c_out > 0 THEN
          RAISE EXCEPTION 'Invalid colourLedger movement (in=%, out=%) for "%.%" in %',
            v_c_in, v_c_out, v_model_id, v_colour_name, p_context
            USING ERRCODE = '22023', DETAIL = 'NEGATIVE_STOCK_INVARIANT_VIOLATION';
        END IF;

        v_old_cell := CASE
          WHEN v_has_old AND jsonb_typeof((p_old->'colourLedger')->v_model_id) = 'object'
          THEN ((p_old->'colourLedger')->v_model_id)->v_colour_name
          ELSE NULL
        END;

        IF v_old_cell IS NOT NULL AND jsonb_typeof(v_old_cell) = 'object' THEN
          v_old_c_open := public.fn_parse_strict_ledger_int(v_old_cell->'opening', 'old.colourLedger.opening', p_context);
          v_old_c_in := public.fn_parse_strict_ledger_int(v_old_cell->'in', 'old.colourLedger.in', p_context);
          v_old_c_out := public.fn_parse_strict_ledger_int(v_old_cell->'out', 'old.colourLedger.out', p_context);
          v_old_c_closing := v_old_c_open + v_old_c_in + v_old_c_out;
        ELSE
          v_old_c_open := 0;
          v_old_c_in := 0;
          v_old_c_out := 0;
          v_old_c_closing := 0;
        END IF;

        IF v_c_open < 0 AND NOT (
          v_old_cell IS NOT NULL
          AND jsonb_typeof(v_old_cell) = 'object'
          AND v_old_c_open < 0
          AND v_c_open >= v_old_c_open
        ) THEN
          RAISE EXCEPTION 'Negative colourLedger opening stock (%) for "%.%" in %',
            v_c_open, v_model_id, v_colour_name, p_context
            USING ERRCODE = '22023', DETAIL = 'NEGATIVE_STOCK_INVARIANT_VIOLATION';
        END IF;

        IF v_c_closing < 0 AND (
          v_old_cell IS NULL
          OR v_old_c_closing >= 0
          OR v_c_closing < v_old_c_closing
          OR abs(v_c_out) > abs(v_old_c_out)
        ) THEN
          RAISE EXCEPTION 'Negative colourLedger closing stock (%) for "%.%" in %',
            v_c_closing, v_model_id, v_colour_name, p_context
            USING ERRCODE = '22023', DETAIL = 'NEGATIVE_STOCK_INVARIANT_VIOLATION';
        END IF;
      END LOOP;
    END LOOP;
  END IF;
END;
$$;

-- -----------------------------------------------------------------------------
-- 3. Universal Table Triggers (stock_records & battery_metadata ledger maps)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_fn_stock_records_non_negative()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  PERFORM public.fn_assert_day_record_non_negative(
    NEW.data,
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.data ELSE NULL END,
    'stock_records:' || COALESCE(NEW.date, '')
  );
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_stock_records_non_negative ON public.stock_records;
CREATE TRIGGER trg_stock_records_non_negative
  BEFORE INSERT OR UPDATE ON public.stock_records
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_fn_stock_records_non_negative();

CREATE OR REPLACE FUNCTION public.trg_fn_battery_metadata_ledgers_non_negative()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_rec_key TEXT;
  v_rec_val JSONB;
  v_old_rec JSONB;
BEGIN
  IF NEW.key NOT IN (
    'charger_ledgers',
    'vehicle_ledgers',
    'chassis_ledgers',
    'motor_ledgers',
    'controller_ledgers'
  ) THEN
    RETURN NEW;
  END IF;

  IF NEW.data IS NULL OR jsonb_typeof(NEW.data) <> 'object' THEN
    RAISE EXCEPTION 'Invalid ledger metadata object for key "%"', NEW.key
      USING ERRCODE = '22023', DETAIL = 'NEGATIVE_STOCK_INVARIANT_VIOLATION';
  END IF;

  FOR v_rec_key, v_rec_val IN
    SELECT key, value FROM jsonb_each(NEW.data)
  LOOP
    v_old_rec := CASE
      WHEN TG_OP = 'UPDATE' AND OLD.data IS NOT NULL AND jsonb_typeof(OLD.data) = 'object'
      THEN OLD.data -> v_rec_key
      ELSE NULL
    END;

    IF v_old_rec IS NULL OR v_rec_val IS DISTINCT FROM v_old_rec THEN
      PERFORM public.fn_assert_day_record_non_negative(
        v_rec_val,
        v_old_rec,
        NEW.key || ':' || v_rec_key
      );
    END IF;
  END LOOP;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_battery_metadata_ledgers_non_negative ON public.battery_metadata;
CREATE TRIGGER trg_battery_metadata_ledgers_non_negative
  BEFORE INSERT OR UPDATE ON public.battery_metadata
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_fn_battery_metadata_ledgers_non_negative();

-- -----------------------------------------------------------------------------
-- 4. Atomic Cascade Commit RPC (all-or-nothing multi-day commit + trigger guard)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_atomic_commit_ledger_cascade(
  p_table TEXT,
  p_records JSONB,
  p_meta_key TEXT DEFAULT NULL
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
  v_data JSONB;
  v_expected_lm TEXT;
  v_cur_data JSONB;
  v_cur_lm TEXT;
  v_meta_map JSONB;
  v_committed INT := 0;
BEGIN
  PERFORM public.assert_maintenance_lock_shared();

  IF p_records IS NULL OR jsonb_typeof(p_records) <> 'array' THEN
    RAISE EXCEPTION 'Invalid cascade commit payload: expected JSON array'
      USING ERRCODE = '22023';
  END IF;

  IF p_table = 'stock_records' THEN
    FOR v_item IN
      SELECT elem
      FROM jsonb_array_elements(p_records) AS elem
      ORDER BY elem->>'key' ASC
    LOOP
      v_key := NULLIF(btrim(COALESCE(v_item->>'key', '')), '');
      v_data := v_item->'data';
      v_expected_lm := NULLIF(btrim(COALESCE(v_item->>'expectedLastModified', '')), '');

      IF v_key IS NULL OR v_data IS NULL THEN
        RAISE EXCEPTION 'Invalid stock_records cascade entry: key and data required'
          USING ERRCODE = '22023';
      END IF;

      SELECT sr.data INTO v_cur_data FROM public.stock_records sr WHERE sr.date = v_key FOR UPDATE;
      IF FOUND THEN
        v_cur_lm := NULLIF(btrim(COALESCE(v_cur_data->>'lastModified', '')), '');
        IF v_expected_lm IS NOT NULL AND v_cur_lm IS DISTINCT FROM v_expected_lm THEN
          RAISE EXCEPTION 'Stale or concurrently modified stock record: %', v_key
            USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
        END IF;
        UPDATE public.stock_records
        SET data = v_data,
            updated_at = v_now
        WHERE date = v_key;
      ELSE
        INSERT INTO public.stock_records (date, data, updated_at)
        VALUES (v_key, v_data, v_now);
      END IF;

      v_committed := v_committed + 1;
    END LOOP;

    RETURN jsonb_build_object('ok', true, 'table', 'stock_records', 'committed', v_committed, 'updatedAt', v_now);
  ELSIF p_table = 'battery_metadata' THEN
    IF p_meta_key NOT IN (
      'charger_ledgers',
      'vehicle_ledgers',
      'chassis_ledgers',
      'motor_ledgers',
      'controller_ledgers'
    ) THEN
      RAISE EXCEPTION 'Invalid ledger metadata key: %', COALESCE(p_meta_key, 'NULL')
        USING ERRCODE = '22023';
    END IF;

    PERFORM pg_advisory_xact_lock(public.hash_lock_key_to_bigint('meta:' || p_meta_key));
    SELECT bm.data INTO v_meta_map
    FROM public.battery_metadata bm
    WHERE bm.key = p_meta_key
    FOR UPDATE;

    IF v_meta_map IS NULL OR jsonb_typeof(v_meta_map) <> 'object' THEN
      v_meta_map := '{}'::jsonb;
    END IF;

    FOR v_item IN
      SELECT elem
      FROM jsonb_array_elements(p_records) AS elem
      ORDER BY elem->>'key' ASC
    LOOP
      v_key := NULLIF(btrim(COALESCE(v_item->>'key', '')), '');
      v_data := v_item->'data';
      v_expected_lm := NULLIF(btrim(COALESCE(v_item->>'expectedLastModified', '')), '');

      IF v_key IS NULL OR v_data IS NULL THEN
        RAISE EXCEPTION 'Invalid metadata cascade entry: key and data required'
          USING ERRCODE = '22023';
      END IF;

      v_cur_data := v_meta_map -> v_key;
      IF v_cur_data IS NOT NULL THEN
        v_cur_lm := NULLIF(btrim(COALESCE(v_cur_data->>'lastModified', '')), '');
        IF v_expected_lm IS NOT NULL AND v_cur_lm IS DISTINCT FROM v_expected_lm THEN
          RAISE EXCEPTION 'Stale or concurrently modified ledger % in %', v_key, p_meta_key
            USING ERRCODE = '40001', DETAIL = 'CONFLICT_STALE_DATA';
        END IF;
      END IF;

      v_meta_map := jsonb_set(v_meta_map, ARRAY[v_key], v_data, true);
      v_committed := v_committed + 1;
    END LOOP;

    INSERT INTO public.battery_metadata (key, data, updated_at)
    VALUES (p_meta_key, v_meta_map, v_now)
    ON CONFLICT (key) DO UPDATE
      SET data = EXCLUDED.data,
          updated_at = EXCLUDED.updated_at;

    RETURN jsonb_build_object('ok', true, 'table', 'battery_metadata', 'metaKey', p_meta_key, 'committed', v_committed, 'updatedAt', v_now);
  ELSE
    RAISE EXCEPTION 'Unsupported table in rpc_atomic_commit_ledger_cascade: %', COALESCE(p_table, 'NULL')
      USING ERRCODE = '22023';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_parse_strict_ledger_int(JSONB, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_assert_day_record_non_negative(JSONB, JSONB, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_atomic_commit_ledger_cascade(TEXT, JSONB, TEXT) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.fn_parse_strict_ledger_int(JSONB, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.fn_assert_day_record_non_negative(JSONB, JSONB, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_atomic_commit_ledger_cascade(TEXT, JSONB, TEXT) TO service_role;

NOTIFY pgrst, 'reload schema';

-- =============================================================================
-- ROLLBACK SQL (run ONLY if reverting this migration; preserves ALL data)
-- =============================================================================
-- DROP TRIGGER IF EXISTS trg_battery_metadata_ledgers_non_negative ON public.battery_metadata;
-- DROP TRIGGER IF EXISTS trg_stock_records_non_negative ON public.stock_records;
-- DROP FUNCTION IF EXISTS public.rpc_atomic_commit_ledger_cascade(TEXT, JSONB, TEXT);
-- DROP FUNCTION IF EXISTS public.trg_fn_battery_metadata_ledgers_non_negative();
-- DROP FUNCTION IF EXISTS public.trg_fn_stock_records_non_negative();
-- DROP FUNCTION IF EXISTS public.fn_assert_day_record_non_negative(JSONB, JSONB, TEXT);
-- DROP FUNCTION IF EXISTS public.fn_parse_strict_ledger_int(JSONB, TEXT, TEXT);
-- DROP TABLE IF EXISTS public.stock_write_idempotency;
-- NOTIFY pgrst, 'reload schema';
