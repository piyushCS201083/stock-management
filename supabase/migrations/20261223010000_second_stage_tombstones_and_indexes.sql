-- Second-stage production optimization migration (additive & non-destructive)
-- Safe to run repeatedly in Supabase SQL Editor.

-- 1. Ensure sync_tombstones supports durable cursor-based pagination across all categories
CREATE TABLE IF NOT EXISTS public.sync_tombstones (
  id BIGSERIAL PRIMARY KEY,
  entity_type TEXT NOT NULL,
  entity_key TEXT NOT NULL,
  branch_id TEXT,
  category TEXT,
  deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  metadata JSONB DEFAULT '{}'::jsonb
);

ALTER TABLE public.sync_tombstones ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'sync_tombstones' AND policyname = 'service_role_all_sync_tombstones'
  ) THEN
    CREATE POLICY service_role_all_sync_tombstones
      ON public.sync_tombstones
      FOR ALL
      TO service_role
      USING (true)
      WITH CHECK (true);
  END IF;
END $$;

GRANT ALL ON public.sync_tombstones TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.sync_tombstones_id_seq TO service_role;

CREATE INDEX IF NOT EXISTS idx_sync_tombstones_cursor
  ON public.sync_tombstones (deleted_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_sync_tombstones_branch_cat_time
  ON public.sync_tombstones (branch_id, category, deleted_at DESC);

CREATE INDEX IF NOT EXISTS idx_sync_tombstones_entity_key
  ON public.sync_tombstones (entity_type, entity_key);

-- 2. Cursor-pagination indexes for incremental delta sync (updated_at ASC, key ASC)
CREATE INDEX IF NOT EXISTS idx_stock_records_sync_cursor
  ON public.stock_records (updated_at ASC, date ASC);

CREATE INDEX IF NOT EXISTS idx_stock_records_branch_updated
  ON public.stock_records ((COALESCE(data->>'branchId', 'main')), updated_at DESC, date DESC);

CREATE INDEX IF NOT EXISTS idx_battery_serials_sync_cursor
  ON public.battery_serials (updated_at ASC, serial_no ASC);

CREATE INDEX IF NOT EXISTS idx_battery_serials_branch_status_updated
  ON public.battery_serials ((COALESCE(data->>'branchId', 'main')), (LOWER(COALESCE(data->>'status', 'unknown'))), updated_at DESC, serial_no ASC);
