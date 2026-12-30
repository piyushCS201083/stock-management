import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { hashLockKeyToBigInt } from '../server/db.ts';

const MIGRATIONS_DIR = path.resolve('supabase/migrations');

const PRIOR_MIGRATIONS = [
  '20261122000000_init_stock_register.sql',
  '20261223000000_optimization_indexes_and_tombstones.sql',
  '20261223010000_second_stage_tombstones_and_indexes.sql',
  '20261223020000_keyset_sync_rpc_and_audit.sql',
  '20261224000000_charger_box_inventory.sql',
  '20261227000000_reconciliation_correction_audit.sql',
  '20261227010000_reconciliation_bulk_rpc.sql',
  '20261227020000_conditional_rest_writers_rpc.sql',
  '20261227030000_atomic_maintenance_and_individual_reconciliation_rpc.sql',
  '20261228000000_factory_reset_charger_boxes_and_protected_keys.sql',
  '20261228010000_p0_5_admin_security_hardening.sql',
  '20261228020000_p0_5_password_change_maintenance_lock.sql',
  '20261230000000_strict_serial_enforcement_and_partner_search.sql',
];

const CLEANUP_MIGRATION = '20261230010000_complete_serial_less_stock_cleanup.sql';

async function createBootstrappedSupabaseDb(seedLegacy = false): Promise<PGlite> {
  const db = new PGlite();

  // Create standard Supabase roles so RLS policies and GRANT/REVOKE execute identically to Supabase
  await db.exec(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
    END
    $$;
  `);

  // Apply all migrations prior to strict serial enforcement (20261230000000)
  for (const file of PRIOR_MIGRATIONS) {
    if (file === '20261230000000_strict_serial_enforcement_and_partner_search.sql' && seedLegacy) {
      await seedComprehensiveScenario(db);
    }
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    await db.exec(sql);
  }

  // Apply the hardened cleanup migration
  const cleanupSql = fs.readFileSync(path.join(MIGRATIONS_DIR, CLEANUP_MIGRATION), 'utf8');
  await db.exec(cleanupSql);

  return db;
}

async function seedComprehensiveScenario(db: PGlite) {
  // Pre-existing unrelated tombstone that rollback must NEVER delete
  await db.query(
    `INSERT INTO public.sync_tombstones (entity_type, entity_key, branch_id, category, deleted_at)
     VALUES ('serial', 'PRE-EXISTING-DELETED-001', 'morar', 'battery', NOW() - INTERVAL '1 hour')`
  );

  // Battery serials: valid, missing redundant payload serialNo (valid!), definite invalid,
  // whitespace-padded duplicate of valid serial, duplicate synthetic case variants, and ambiguous records
  await db.query(
    `INSERT INTO public.battery_serials (serial_no, data) VALUES
      ('BAT-VALID-001', '{"serialNo":"BAT-VALID-001","branchId":"morar","modelId":"m60","status":"in_stock","inwardCause":"Factory Inward"}'::jsonb),
      ('BAT-VALID-NOPAYLOAD', '{"branchId":"morar","modelId":"m60","status":"in_stock","inwardCause":"Factory Inward"}'::jsonb),
      ('BAT-VALID-DISPATCHED', '{"serialNo":"BAT-VALID-DISPATCHED","branchId":"morar","modelId":"m60","status":"dispatched"}'::jsonb),
      ('VEPL-DUP-100', '{"serialNo":"VEPL-DUP-100","branchId":"morar","modelId":"m60","status":"in_stock"}'::jsonb),
      (' VEPL-DUP-100 ', '{"serialNo":"VEPL-DUP-100","branchId":"morar","modelId":"m60","status":"in_stock"}'::jsonb),
      ('BAT-OUT-001', '{"serialNo":"BAT-OUT-001","branchId":"morar","modelId":"m60","status":"in_stock"}'::jsonb),
      ('bat-out-001', '{"serialNo":"bat-out-001","branchId":"morar","modelId":"m60","status":"in_stock"}'::jsonb),
      ('BAT-GRID-001', '{"serialNo":"BAT-GRID-001","branchId":"morar","modelId":"m60","status":"in_stock","inwardCause":"Direct spreadsheet edit"}'::jsonb),
      ('BAT-AMBIG-MISMATCH', '{"serialNo":"BAT-DIFFERENT-999","branchId":"morar","modelId":"m60","status":"in_stock"}'::jsonb),
      ('BAT-AMBIG-BADTYPE', '{"serialNo":12345,"branchId":"morar","modelId":"m60","status":"in_stock"}'::jsonb),
      ('BAT-AMBIG-NONOBJ', '"corrupted-string-payload"'::jsonb)`
  );

  // Stock records:
  // morar latest valid date (2026-12-30) has duplicate rows — both must be reconciled.
  // Recorded closing for m60 = 10 opening + 2 in - abs(-4 out) = 8.
  // Surviving active serials for morar/m60 = BAT-VALID-001, BAT-VALID-NOPAYLOAD, VEPL-DUP-100, BAT-AMBIG-MISMATCH, BAT-AMBIG-BADTYPE = 5.
  // (BAT-AMBIG-NONOBJ resolves to branch chandravadni_naka / model '' because payload is non-object.)
  // So unbacked excess = 8 - 5 = 3 units per duplicate latest-date row.
  // Also include a malformed date row ('bad-date') which MUST NOT outrank 2026-12-30!
  await db.query(
    `INSERT INTO public.stock_records (date, data) VALUES
      ('morar::2026-12-20', '{"branchId":"morar","date":"2026-12-20","stock":{"m60":99},"inStock":{"m60":0},"outStock":{"m60":0}}'::jsonb),
      ('morar::2026-12-30', '{"branchId":"morar","date":"2026-12-30","stock":{"m60":10},"inStock":{"m60":2},"outStock":{"m60":-4},"lastModified":"2026-12-30T08:00:00Z"}'::jsonb),
      ('morar::30-12-2026', '{"branchId":"morar","date":"30-12-2026","stock":{"m60":10},"inStock":{"m60":2},"outStock":{"m60":-4},"isAutoGenerated":true,"lastModified":"2026-12-30T07:00:00Z"}'::jsonb),
      ('morar::bad-date', '{"branchId":"morar","date":"bad-date","stock":{"m60":50},"inStock":{"m60":0},"outStock":{"m60":0}}'::jsonb)`
  );

  // Build 30 valid chargers for a protected FULL 30-charger box + 1 synthetic + 1 ambiguous charger
  const chargerSerialsMap: Record<string, any> = {};
  const box30Serials: string[] = [];
  for (let i = 1; i <= 30; i += 1) {
    const sn = `CHG-FULL-${String(i).padStart(3, '0')}`;
    box30Serials.push(sn);
    chargerSerialsMap[sn] = {
      serialNo: sn,
      branchId: 'morar',
      modelId: 'chg_48v',
      status: 'in_stock',
    };
  }
  chargerSerialsMap['CHG-SVC-999'] = {
    serialNo: 'CHG-SVC-999',
    branchId: 'morar',
    modelId: 'chg_48v',
    status: 'in_stock',
  };
  chargerSerialsMap['CHG-AMBIG-1'] = {
    serialNo: 'CHG-WRONG-SERIAL',
    branchId: 'morar',
    modelId: 'chg_48v',
    status: 'in_stock',
  };

  // Relational charger_boxes & charger_box_items (valid box + 1 synthetic item)
  await db.query(
    `INSERT INTO public.charger_boxes (id, box_code, box_name, model_id, model_name, branch_id, status, inward_date)
     VALUES ('BOX-REL-30', 'BOX-REL-30', 'BOX 30', 'chg_48v', '48V', 'morar', 'full', '30/12/2026')`
  );
  for (const sn of box30Serials) {
    await db.query(
      `INSERT INTO public.charger_box_items (box_id, charger_serial_no) VALUES ('BOX-REL-30', $1)`,
      [sn]
    );
  }
  await db.query(
    `INSERT INTO public.charger_box_items (box_id, charger_serial_no) VALUES ('BOX-REL-30', 'CHG-RCV-BAD')`
  );

  // Metadata charger_boxes: 1 valid 30-charger full box + 1 in_transit box with missing non-synthetic ref + 1 active box with 1 synthetic ref
  const chargerBoxesMeta = {
    'BOX-FULL-30': {
      id: 'BOX-FULL-30',
      boxCode: 'BOX-FULL-30',
      status: 'full',
      branchId: 'morar',
      serialNos: box30Serials,
    },
    'BOX-TRANSIT-1': {
      id: 'BOX-TRANSIT-1',
      boxCode: 'BOX-TRANSIT-1',
      status: 'in_transit',
      branchId: 'morar',
      serialNos: ['CHG-TRANSIT-REAL-1', 'CHG-OUT-SYNTH'],
    },
    'BOX-STALE-1': {
      id: 'BOX-STALE-1',
      boxCode: 'BOX-STALE-1',
      status: 'partial',
      branchId: 'morar',
      serialNos: ['CHG-FULL-001', 'CHG-AMBIG-1', 'CHG-REP-STALE', 'CHG-GHOST-MISSING'],
    },
  };

  // Vehicle serials: 1 Red valid (model total = 1, colour Red = 1), 0 Black
  // vehicle_ledgers: model total closing = 1 (matches!), BUT colourLedger has Red=1, Black=2 (unbacked colour excess = 2!)
  const vehicleSerialsMeta = {
    'VEH-RED-01': {
      branchId: 'morar',
      modelId: 'v_e1',
      batchNo: 'Red',
      status: 'in_stock',
    },
    'VEH-REP-BAD': {
      serialNo: 'VEH-REP-BAD',
      branchId: 'morar',
      modelId: 'v_e1',
      batchNo: 'Black',
      status: 'in_stock',
    },
  };
  const vehicleLedgersMeta = {
    'morar::2026-12-30': {
      branchId: 'morar',
      date: '2026-12-30',
      stock: { v_e1: 1 },
      inStock: { v_e1: 0 },
      outStock: { v_e1: 0 },
      colourLedger: {
        v_e1: {
          Red: { opening: 1, in: 0, out: 0 },
          Black: { opening: 1, in: 0, out: 0 },
          black: { opening: 2, in: 1, out: -2 }, // 2 + 1 - 2 = 1 -> combined Black/black closing = 2, active = 0
        },
      },
    },
  };

  // Legacy charger_records: explicit zero closing MUST stay 0 (not recalculated), negative outward subtracted properly
  const chargerRecordsMeta = {
    'morar::2026-12-30': {
      branchId: 'morar',
      date: '2026-12-30',
      items: {
        chg_zero: { opening: 5, inward: 5, outward: 0, closing: 0 },
        chg_neg_out: { opening: 40, inward: 0, outward: -5 }, // 40 - 5 = 35; surviving chg_48v = 0 for chg_neg_out -> excess 35
      },
    },
  };

  // Unreceived vs received branch_transfers
  const branchTransfersMeta = [
    {
      id: 'TRF-PENDING-1',
      category: 'battery',
      items: [
        {
          received: false,
          serialNos: ['BAT-VALID-001', 'BAT-OUT-TRF', '  '],
          serialDetails: [{ serialNo: 'BAT-VALID-001' }, { serialNo: 'BAT-OUT-TRF' }],
        },
        {
          received: true,
          serialNos: ['BAT-RCV-HIST-KEEP'],
          serialDetails: [{ serialNo: 'BAT-RCV-HIST-KEEP' }],
        },
      ],
    },
  ];

  // Manufacturing logs (read-only audit check, never deleted)
  const manufacturingLogsMeta = {
    'MFG-1': { chassisNo: 'CHS-OUT-LOG-1' },
  };

  const metaEntries: Array<[string, any]> = [
    ['charger_serials', chargerSerialsMap],
    ['vehicle_serials', vehicleSerialsMeta],
    ['chassis_serials', { 'CHS-REAL-1': { branchId: 'vehicle_factory', modelId: 'c1', status: 'in_stock' } }],
    ['motor_serials', {}],
    ['controller_serials', {}],
    ['charger_ledgers', { 'morar::2026-12-30': { branchId: 'morar', date: '2026-12-30', stock: { chg_48v: 35 }, inStock: { chg_48v: 0 }, outStock: { chg_48v: 0 } } }],
    ['vehicle_ledgers', vehicleLedgersMeta],
    ['chassis_ledgers', {}],
    ['motor_ledgers', {}],
    ['controller_ledgers', {}],
    ['charger_records', chargerRecordsMeta],
    ['vehicle_records', {}],
    ['charger_boxes', chargerBoxesMeta],
    ['branch_transfers', branchTransfersMeta],
    ['manufacturing_logs', manufacturingLogsMeta],
  ];

  for (const [k, v] of metaEntries) {
    await db.query(
      `INSERT INTO public.battery_metadata (key, data) VALUES ($1, $2::jsonb)`,
      [k, JSON.stringify(v)]
    );
  }
}

test('PG Cleanup 1: Installation, idempotent re-apply, prior migration compatibility, and role permissions', async () => {
  const db = await createBootstrappedSupabaseDb(true);
  try {

    // Re-applying 20261230010000 must succeed idempotently with zero auto-deletion
    const cleanupSql = fs.readFileSync(path.join(MIGRATIONS_DIR, CLEANUP_MIGRATION), 'utf8');
    await db.exec(cleanupSql);

    // Confirm zero data was deleted on migration install
    const batCount = await db.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM public.battery_serials');
    assert.equal(Number(batCount.rows[0].cnt), 11);

    const backupCount = await db.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM public.invalid_serial_cleanup_backup');
    assert.equal(Number(backupCount.rows[0].cnt), 0);

    // Verify canonical Rank 0 advisory lock hash matches Node.js bit-for-bit
    const pgHash = await db.query<{ h: string }>(
      `SELECT public.hash_lock_key_to_bigint('system:maintenance')::text AS h`
    );
    assert.equal(pgHash.rows[0].h, hashLockKeyToBigInt('system:maintenance').toString());

    // Verify Supabase least-privilege permissions: anon/authenticated revoked, service_role granted
    const privs = await db.query<{ role_name: string; can_exec: boolean }>(`
      SELECT r.rolname AS role_name,
             has_function_privilege(r.rolname, 'public.rpc_cleanup_invalid_serials_with_backup(boolean, boolean)', 'EXECUTE') AS can_exec
      FROM pg_roles r
      WHERE r.rolname IN ('anon', 'authenticated', 'service_role')
      ORDER BY r.rolname
    `);
    const privMap = Object.fromEntries(privs.rows.map((p) => [p.role_name, p.can_exec]));
    assert.equal(privMap.anon, false);
    assert.equal(privMap.authenticated, false);
    assert.equal(privMap.service_role, true);

    const tblPrivs = await db.query<{ role_name: string; can_select: boolean }>(`
      SELECT r.rolname AS role_name,
             has_table_privilege(r.rolname, 'public.invalid_serial_cleanup_backup', 'SELECT') AS can_select
      FROM pg_roles r
      WHERE r.rolname IN ('anon', 'authenticated', 'service_role')
    `);
    const tblMap = Object.fromEntries(tblPrivs.rows.map((p) => [p.role_name, p.can_select]));
    assert.equal(tblMap.anon, false);
    assert.equal(tblMap.authenticated, false);
    assert.equal(tblMap.service_role, true);
  } finally {
    await db.close();
  }
});

test('PG Cleanup 2: Genuine read-only dry-run (including inside READ ONLY tx) matches execution 1:1 with zero side effects', async () => {
  const db = await createBootstrappedSupabaseDb(true);
  try {

    // Default / p_confirm=false without p_dry_run=true must abort with ERRCODE 22023
    await assert.rejects(
      () => db.query('SELECT public.rpc_cleanup_invalid_serials_with_backup()'),
      (err: any) => err?.code === '22023'
    );
    await assert.rejects(
      () => db.query('SELECT public.rpc_cleanup_invalid_serials_with_backup(false)'),
      (err: any) => err?.code === '22023'
    );

    // Run dry-run inside a strict PostgreSQL READ ONLY transaction!
    await db.exec('BEGIN READ ONLY');
    const dryRes = await db.query<{ res: any }>(
      'SELECT public.rpc_cleanup_invalid_serials_with_backup(false, true) AS res'
    );
    const dryWithConfirmTrue = await db.query<{ res: any }>(
      'SELECT public.rpc_cleanup_invalid_serials_with_backup(true, true) AS res'
    );
    await db.exec('ROLLBACK');

    const dry = dryRes.rows[0].res;
    assert.equal(dry.dryRun, true);
    assert.equal(dry.readOnly, true);
    assert.equal(dry.cleanupBatchId, null);
    assert.equal(dry.tombstonesInserted, 0);
    assert.equal(dryWithConfirmTrue.rows[0].res.dryRun, true);

    // Verify ZERO side effects after dry-run
    assert.equal(Number((await db.query<{ c: string }>('SELECT count(*)::text AS c FROM public.invalid_serial_cleanup_backup')).rows[0].c), 0);
    assert.equal(Number((await db.query<{ c: string }>('SELECT count(*)::text AS c FROM public.sync_tombstones')).rows[0].c), 1); // only pre-existing
    assert.equal(Number((await db.query<{ c: string }>('SELECT count(*)::text AS c FROM public.audit_logs')).rows[0].c), 0);
    assert.equal(Number((await db.query<{ c: string }>('SELECT count(*)::text AS c FROM public.battery_serials')).rows[0].c), 11);

    // Inspect exact proposed breakdown
    assert.equal(dry.deletedBatterySerials, 4); // ' VEPL-DUP-100 ', 'BAT-OUT-001', 'bat-out-001', 'BAT-GRID-001'
    assert.equal(dry.deletedMetadataSerials, 2); // 'CHG-SVC-999', 'VEH-REP-BAD'
    assert.equal(dry.deletedChargerBoxItems, 1); // 'CHG-RCV-BAD'
    assert.equal(dry.ambiguousRecordsSkipped, 4); // 3 battery + 1 charger
    assert.equal(dry.tombstonesToInsert, 4); // BAT-OUT-001 (deduped), BAT-GRID-001, CHG-SVC-999, VEH-REP-BAD (' VEPL-DUP-100 ' suppressed!)
    assert.equal(dry.reconciledStockRecords, 2); // both morar::2026-12-30 and morar::30-12-2026
    assert.equal(dry.reconciledMetadataLedgers, 2); // charger_ledgers + vehicle_ledgers (colour excess!)
    assert.equal(dry.reconciledVehicleColours, 1); // Black/black combined excess
    assert.equal(dry.reconciledLegacyRecords, 1); // charger_records chg_neg_out (chg_zero stayed 0!)
    assert.equal(dry.cleanedPendingTransferItems, 1);
    assert.equal(dry.cleanedStaleChargerBoxRefs, 3); // BOX-TRANSIT-1: CHG-OUT-SYNTH; BOX-STALE-1: CHG-REP-STALE + CHG-GHOST-MISSING

    // Now execute real cleanup and assert counts match dry-run 1:1
    const execRes = await db.query<{ res: any }>(
      'SELECT public.rpc_cleanup_invalid_serials_with_backup(true) AS res'
    );
    const exec = execRes.rows[0].res;
    assert.equal(exec.dryRun, false);
    assert.ok(exec.cleanupBatchId);
    assert.equal(exec.deletedBatterySerials, dry.deletedBatterySerials);
    assert.equal(exec.deletedMetadataSerials, dry.deletedMetadataSerials);
    assert.equal(exec.deletedChargerBoxItems, dry.deletedChargerBoxItems);
    assert.equal(exec.ambiguousRecordsSkipped, dry.ambiguousRecordsSkipped);
    assert.equal(exec.tombstonesInserted, dry.tombstonesToInsert);
    assert.equal(exec.reconciledStockRecords, dry.reconciledStockRecords);
    assert.equal(exec.reconciledMetadataLedgers, dry.reconciledMetadataLedgers);
    assert.equal(exec.reconciledVehicleColours, dry.reconciledVehicleColours);
    assert.equal(exec.reconciledLegacyRecords, dry.reconciledLegacyRecords);
    assert.equal(exec.cleanedPendingTransferItems, dry.cleanedPendingTransferItems);
    assert.equal(exec.cleanedStaleChargerBoxRefs, dry.cleanedStaleChargerBoxRefs);
  } finally {
    await db.close();
  }
});

test('PG Cleanup 3: Definite invalid deleted, valid & ambiguous preserved, duplicate tombstone safety, charger box & history safety', async () => {
  const db = await createBootstrappedSupabaseDb(true);
  try {
    const exec = (await db.query<{ res: any }>('SELECT public.rpc_cleanup_invalid_serials_with_backup(true, false) AS res')).rows[0].res;

    // 1. Valid & ambiguous battery serials MUST survive; definite invalid MUST be gone
    const survivingBat = (await db.query<{ serial_no: string }>('SELECT serial_no FROM public.battery_serials ORDER BY serial_no')).rows.map((r) => r.serial_no);
    assert.deepEqual(survivingBat, [
      'BAT-AMBIG-BADTYPE',
      'BAT-AMBIG-MISMATCH',
      'BAT-AMBIG-NONOBJ',
      'BAT-VALID-001',
      'BAT-VALID-DISPATCHED',
      'BAT-VALID-NOPAYLOAD',
      'VEPL-DUP-100',
    ]);

    // 2. Duplicate/surviving tombstone safety:
    //    - 'VEPL-DUP-100' MUST NOT have a tombstone (padded duplicate deleted while clean row survived)
    //    - 'BAT-OUT-001' MUST have strictly ONE deduplicated tombstone (despite 'BAT-OUT-001' + 'bat-out-001')
    const tsRows = (await db.query<{ entity_key: string; entity_type: string; metadata: any }>(
      `SELECT entity_key, entity_type, metadata FROM public.sync_tombstones ORDER BY id`
    )).rows;
    assert.equal(tsRows.some((t) => t.entity_key === 'VEPL-DUP-100'), false, 'Surviving valid duplicate must NOT be tombstoned');
    assert.equal(tsRows.filter((t) => t.entity_key === 'BAT-OUT-001').length, 1, 'Case-variant synthetic deletes must emit 1 deduplicated tombstone');
    assert.equal(tsRows.filter((t) => t.metadata?.cleanupBatchId === exec.cleanupBatchId).length, 4);

    // 3. stock_records: both duplicate latest-date rows reduced to 5 (preserving ambiguous backing); bad-date untouched
    const srRows = (await db.query<{ date: string; data: any }>('SELECT date, data FROM public.stock_records ORDER BY date')).rows;
    const byDate = Object.fromEntries(srRows.map((r) => [r.date, r.data]));
    assert.equal(byDate['morar::2026-12-30'].stock.m60, 5);
    assert.equal(byDate['morar::2026-12-30'].inStock.m60, 0);
    assert.equal(byDate['morar::2026-12-30'].outStock.m60, 0);
    assert.equal(byDate['morar::30-12-2026'].stock.m60, 5);
    assert.equal(byDate['morar::bad-date'].stock.m60, 50, 'Malformed date row must not outrank valid latest date');
    assert.equal(byDate['morar::2026-12-20'].stock.m60, 99, 'Historical date row must remain untouched');

    // 4. Vehicle colourLedger: Black/black consolidated & zeroed independently while Red stays 1
    const vLed = (await db.query<{ data: any }>(`SELECT data FROM public.battery_metadata WHERE key = 'vehicle_ledgers'`)).rows[0].data;
    assert.equal(vLed['morar::2026-12-30'].colourLedger.v_e1.Red.opening, 1);
    assert.equal(vLed['morar::2026-12-30'].colourLedger.v_e1.Black.opening, 0);
    assert.equal(vLed['morar::2026-12-30'].colourLedger.v_e1.black.opening, 0);

    // 5. Legacy charger_records: explicit 0 stayed 0; negative outward (-5) reconciled from 35 down to 0
    const cRec = (await db.query<{ data: any }>(`SELECT data FROM public.battery_metadata WHERE key = 'charger_records'`)).rows[0].data;
    assert.equal(cRec['morar::2026-12-30'].items.chg_zero.closing, 0);
    assert.equal(cRec['morar::2026-12-30'].items.chg_neg_out.closing, 0);

    // 6. Charger boxes: valid 30-charger box untouched, in_transit status & real ref preserved, ambiguous ref kept in BOX-STALE-1
    const boxes = (await db.query<{ data: any }>(`SELECT data FROM public.battery_metadata WHERE key = 'charger_boxes'`)).rows[0].data;
    assert.equal(boxes['BOX-FULL-30'].status, 'full');
    assert.equal(boxes['BOX-FULL-30'].serialNos.length, 30);
    assert.equal(boxes['BOX-TRANSIT-1'].status, 'in_transit');
    assert.deepEqual(boxes['BOX-TRANSIT-1'].serialNos, ['CHG-TRANSIT-REAL-1']);
    assert.deepEqual(boxes['BOX-STALE-1'].serialNos, ['CHG-FULL-001', 'CHG-AMBIG-1']);

    // 7. Transfers: unreceived cleaned, received history untouched; manufacturing_logs untouched
    const trfs = (await db.query<{ data: any }>(`SELECT data FROM public.battery_metadata WHERE key = 'branch_transfers'`)).rows[0].data;
    assert.deepEqual(trfs[0].items[0].serialNos, ['BAT-VALID-001']);
    assert.deepEqual(trfs[0].items[1].serialNos, ['BAT-RCV-HIST-KEEP']);
    const mfg = (await db.query<{ data: any }>(`SELECT data FROM public.battery_metadata WHERE key = 'manufacturing_logs'`)).rows[0].data;
    assert.equal(mfg['MFG-1'].chassisNo, 'CHS-OUT-LOG-1');

    // 8. Audit report explicitly surfaces ambiguous records requiring manual review
    assert.equal(exec.after.manualReviewRequired, true);
    assert.equal(exec.after.ambiguousSerialsTotal, 4);
    assert.equal(exec.after.allCleanupTargetsClear, true);
    assert.equal(exec.after.allChecksPassed, false); // false because 4 ambiguous records still need manual review!
  } finally {
    await db.close();
  }
});

test('PG Cleanup 4: Clean rollback restores exact DB records + tombstones, leaves unrelated tombstones, keeps CHECK constraints, and blocks double rollback', async () => {
  const db = await createBootstrappedSupabaseDb(true);
  try {
    const beforeBat = (await db.query('SELECT serial_no, data FROM public.battery_serials ORDER BY serial_no')).rows;
    const beforeSr = (await db.query('SELECT date, data FROM public.stock_records ORDER BY date')).rows;
    const beforeCbi = (await db.query('SELECT id, box_id, charger_serial_no FROM public.charger_box_items ORDER BY id')).rows;
    const beforeMeta = (await db.query('SELECT key, data FROM public.battery_metadata ORDER BY key')).rows;

    const exec = (await db.query<{ res: any }>('SELECT public.rpc_cleanup_invalid_serials_with_backup(true) AS res')).rows[0].res;
    const batchId = exec.cleanupBatchId;

    const check = (await db.query<{ res: any }>(
      'SELECT public.fn_check_strict_serial_cleanup_rollback_conflicts($1) AS res',
      [batchId]
    )).rows[0].res;
    assert.equal(check.canRollback, true);
    assert.equal(check.conflictCount, 0);

    const rb = (await db.query<{ res: any }>(
      'SELECT public.rpc_rollback_strict_serial_cleanup($1) AS res',
      [batchId]
    )).rows[0].res;
    assert.equal(rb.ok, true);
    assert.equal(rb.syncStateRestored, true);
    assert.equal(rb.restoredBatterySerials, 4);
    assert.equal(rb.restoredChargerBoxItems, 1);
    assert.equal(rb.tombstonesRemoved, 4);

    // Exact state restored
    assert.deepEqual((await db.query('SELECT serial_no, data FROM public.battery_serials ORDER BY serial_no')).rows, beforeBat);
    assert.deepEqual((await db.query('SELECT date, data FROM public.stock_records ORDER BY date')).rows, beforeSr);
    assert.deepEqual((await db.query('SELECT id, box_id, charger_serial_no FROM public.charger_box_items ORDER BY id')).rows, beforeCbi);
    assert.deepEqual((await db.query('SELECT key, data FROM public.battery_metadata ORDER BY key')).rows, beforeMeta);

    // Both NOT VALID check constraints from 20261230000000 must still be present after rollback
    const chks = (await db.query<{ conname: string; convalidated: boolean }>(`
      SELECT conname, convalidated FROM pg_constraint
      WHERE conrelid = 'public.battery_serials'::regclass
        AND conname IN ('chk_battery_serials_non_empty', 'chk_battery_serials_no_synthetic_token')
      ORDER BY conname
    `)).rows;
    assert.deepEqual(chks, [
      { conname: 'chk_battery_serials_no_synthetic_token', convalidated: false },
      { conname: 'chk_battery_serials_non_empty', convalidated: false },
    ]);

    // Pre-existing unrelated tombstone MUST still exist
    const tsLeft = (await db.query<{ entity_key: string }>('SELECT entity_key FROM public.sync_tombstones')).rows;
    assert.deepEqual(tsLeft.map((t) => t.entity_key), ['PRE-EXISTING-DELETED-001']);

    // Double rollback MUST abort with ERRCODE 55000
    await assert.rejects(
      () => db.query('SELECT public.rpc_rollback_strict_serial_cleanup($1)', [batchId]),
      (err: any) => err?.code === '55000'
    );
  } finally {
    await db.close();
  }
});

test('PG Cleanup 5: Conflict-safe rollback aborts atomically (ERRCODE 40001) on post-cleanup legitimate stock writes', async () => {
  const db = await createBootstrappedSupabaseDb(true);
  try {
    const exec = (await db.query<{ res: any }>('SELECT public.rpc_cleanup_invalid_serials_with_backup(true) AS res')).rows[0].res;
    const batchId = exec.cleanupBatchId;

    // Simulate legitimate post-cleanup inventory updates:
    // 1. User creates a new valid stock movement in stock_records
    await db.query(
      `UPDATE public.stock_records
       SET data = jsonb_set(data, '{inStock,m60}', '7'::jsonb)
       WHERE date = 'morar::2026-12-30'`
    );
    // 2. User re-creates a previously deleted serial key
    await db.query(
      `INSERT INTO public.battery_serials (serial_no, data)
       VALUES ('BAT-GRID-001', '{"serialNo":"BAT-GRID-001","branchId":"morar","modelId":"m60","status":"in_stock"}'::jsonb)`
    );
    // 3. User updates charger_serials metadata map
    await db.query(
      `UPDATE public.battery_metadata
       SET data = data || '{"CHG-NEW-AFTER-CLEANUP":{"serialNo":"CHG-NEW-AFTER-CLEANUP","branchId":"morar","modelId":"chg_48v","status":"in_stock"}}'::jsonb
       WHERE key = 'charger_serials'`
    );

    // Pre-flight conflict check catches ALL 3 conflicts
    const check = (await db.query<{ res: any }>(
      'SELECT public.fn_check_strict_serial_cleanup_rollback_conflicts($1) AS res',
      [batchId]
    )).rows[0].res;
    assert.equal(check.canRollback, false);
    assert.equal(check.conflictCount, 3);

    // Actual rollback MUST abort with ERRCODE 40001 and overwrite NOTHING
    await assert.rejects(
      () => db.query('SELECT public.rpc_rollback_strict_serial_cleanup($1)', [batchId]),
      (err: any) => err?.code === '40001'
    );

    // Confirm post-cleanup legitimate data survived untouched
    const sr = (await db.query<{ data: any }>(`SELECT data FROM public.stock_records WHERE date = 'morar::2026-12-30'`)).rows[0].data;
    assert.equal(sr.inStock.m60, 7);
    const chg = (await db.query<{ data: any }>(`SELECT data FROM public.battery_metadata WHERE key = 'charger_serials'`)).rows[0].data;
    assert.ok(chg['CHG-NEW-AFTER-CLEANUP']);
    const tsCount = Number((await db.query<{ c: string }>('SELECT count(*)::text AS c FROM public.sync_tombstones')).rows[0].c);
    assert.equal(tsCount, 5, 'Aborted rollback must not remove any tombstones');
  } finally {
    await db.close();
  }
});

test('PG Cleanup 6: Repeated execution is completely idempotent with zero additional changes or tombstones', async () => {
  const db = await createBootstrappedSupabaseDb(true);
  try {
    await db.query('SELECT public.rpc_cleanup_invalid_serials_with_backup(true)');
    const tsAfterFirst = Number((await db.query<{ c: string }>('SELECT count(*)::text AS c FROM public.sync_tombstones')).rows[0].c);

    // Dry-run after first execution shows zero changes
    const drySecond = (await db.query<{ res: any }>(
      'SELECT public.rpc_cleanup_invalid_serials_with_backup(false, true) AS res'
    )).rows[0].res;
    assert.equal(drySecond.deletedBatterySerials, 0);
    assert.equal(drySecond.deletedMetadataSerials, 0);
    assert.equal(drySecond.deletedChargerBoxItems, 0);
    assert.equal(drySecond.reconciledStockRecords, 0);
    assert.equal(drySecond.reconciledMetadataLedgers, 0);
    assert.equal(drySecond.reconciledVehicleColours, 0);
    assert.equal(drySecond.reconciledLegacyRecords, 0);
    assert.equal(drySecond.tombstonesToInsert, 0);
    assert.equal(drySecond.ambiguousRecordsSkipped, 4);

    // Actual second execution produces zero changes & zero new tombstones
    const execSecond = (await db.query<{ res: any }>(
      'SELECT public.rpc_cleanup_invalid_serials_with_backup(true) AS res'
    )).rows[0].res;
    assert.equal(execSecond.deletedBatterySerials, 0);
    assert.equal(execSecond.deletedMetadataSerials, 0);
    assert.equal(execSecond.deletedChargerBoxItems, 0);
    assert.equal(execSecond.reconciledStockRecords, 0);
    assert.equal(execSecond.tombstonesInserted, 0);
    assert.equal(execSecond.after.allCleanupTargetsClear, true);
    assert.equal(
      Number((await db.query<{ c: string }>('SELECT count(*)::text AS c FROM public.sync_tombstones')).rows[0].c),
      tsAfterFirst
    );
  } finally {
    await db.close();
  }
});

test('PG Cleanup 7: Legacy backup rows lacking after_data abort rollback safely rather than blindly overwriting', async () => {
  const db = await createBootstrappedSupabaseDb(true);
  try {
    const fakeBatch = '11111111-2222-3333-4444-555555555555';
    await db.query(
      `INSERT INTO public.invalid_serial_cleanup_backup (cleanup_batch_id, source_table, category, entity_key, reason, row_data, after_data)
       VALUES ($1, 'stock_records', 'battery', 'morar::2026-12-30', 'legacy_snapshot_no_after', '{"stock":{"m60":1}}'::jsonb, NULL)`,
      [fakeBatch]
    );

    const check = (await db.query<{ res: any }>(
      'SELECT public.fn_check_strict_serial_cleanup_rollback_conflicts($1) AS res',
      [fakeBatch]
    )).rows[0].res;
    assert.equal(check.canRollback, false);
    assert.equal(check.conflicts[0].reason, 'missing_post_cleanup_snapshot');

    await assert.rejects(
      () => db.query('SELECT public.rpc_rollback_strict_serial_cleanup($1)', [fakeBatch]),
      (err: any) => err?.code === '40001'
    );
  } finally {
    await db.close();
  }
});
