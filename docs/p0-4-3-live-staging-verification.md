# Volmo Stock Management V1.4.0-alpha — P0-4.3 Controlled Live Staging Verification Runbook

> **SAFETY WARNING:** Execute **ONLY** against an isolated **staging** PostgreSQL / Supabase project with synthetic test records. **Never** run these scenarios against production inventory.

## Prerequisites
1. Provision a disposable staging Supabase/PostgreSQL database matching production PostgreSQL major version.
2. Apply migrations in order through `20261227030000_atomic_maintenance_and_individual_reconciliation_rpc.sql`, then apply the new forward migration `supabase/migrations/20261228000000_factory_reset_charger_boxes_and_protected_keys.sql` (confirming a staging DB that already applied `20261227030000` cleanly upgrades to `20261228000000`).
3. Verify RPC definitions, protected-key guards (`session_signing_secrets`, `backup_schedule_meta`, `backup_meta`), `charger_boxes` reset behavior, and `service_role`-only grants (`anon_exec = false`, `auth_exec = false`, `service_role_exec = true`) using the read-only `VERIFICATION SQL` query at the bottom of `20261228000000_factory_reset_charger_boxes_and_protected_keys.sql`.
4. Confirm two **independent** database sessions/connections (`Conn A` and `Conn B` via `psql` or two separate `pg.Client` connections) pointed at `STAGING_DATABASE_URL`.

## Helper: Seed Synthetic Staging Data
Insert synthetic records with prefix `STG-` (never real serials), plus verify protected keys (`admin_credentials`, `branch_credentials`, `session_signing_secrets`, `backup_meta`, `backup_schedule_meta`) contain test values you expect to survive resets.

---

## Scenario 1 — Ordinary Writer vs Exclusive Factory Reset (`system:maintenance`)
- **Conn A:**
  ```sql
  BEGIN;
  SELECT pg_advisory_xact_lock(public.hash_lock_key_to_bigint('system:maintenance'));
  -- Hold lock open while running Conn B
  ```
- **Conn B (independent session):**
  ```sql
  BEGIN;
  SET LOCAL lock_timeout = '2s';
  SELECT pg_advisory_xact_lock_shared(public.hash_lock_key_to_bigint('system:maintenance'));
  -- Expected: SQLSTATE 55P03 (lock timeout) -> app maps to HTTP 409 ConcurrentWriteConflictError
  ROLLBACK;
  ```
- Also verify via Supabase REST RPC (`rpc_conditional_write_stock_record`):
  - **Expected:** `ERRCODE = 40001`, `DETAIL = 'MAINTENANCE_LOCK_ACTIVE'` → HTTP `409`.
- **Conn A:** `ROLLBACK;`
- **Verify factory reset coverage:** Run `rpc_factory_reset_all` against staging with synthetic `charger_boxes`, `charger_box_transactions`, `stock_records`, `battery_serials`, and protected keys populated. Confirm `charger_boxes = '{}'` and `charger_box_transactions = '[]'`, while `admin_credentials`, `branch_credentials`, `session_signing_secrets`, `backup_meta`, and `backup_schedule_meta` remain byte-for-byte unchanged.

## Scenario 2 — Ordinary Writer vs Full Snapshot Restore
- **Conn A:** Start `restoreFullDatabaseSnapshot(..., { mode: 'replace' })` (or open a TX acquiring `pg_advisory_xact_lock(hash_lock_key_to_bigint('system:maintenance'))` then `pg_advisory_xact_lock(hash_lock_key_to_bigint('system:full_restore'))` and `LOCK TABLE stock_records, battery_serials, battery_metadata IN SHARE ROW EXCLUSIVE MODE`).
- **Conn B:** Invoke `saveRecordWithStatus` / `rpc_conditional_write_stock_record` with a `2s` `lock_timeout`.
- **Expected:** Conn B blocks until timeout (`55P03`) or fails fast (`40001` / `MAINTENANCE_LOCK_ACTIVE`) → HTTP `409`. No partial row written.
- **Conn A:** Commit (or rollback) and confirm `pg_locks` has zero remaining advisory locks for `system:maintenance` or `system:full_restore`.

## Scenario 3 — Individual Serial Update vs Reconciliation Deletion
- Seed `STG-REC-46` in `battery_serials` with expected JSONB snapshot `E0`.
- **Conn A:** Read `E0` (do not write yet).
- **Conn B:** Execute `DELETE FROM public.battery_serials WHERE serial_no = 'STG-REC-46' AND data IS NOT DISTINCT FROM $E0::jsonb RETURNING serial_no;` and `COMMIT;`.
- **Conn A:** Execute `UPDATE public.battery_serials SET data = $new::jsonb, updated_at = NOW() WHERE serial_no = 'STG-REC-46' AND data IS NOT DISTINCT FROM $E0::jsonb RETURNING serial_no;`.
- **Expected:** `0 rows` returned (app raises `ConcurrentWriteConflictError`, HTTP `409`). `STG-REC-46` stays deleted and is NOT resurrected.

## Scenario 4 — Purge vs Competing Serial Modification
- Seed synthetic serial `AUTO-STG-47` with snapshot `E0`.
- **Conn A:** Start purge and read `E0`.
- **Conn B:** Update `AUTO-STG-47` (`notes = 'competing_edit'`) using conditional SQL and `COMMIT;`.
- **Conn A:** Execute `DELETE FROM public.battery_serials WHERE serial_no = 'AUTO-STG-47' AND data IS NOT DISTINCT FROM $E0::jsonb RETURNING serial_no;`.
- **Expected:** `0 rows` returned → HTTP `409`. Competing edit `'competing_edit'` remains intact; no orphan tombstone or partial ledger edit commits.

## Scenario 5 — Metadata Writer vs Branch Reset
- **Conn A:** Begin `rpc_factory_reset_branch` (or acquire exclusive `system:maintenance` lock and hold open).
- **Conn B:** Attempt `saveColumnsWithStatus` / `rpc_conditional_write_metadata('columns', ...)`.
- **Expected:** Conn B fails with `55P03` (PG direct) or `40001 / MAINTENANCE_LOCK_ACTIVE` (Supabase REST) → HTTP `409`.
- **Conn A:** Finish/rollback reset. Confirm unaffected branches' records remain intact.

## Scenario 6 — Charger-Box Writer vs Category Reset (`charger`)
- Seed synthetic box `stg_box_1`, transaction `stg_btx_1`, and charger serial `STG-CHG-1`.
- **Conn A:** Begin `rpc_factory_reset_category` with `category = 'charger'` (holds exclusive `system:maintenance`).
- **Conn B:** Attempt charger-box mutation (`withAtomicChargerBoxStore` / `saveChargerSerialWithStatus` / `rpc_conditional_write_metadata('charger_boxes', ...)`).
- **Expected:** Conn B blocked/rejected with HTTP `409`.
- **Conn A:** Commit `factoryResetCategoryData('charger')`. Confirm `charger_boxes = '{}'`, `charger_box_transactions = '[]'`, `charger_serials = '{}'`, while `stock_records`, `vehicle_serials`, and protected auth/config keys remain untouched.

## Scenario 7 — Rollback and Subsequent Lock Release
- **Conn A (shared lock):** `BEGIN; SELECT pg_advisory_xact_lock_shared(hash_lock_key_to_bigint('system:maintenance'));` → induce mid-TX error → `ROLLBACK;`.
- **Check `pg_locks`:**
  ```sql
  SELECT locktype, mode, granted, pid
  FROM pg_locks
  WHERE locktype = 'advisory'
    AND (classid::bigint << 32 | objid::bigint) = public.hash_lock_key_to_bigint('system:maintenance');
  ```
  - **Expected:** `0 rows`.
- **Conn B (exclusive lock):** Acquire exclusive `system:maintenance`, induce mid-TX error (or `ROLLBACK`), re-check `pg_locks` → **Expected:** `0 rows`.
- **Conn C (ordinary writer):** Immediately perform a normal conditional insert/update on a `STG-` row → **Expected:** succeeds with `1 row` and commits cleanly without hanging or HTTP `409`.

## Sign-Off Criteria
Record actual staging timestamps, PostgreSQL version, `pg_locks` output, HTTP status codes, and row counts for Scenarios 1–7, then clean up all `STG-` synthetic records. Production release approval requires independent sign-off on all 7 live staging scenarios.
