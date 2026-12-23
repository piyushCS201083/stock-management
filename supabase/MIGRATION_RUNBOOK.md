# Supabase Migration Runbook

All migrations in `supabase/migrations/` are **additive, repeatable, and non-destructive** (no tables or rows are dropped).

## Migration Order
1. `20261122000000_init_stock_register.sql` — Core tables (`stock_records`, `battery_metadata`, `battery_serials`, `audit_logs`), RLS, and initial indexes.
2. `20261223000000_optimization_indexes_and_tombstones.sql` — Initial `sync_tombstones` table and JSONB reporting indexes.
3. `20261223010000_second_stage_tombstones_and_indexes.sql` — Durable cursor indexes and `metadata` column on `sync_tombstones`.
4. `20261223020000_keyset_sync_rpc_and_audit.sql` — Complete idempotent package adding:
   - `BEFORE UPDATE` `updated_at` triggers (`public.set_updated_at_now()`).
   - Keyset cursor indexes (`idx_stock_records_sync_cursor`, `idx_battery_serials_sync_cursor`, `idx_battery_metadata_sync_cursor`, `idx_sync_tombstones_cursor_id`).
   - Database-level keyset RPCs (`rpc_sync_records_page`, `rpc_sync_serials_page`, `rpc_sync_tombstones_page`, `rpc_sync_metadata_page`) returning microsecond-exact UTC timestamps.
   - Atomic distributed backup lock RPCs (`rpc_acquire_backup_lock`, `rpc_renew_backup_lock`) backed by `battery_metadata` row `key = 'backup_meta'`.
   - Strict `service_role`-only RLS policies, table grants, and RPC execute permissions (`anon` and `authenticated` revoked).

## How to Apply
- **Supabase SQL Editor**: Open the dashboard SQL Editor and execute each file in order (or `20261223020000_keyset_sync_rpc_and_audit.sql` on an already-initialized database).
- **Supabase CLI**: Run `supabase link --project-ref <your-project-ref>` then `supabase db push`.

## Required Permissions & Security Model
- The backend Express server connects via `DATABASE_URL` / `SUPABASE_DB_URL` (direct PostgreSQL) or `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` / `SUPABASE_SECRET_KEY`.
- RLS is enabled on all 5 tables. Only `service_role` has table, sequence, and RPC permissions.
- Credential/secret metadata rows (`admin_credentials`, `branch_credentials`, `session_signing_secrets`, `backup_meta`, `sync_tombstones`) are explicitly excluded from `rpc_sync_metadata_page`.

## Verification & Rollback
- Run the commented **Verification SQL** block at the bottom of `20261223020000_keyset_sync_rpc_and_audit.sql` to confirm row counts, RLS, policies, indexes, triggers, and RPCs.
- To revert only the third-stage RPCs/triggers without affecting stored stock data, run the commented **Rollback SQL** block at the bottom of the same file.
