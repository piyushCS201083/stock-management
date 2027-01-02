import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  __setDbAdaptersForTesting,
  __setLocalDataFileForTesting,
  __setReconciliationAdaptersForTesting,
  applyReconciliationWithReport,
  bulkSaveSerialsWithStatus,
  commitAtomicStockTransactionServer,
  deleteChargerSerial,
  deleteOrphanOrExcessSerialIndividual,
  deleteSerial,
  deleteVehicleSerial,
  discardBranchTransfers,
  generateReconciliationReport,
  getChargerBoxes,
  getAllChargerSerials,
  getAllManufacturingLogs,
  getAllRecords,
  getAllSerials,
  getAllVehicleSerials,
  getBranchTransfers,
  getSyncTombstonesSince,
  receiveBranchTransfersWithAtomicCommitServer,
  resolveAllDiscrepanciesAndUndo,
  saveChargerLedgerWithStatus,
  bulkSaveChargerSerialsWithStatus,
  saveRecordWithStatus,
  saveSerialWithStatus,
  saveVehicleLedgerWithStatus,
  bulkSaveVehicleSerialsWithStatus,
} from '../server/db.ts';
import type { BatterySerialItem, ChargerBox, DayRecord } from '../src/types/stock.ts';

function makeIsolatedEnv(initialDb: Record<string, any> = {}) {
  const prevCache = process.env.LOCAL_DB_CACHE_PATH;
  const prevDbUrl = process.env.DATABASE_URL;
  const prevSupaUrl = process.env.SUPABASE_URL;
  const prevSupaKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'perm-resurrect-'));
  const dbPath = path.join(tmpDir, 'db.json');

  const seed = {
    records: {},
    serials: {},
    columns: [
      { id: '60x24_flat', name: '60x24 Flat', isDefault: true },
      { id: '60x30_flat', name: '60x30 Flat', isDefault: false },
    ],
    chargerLedgers: {},
    chargerSerials: {},
    chargerColumns: [{ id: 'chg_60v', name: '60V Charger', isDefault: true }],
    chargerBoxes: {},
    vehicleLedgers: {},
    vehicleSerials: {},
    vehicleColumns: [{ id: 'veh_pro', name: 'Volmo Pro', isDefault: true }],
    chassisLedgers: {},
    chassisSerials: {},
    chassisColumns: [{ id: 'chs_std', name: 'Std Chassis', isDefault: true }],
    motorLedgers: {},
    motorSerials: {},
    motorColumns: [{ id: 'mtr_1200', name: '1200W Motor', isDefault: true }],
    controllerLedgers: {},
    controllerSerials: {},
    controllerColumns: [{ id: 'ctl_60v', name: '60V Controller', isDefault: true }],
    branchTransfers: [],
    manufacturingLogs: {},
    reconciliationCorrectionAudits: [],
    logs: [],
    ...initialDb,
  };
  fs.writeFileSync(dbPath, JSON.stringify(seed, null, 2), 'utf8');

  process.env.LOCAL_DB_CACHE_PATH = dbPath;
  __setLocalDataFileForTesting(dbPath);
  delete process.env.DATABASE_URL;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  __setDbAdaptersForTesting({
    pgPool: null,
    isPostgresConnected: false,
    supabaseClient: null,
    isSupabaseReady: false,
  });
  __setReconciliationAdaptersForTesting({}, { clearReportCache: true });

  return {
    dbPath,
    cleanup() {
      if (prevCache === undefined) delete process.env.LOCAL_DB_CACHE_PATH;
      else process.env.LOCAL_DB_CACHE_PATH = prevCache;
      if (prevDbUrl !== undefined) process.env.DATABASE_URL = prevDbUrl;
      if (prevSupaUrl !== undefined) process.env.SUPABASE_URL = prevSupaUrl;
      if (prevSupaKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevSupaKey;
      __setDbAdaptersForTesting({
        pgPool: null,
        isPostgresConnected: false,
        supabaseClient: null,
        isSupabaseReady: false,
      });
      __setReconciliationAdaptersForTesting({}, { clearReportCache: true });
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test('P0-Resurrection 1: Deleted unnecessary serials stay permanently deleted against stale offline saves & REST keyset sync loads all tombstones', async () => {
  const env = makeIsolatedEnv();
  try {
    const oldTime = new Date(Date.now() - 60_000).toISOString();
    await saveRecordWithStatus({
      date: '20-02-2026',
      branchId: 'chandravadni_naka',
      stock: { '60x24_flat': 1 },
      inStock: { '60x24_flat': 0 },
      outStock: { '60x24_flat': 0 },
      inCause: {},
      outCause: {},
      lastModified: oldTime,
    } as DayRecord);

    await saveSerialWithStatus({
      serialNo: 'BAT-STALE-01',
      modelId: '60x24_flat',
      modelName: '60x24 Flat',
      branchId: 'chandravadni_naka',
      status: 'in_stock',
      inwardDate: '20-02-2026',
      updatedAt: oldTime,
      lastModified: oldTime,
      history: [
        {
          id: 'e1',
          type: 'in',
          date: '20-02-2026',
          branchId: 'chandravadni_naka',
          cause: 'Initial inward',
          timestamp: oldTime,
        },
      ],
    });

    const delRes = await deleteSerial('BAT-STALE-01', 'chandravadni_naka');
    assert.equal(delRes.success, true);

    // Stale client with pre-delete timestamp cannot resurrect BAT-STALE-01 via single or bulk save
    await assert.rejects(
      () =>
        saveSerialWithStatus({
          serialNo: 'BAT-STALE-01',
          modelId: '60x24_flat',
          modelName: '60x24 Flat',
          branchId: 'chandravadni_naka',
          status: 'in_stock',
          inwardDate: '20-02-2026',
          updatedAt: oldTime,
          lastModified: oldTime,
          history: [],
        }),
      /permanently deleted|CONCURRENT_WRITE_CONFLICT/i,
      'Stale single save must be blocked by server tombstone'
    );

    await assert.rejects(
      () =>
        bulkSaveSerialsWithStatus([
          {
            serialNo: 'BAT-STALE-01',
            modelId: '60x24_flat',
            modelName: '60x24 Flat',
            branchId: 'chandravadni_naka',
            status: 'in_stock',
            inwardDate: '20-02-2026',
            updatedAt: oldTime,
            lastModified: oldTime,
            history: [],
          },
        ]),
      /permanently deleted/i,
      'Stale bulk save must reject tombstoned serial'
    );
    const batAfterRejectedBulk = await getAllSerials();
    assert.equal(batAfterRejectedBulk['BAT-STALE-01'], undefined);

    // Explicit intentional recreation (Test C semantics) still works with newer timestamp
    const recreateRes = await saveSerialWithStatus(
      {
        serialNo: 'BAT-STALE-01',
        modelId: '60x24_flat',
        modelName: '60x24 Flat',
        branchId: 'chandravadni_naka',
        status: 'in_stock',
        inwardDate: '21-02-2026',
        history: [
          {
            id: 'e2',
            type: 'in',
            date: '21-02-2026',
            branchId: 'chandravadni_naka',
            cause: 'Re-registered unit',
            timestamp: new Date(Date.now() + 2000).toISOString(),
          },
        ],
      },
      'master',
      { rejectIfCurrentlyActive: true }
    );
    assert.equal(recreateRes.item.serialNo, 'BAT-STALE-01', 'Explicit Test C recreation after delete must succeed');

    // Charger & Vehicle deletion tombstones also block stale offline pushes
    await bulkSaveChargerSerialsWithStatus([
      {
        serialNo: 'CHG-STALE-01',
        modelId: 'chg_60v',
        modelName: '60V Charger',
        branchId: 'chandravadni_naka',
        status: 'in_stock',
        inwardDate: '20-02-2026',
        updatedAt: oldTime,
        lastModified: oldTime,
        history: [],
      },
    ]);
    await deleteChargerSerial('CHG-STALE-01');
    await assert.rejects(
      () =>
        bulkSaveChargerSerialsWithStatus([
          {
            serialNo: 'CHG-STALE-01',
            modelId: 'chg_60v',
            modelName: '60V Charger',
            branchId: 'chandravadni_naka',
            status: 'in_stock',
            inwardDate: '20-02-2026',
            updatedAt: oldTime,
            lastModified: oldTime,
            history: [],
          },
        ]),
      /permanently deleted/i
    );
    assert.equal((await getAllChargerSerials())['CHG-STALE-01'], undefined);

    await bulkSaveVehicleSerialsWithStatus([
      {
        serialNo: 'VEH-STALE-01',
        modelId: 'veh_pro',
        modelName: 'Volmo Pro',
        branchId: 'vehicle_factory',
        status: 'in_stock',
        inwardDate: '20-02-2026',
        updatedAt: oldTime,
        lastModified: oldTime,
        history: [],
      },
    ]);
    await deleteVehicleSerial('VEH-STALE-01');
    await assert.rejects(
      () =>
        bulkSaveVehicleSerialsWithStatus([
          {
            serialNo: 'VEH-STALE-01',
            modelId: 'veh_pro',
            modelName: 'Volmo Pro',
            branchId: 'vehicle_factory',
            status: 'in_stock',
            inwardDate: '20-02-2026',
            updatedAt: oldTime,
            lastModified: oldTime,
            history: [],
          },
        ]),
      /permanently deleted/i
    );
    assert.equal((await getAllVehicleSerials())['VEH-STALE-01'], undefined);

    // Supabase REST keyset pagination test for getSyncTombstonesSince (>1000 rows across 2 pages)
    const fakeRows = Array.from({ length: 1005 }, (_, i) => ({
      id: i + 1,
      entity_type: 'serial',
      entity_key: `BAT-REST-${i}`,
      branch_id: 'chandravadni_naka',
      category: 'battery',
      deleted_at: new Date(Date.now() - 5000 + i).toISOString(),
    }));
    const mockSupa = {
      from: (table: string) => {
        assert.equal(table, 'sync_tombstones');
        let gtId = 0;
        let curTs = '';
        let curId = 0;
        let lim = 1000;
        const chain: any = {
          select: () => chain,
          eq: () => chain,
          gt: (col: string, val: number) => {
            if (col === 'id') gtId = val;
            return chain;
          },
          gte: () => chain,
          in: () => chain,
          or: (expr: string) => {
            const m = /deleted_at\.gt\."?([^",]+)"?,and\(deleted_at\.eq\."?([^",]+)"?,id\.gt\.(\d+)\)/.exec(expr);
            if (m) {
              curTs = m[1];
              curId = Number(m[3]);
            }
            return chain;
          },
          order: () => chain,
          limit: (n: number) => {
            lim = n;
            return chain;
          },
          then: (resolve: any) => {
            const curMs = curTs ? Date.parse(curTs) : 0;
            const page = fakeRows
              .filter((r) => {
                if (curTs) {
                  const rMs = Date.parse(r.deleted_at);
                  return rMs > curMs || (rMs === curMs && r.id > curId);
                }
                return r.id > gtId;
              })
              .slice(0, lim);
            resolve({ data: page, error: null });
          },
        };
        return chain;
      },
    };
    __setDbAdaptersForTesting({ supabaseClient: mockSupa as any, isSupabaseReady: true });
    const restTombstones = await getSyncTombstonesSince(
      new Date(Date.now() - 60_000).toISOString(),
      ['chandravadni_naka'],
      ['battery']
    );
    assert.equal(restTombstones.length, 1005, 'REST tombstone reader must paginate past 1000 rows');
  } finally {
    env.cleanup();
  }
});

test('P0-Resurrection 2: Atomic dispatch+transfer, atomic receive+rollback, discard return, and clean reconciliation report without false loops', async () => {
  const env = makeIsolatedEnv();
  try {
    const t0 = new Date(Date.now() - 10_000).toISOString();
    const t1 = new Date().toISOString();

    // Seed Branch A stock with BAT-TRF-01 in_stock and Branch B initial ledger
    const savedA = await saveRecordWithStatus({
      date: '20-02-2026',
      branchId: 'chandravadni_naka',
      stock: { '60x24_flat': 1 },
      inStock: { '60x24_flat': 0 },
      outStock: { '60x24_flat': 0 },
      inCause: {},
      outCause: {},
      lastModified: t0,
    } as DayRecord);

    await saveSerialWithStatus({
      serialNo: 'BAT-TRF-01',
      modelId: '60x24_flat',
      modelName: '60x24 Flat',
      branchId: 'chandravadni_naka',
      status: 'in_stock',
      inwardDate: '19-02-2026',
      history: [
        {
          id: 'evt_in_1',
          type: 'in',
          date: '19-02-2026',
          branchId: 'chandravadni_naka',
          cause: 'Factory supply',
          timestamp: t0,
        },
      ],
    });

    const savedMorar = await saveRecordWithStatus({
      date: '20-02-2026',
      branchId: 'morar',
      stock: { '60x24_flat': 0 },
      inStock: { '60x24_flat': 0 },
      outStock: { '60x24_flat': 0 },
      inCause: {},
      outCause: {},
      lastModified: t0,
    } as DayRecord);

    // 1. Atomic dispatch + pendingTransfer in ONE server transaction
    const atomicDispatchRes = await commitAtomicStockTransactionServer(
      {
        category: 'battery',
        record: {
          date: '20-02-2026',
          branchId: 'chandravadni_naka',
          stock: { '60x24_flat': 1 },
          inStock: { '60x24_flat': 0 },
          outStock: { '60x24_flat': -1 },
          outCause: { '60x24_flat': 'Sent to Morar' },
          totalOutCause: 'Sent to Morar',
          transactions: [
            {
              id: 'tx_trf_out_1',
              timestamp: t1,
              date: '20-02-2026',
              branchId: 'chandravadni_naka',
              category: 'battery',
              action: 'out',
              modelId: '60x24_flat',
              modelName: '60x24 Flat',
              quantity: 1,
              serialNos: ['BAT-TRF-01'],
            },
          ],
          lastModified: t1,
        } as any,
        dispatchedSerials: [
          {
            serialNo: 'BAT-TRF-01',
            modelId: '60x24_flat',
            modelName: '60x24 Flat',
            branchId: 'chandravadni_naka',
            status: 'dispatched',
            inwardDate: '19-02-2026',
            outwardDate: '20-02-2026',
            outwardCause: 'Sent to Morar',
            history: [
              {
                id: 'evt_out_1',
                type: 'out',
                date: '20-02-2026',
                branchId: 'chandravadni_naka',
                cause: 'Sent to Morar',
                timestamp: t1,
              },
              {
                id: 'evt_in_1',
                type: 'in',
                date: '19-02-2026',
                branchId: 'chandravadni_naka',
                cause: 'Factory supply',
                timestamp: t0,
              },
            ],
          },
        ],
        expectedLastModified: savedA.record.lastModified,
        pendingTransfer: {
          fromBranchId: 'chandravadni_naka',
          toBranchId: 'morar',
          date: '20-02-2026',
          category: 'battery',
          items: [
            {
              modelId: '60x24_flat',
              modelName: '60x24 Flat',
              quantity: 1,
              serialNos: ['BAT-TRF-01'],
            },
          ],
        },
      },
      'master'
    );

    assert.ok(atomicDispatchRes.createdTransfer?.id, 'Atomic dispatch must create pending transfer');
    const trfId = atomicDispatchRes.createdTransfer!.id;

    // 2. While pending, reconciliation MUST report ZERO discrepancies (no false inconsistent_transfer_state!)
    const pendingReport = await generateReconciliationReport({ categories: ['battery'] });
    assert.equal(
      pendingReport.discrepancies.length,
      0,
      `Valid pending transfer must produce 0 discrepancies, got: ${JSON.stringify(pendingReport.discrepancies)}`
    );

    // 3. Dry-run Resolve All must NOT treat this valid pending transfer as broken
    const dryUndo = await resolveAllDiscrepanciesAndUndo({
      confirmedByAdmin: false,
      categories: ['battery'],
    });
    assert.equal(dryUndo.summary.undoneBrokenTransfers, 0);
    assert.equal(dryUndo.summary.cleanedTransferReferences, 0);

    // 4. Simulated conflict during atomic receive MUST roll back branch_transfers to pending!
    await assert.rejects(
      () =>
        receiveBranchTransfersWithAtomicCommitServer(
          [{ transferId: trfId }],
          'Morar Clerk',
          'morar_user',
          undefined,
          {
            receivingDate: '20-02-2026',
            atomicCommit: {
              category: 'battery',
              record: {
                date: '20-02-2026',
                branchId: 'morar',
                stock: { '60x24_flat': 0 },
                inStock: { '60x24_flat': 1 },
                outStock: { '60x24_flat': 0 },
                inCause: {},
                outCause: {},
                lastModified: new Date().toISOString(),
              } as DayRecord,
              activeSerials: [
                {
                  serialNo: 'BAT-TRF-01',
                  modelId: '60x24_flat',
                  modelName: '60x24 Flat',
                  branchId: 'morar',
                  status: 'in_stock',
                  inwardDate: '20-02-2026',
                  history: [
                    {
                      id: 'evt_in_morar',
                      type: 'in',
                      date: '20-02-2026',
                      branchId: 'morar',
                      cause: 'Received from Chandravadni Naka',
                      timestamp: new Date().toISOString(),
                    },
                  ],
                },
              ],
              expectedLastModified: 'STALE-VERSION-FORCES-409',
            },
          }
        )
    );
    const transfersAfterRollback = await getBranchTransfers();
    const rolledBackTrf = transfersAfterRollback.find((t) => t.id === trfId);
    assert.equal(rolledBackTrf?.status, 'pending', 'Failed destination commit must roll back transfer receipt to pending');

    // 5. Succeeding atomic receive commits both transfer receipt and destination inward stock
    const rcvOk = await receiveBranchTransfersWithAtomicCommitServer(
      [{ transferId: trfId }],
      'Morar Clerk',
      'morar_user',
      undefined,
      {
        receivingDate: '20-02-2026',
        atomicCommit: {
          category: 'battery',
          record: {
            date: '20-02-2026',
            branchId: 'morar',
            stock: { '60x24_flat': 0 },
            inStock: { '60x24_flat': 1 },
            outStock: { '60x24_flat': 0 },
            inCause: {},
            outCause: {},
            transactions: [
              {
                id: 'tx_trf_in_1',
                timestamp: new Date().toISOString(),
                date: '20-02-2026',
                branchId: 'morar',
                category: 'battery',
                action: 'in',
                modelId: '60x24_flat',
                modelName: '60x24 Flat',
                quantity: 1,
                serialNos: ['BAT-TRF-01'],
                performedBy: 'morar_user',
              },
            ],
            lastModified: new Date().toISOString(),
          } as DayRecord,
          activeSerials: [
            {
              serialNo: 'BAT-TRF-01',
              modelId: '60x24_flat',
              modelName: '60x24 Flat',
              branchId: 'morar',
              status: 'in_stock',
              inwardDate: '20-02-2026',
              history: [
                {
                  id: 'evt_in_morar',
                  type: 'in',
                  date: '20-02-2026',
                  branchId: 'morar',
                  cause: 'Received from Chandravadni Naka',
                  timestamp: new Date().toISOString(),
                },
                {
                  id: 'evt_out_1',
                  type: 'out',
                  date: '20-02-2026',
                  branchId: 'chandravadni_naka',
                  cause: 'Sent to Morar',
                  timestamp: t1,
                },
                {
                  id: 'evt_in_1',
                  type: 'in',
                  date: '19-02-2026',
                  branchId: 'chandravadni_naka',
                  cause: 'Factory supply',
                  timestamp: t0,
                },
              ],
            },
          ],
          expectedLastModified: savedMorar.record.lastModified,
        },
      }
    );
    assert.ok(rcvOk.atomicResult?.record, 'Atomic receive must persist destination record');
    const cleanReport = await generateReconciliationReport({ categories: ['battery'] });
    assert.equal(cleanReport.discrepancies.length, 0, 'Completed transfer must leave 0 discrepancies');

    // 6. Test Discard Return pending transfer produces 0 false location_mismatch discrepancies
    const returnEnvSend = await commitAtomicStockTransactionServer(
      {
        category: 'battery',
        record: {
          ...rcvOk.atomicResult!.record,
          outStock: { '60x24_flat': -1 },
          lastModified: new Date().toISOString(),
        },
        dispatchedSerials: [
          {
            serialNo: 'BAT-TRF-01',
            modelId: '60x24_flat',
            modelName: '60x24 Flat',
            branchId: 'morar',
            status: 'dispatched',
            inwardDate: '20-02-2026',
            outwardDate: '20-02-2026',
            history: [
              {
                id: 'evt_out_ret_prep',
                type: 'out',
                date: '20-02-2026',
                branchId: 'morar',
                cause: 'Sent to Thatipur',
                timestamp: new Date().toISOString(),
              },
              ...(rcvOk.atomicResult!.savedSerials[0]?.history || []),
            ],
          },
        ],
        pendingTransfer: {
          fromBranchId: 'morar',
          toBranchId: 'thatipur',
          date: '20-02-2026',
          category: 'battery',
          items: [
            {
              modelId: '60x24_flat',
              modelName: '60x24 Flat',
              quantity: 1,
              serialNos: ['BAT-TRF-01'],
            },
          ],
        },
      },
      'morar_user'
    );
    const discardRes = await discardBranchTransfers(
      [{ transferId: returnEnvSend.createdTransfer!.id }],
      'Thatipur Clerk',
      'Wrong model sent',
      'thatipur_user'
    );
    assert.equal(discardRes.createdReturns.length, 1);
    const postDiscardReport = await generateReconciliationReport({ categories: ['battery'] });
    const locMismatches = postDiscardReport.discrepancies.filter(
      (d) => d.discrepancyType === 'location_mismatch'
    );
    assert.equal(
      locMismatches.length,
      0,
      'Valid discard return ticket awaiting sender re-receipt must NOT trigger false location_mismatch'
    );
  } finally {
    env.cleanup();
  }
});

test('P0-Resurrection 3: deleteOrphanOrExcessSerialIndividual enforces P0 guards, removes unnecessary serial + dangling box/mfg/transfer refs permanently, and leaves active serials untouched in bulk reconciliation', async () => {
  const chargerBox: ChargerBox = {
    id: 'box_unnec_1',
    boxCode: 'BOX-U1',
    boxName: 'Box U1',
    productType: 'charger',
    inwardDate: '20-02-2026',
    branchId: 'chandravadni_naka',
    modelId: 'chg_60v',
    modelName: '60V Charger',
    capacity: 30,
    serialNos: ['CHG-KEEP-1', 'CHG-UNNEC-1'],
    status: 'partial',
    createdAt: '2026-02-20T00:00:00.000Z',
    updatedAt: '2026-02-20T00:00:00.000Z',
  };

  const env = makeIsolatedEnv({
    chargerBoxes: { [chargerBox.id]: chargerBox },
    manufacturingLogs: {
      mfg_orphan_test: {
        id: 'mfg_orphan_test',
        date: '20-02-2026',
        modelId: 'veh_pro',
        modelName: 'Volmo Pro',
        colour: 'Black',
        vehicleSerialNo: 'VEH-UNNEC-1',
        chassisNo: 'VEH-UNNEC-1',
        motorNo: 'MTR-1',
        controllerNo: 'CTL-1',
        createdAt: '2026-02-20T00:00:00.000Z',
      },
    },
    branchTransfers: [
      {
        id: 'trf_unnec_chg',
        date: '20-02-2026',
        fromBranchId: 'chandravadni_naka',
        fromBranchName: 'Chandravadni Naka',
        toBranchId: 'morar',
        toBranchName: 'Morar',
        category: 'charger',
        status: 'pending',
        items: [
          {
            id: 'ti_1',
            modelId: 'chg_60v',
            modelName: '60V Charger',
            quantity: 1,
            serialNos: ['CHG-UNNEC-1'],
            received: false,
          },
        ],
      },
    ],
  });

  try {
    const nowIso = new Date().toISOString();
    // 1. Seed 1 legitimate charger and 2 unnecessary serials (total 3 in chargerSerials vs closing 1 -> excess=2)
    await saveChargerLedgerWithStatus({
      date: '20-02-2026',
      branchId: 'chandravadni_naka',
      stock: { chg_60v: 1 },
      inStock: { chg_60v: 0 },
      outStock: { chg_60v: 0 },
      inCause: {},
      outCause: {},
      lastModified: nowIso,
    } as DayRecord);
    await bulkSaveChargerSerialsWithStatus([
      {
        serialNo: 'CHG-KEEP-1',
        modelId: 'chg_60v',
        modelName: '60V Charger',
        branchId: 'chandravadni_naka',
        boxId: 'box_unnec_1',
        boxCode: 'BOX-U1',
        status: 'in_stock',
        inwardDate: '20-02-2026',
        history: [{ id: 'c1', type: 'in', date: '20-02-2026', branchId: 'chandravadni_naka', cause: 'Inward', timestamp: nowIso }],
      },
      {
        serialNo: 'CHG-UNNEC-1',
        modelId: 'chg_60v',
        modelName: '60V Charger',
        branchId: 'chandravadni_naka',
        boxId: 'box_unnec_1',
        boxCode: 'BOX-U1',
        status: 'in_stock',
        inwardDate: '20-02-2026',
        history: [{ id: 'c2', type: 'in', date: '20-02-2026', branchId: 'chandravadni_naka', cause: 'Inward', timestamp: nowIso }],
      },
      {
        serialNo: 'CHG-UNNEC-2',
        modelId: 'chg_60v',
        modelName: '60V Charger',
        branchId: 'chandravadni_naka',
        status: 'in_stock',
        inwardDate: '20-02-2026',
        history: [{ id: 'c3', type: 'in', date: '20-02-2026', branchId: 'chandravadni_naka', cause: 'Inward', timestamp: nowIso }],
      },
    ]);

    // Vehicle orphan serial on 0 ledger stock
    await saveVehicleLedgerWithStatus({
      date: '20-02-2026',
      branchId: 'vehicle_factory',
      stock: { veh_pro: 0 },
      inStock: { veh_pro: 0 },
      outStock: { veh_pro: 0 },
      inCause: {},
      outCause: {},
      lastModified: nowIso,
    } as DayRecord);
    await bulkSaveVehicleSerialsWithStatus([
      {
        serialNo: 'VEH-UNNEC-1',
        chassisNo: 'VEH-UNNEC-1',
        modelId: 'veh_pro',
        modelName: 'Volmo Pro',
        branchId: 'vehicle_factory',
        status: 'in_stock',
        inwardDate: '20-02-2026',
        history: [{ id: 'v1', type: 'in', date: '20-02-2026', branchId: 'vehicle_factory', cause: 'Inward', timestamp: nowIso }],
      },
    ]);

    const report = await generateReconciliationReport({
      categories: ['charger', 'vehicle'],
    });

    const chgMismatch = report.discrepancies.find(
      (d) => d.category === 'charger' && d.discrepancyType === 'stock_quantity_mismatch'
    );
    const vehOrphan = report.discrepancies.find(
      (d) => d.category === 'vehicle' && d.discrepancyType === 'orphan_serial'
    );
    assert.ok(chgMismatch, 'Excess charger serials must be flagged as stock_quantity_mismatch');
    assert.ok(vehOrphan, 'Zero-stock vehicle serial must be flagged as orphan_serial');
    assert.equal(chgMismatch!.actionability, 'investigation_only');
    assert.equal(vehOrphan!.actionability, 'investigation_only');
    assert.ok((chgMismatch!.orphanSerialCandidates?.length || 0) >= 2);
    assert.ok((vehOrphan!.orphanSerialCandidates?.length || 0) === 1);

    // Bulk safe reconciliation must NOT delete any active serials
    await applyReconciliationWithReport({
      confirmedByAdmin: true,
      categories: ['charger', 'vehicle'],
      reportId: report.reportId,
      expectedSnapshotVersion: report.snapshotVersion,
      reason: 'Verify P0 bulk protection',
    });
    const afterBulkChg = await getAllChargerSerials();
    assert.equal(Object.keys(afterBulkChg).length, 3, 'Bulk applyReconciliation must preserve all active serials');

    // Generate fresh report after bulk apply so snapshotVersion/reportId are current
    const freshReport = await generateReconciliationReport({ categories: ['charger', 'vehicle'] });
    const freshChg = freshReport.discrepancies.find(
      (d) => d.category === 'charger' && d.discrepancyType === 'stock_quantity_mismatch'
    )!;
    const cand1 = freshChg.orphanSerialCandidates!.find((c) => c.serialNo === 'CHG-UNNEC-1')!;
    assert.ok(cand1);

    // P0 guard: short reason rejected
    await assert.rejects(() =>
      deleteOrphanOrExcessSerialIndividual({
        reportId: freshReport.reportId!,
        discrepancyId: freshChg.id,
        targetKey: cand1.targetKey,
        serialNo: cand1.serialNo,
        expectedRecordVersion: cand1.recordVersion!,
        expectedSnapshotVersion: freshReport.snapshotVersion!,
        expectedBranchId: cand1.expectedBranchId!,
        confirmedByAdmin: true,
        individualDeleteAuthorized: true,
        adminUserId: 'admin',
        reason: 'too short',
      })
    );

    // P0 guard: missing individualDeleteAuthorized rejected
    await assert.rejects(() =>
      deleteOrphanOrExcessSerialIndividual({
        reportId: freshReport.reportId!,
        discrepancyId: freshChg.id,
        targetKey: cand1.targetKey,
        serialNo: cand1.serialNo,
        expectedRecordVersion: cand1.recordVersion!,
        expectedSnapshotVersion: freshReport.snapshotVersion!,
        expectedBranchId: cand1.expectedBranchId!,
        confirmedByAdmin: true,
        individualDeleteAuthorized: false,
        adminUserId: 'admin',
        reason: 'Confirmed unnecessary excess serial on CHG-UNNEC-1',
      })
    );

    // Delete CHG-UNNEC-1 legitimately -> detaches from BOX-U1 and cleans trf_unnec_chg
    const delChg1 = await deleteOrphanOrExcessSerialIndividual({
      reportId: freshReport.reportId!,
      discrepancyId: freshChg.id,
      targetKey: cand1.targetKey,
      serialNo: cand1.serialNo,
      expectedRecordVersion: cand1.recordVersion!,
      expectedSnapshotVersion: freshReport.snapshotVersion!,
      expectedBranchId: cand1.expectedBranchId!,
      confirmedByAdmin: true,
      individualDeleteAuthorized: true,
      adminUserId: 'admin',
      reason: 'Confirmed unnecessary excess charger serial CHG-UNNEC-1',
    });
    assert.equal(delChg1.removedSerialNo, 'CHG-UNNEC-1');

    const boxesAfter = await getChargerBoxes();
    const boxU1 = boxesAfter['box_unnec_1'];
    assert.ok(boxU1 && !boxU1.serialNos.includes('CHG-UNNEC-1') && boxU1.serialNos.includes('CHG-KEEP-1'));

    const transfersAfter = await getBranchTransfers();
    assert.equal(
      transfersAfter.some((t) => t.id === 'trf_unnec_chg'),
      false,
      'Dangling pending transfer referencing deleted unnecessary serial must be cleaned automatically'
    );

    // Stale client trying to push CHG-UNNEC-1 back is permanently blocked by tombstone!
    await assert.rejects(
      () =>
        bulkSaveChargerSerialsWithStatus([
          {
            serialNo: 'CHG-UNNEC-1',
            modelId: 'chg_60v',
            modelName: '60V Charger',
            branchId: 'chandravadni_naka',
            status: 'in_stock',
            inwardDate: '20-02-2026',
            updatedAt: '2026-02-20T00:00:00.000Z',
            lastModified: '2026-02-20T00:00:00.000Z',
            history: [],
          },
        ]),
      /permanently deleted/i,
      'Tombstoned unnecessary charger must NEVER resurrect'
    );
    assert.equal((await getAllChargerSerials())['CHG-UNNEC-1'], undefined);

    // Refresh report and delete CHG-UNNEC-2 and VEH-UNNEC-1 as well -> 0 discrepancies remain!
    const rep2 = await generateReconciliationReport({ categories: ['charger', 'vehicle'] });
    const chg2 = rep2.discrepancies.find(
      (d) => d.category === 'charger' && d.discrepancyType === 'stock_quantity_mismatch'
    )!;
    const cand2 = chg2.orphanSerialCandidates!.find((c) => c.serialNo === 'CHG-UNNEC-2')!;
    await deleteOrphanOrExcessSerialIndividual({
      reportId: rep2.reportId!,
      discrepancyId: chg2.id,
      targetKey: cand2.targetKey,
      serialNo: cand2.serialNo,
      expectedRecordVersion: cand2.recordVersion!,
      expectedSnapshotVersion: rep2.snapshotVersion!,
      expectedBranchId: cand2.expectedBranchId!,
      confirmedByAdmin: true,
      individualDeleteAuthorized: true,
      adminUserId: 'admin',
      reason: 'Confirmed unnecessary excess charger serial CHG-UNNEC-2',
    });

    const rep3 = await generateReconciliationReport({ categories: ['charger', 'vehicle'] });
    const vehItem = rep3.discrepancies.find(
      (d) => d.category === 'vehicle' && d.discrepancyType === 'orphan_serial'
    )!;
    const vehCand = vehItem.orphanSerialCandidates!.find((c) => c.serialNo === 'VEH-UNNEC-1')!;
    await deleteOrphanOrExcessSerialIndividual({
      reportId: rep3.reportId!,
      discrepancyId: vehItem.id,
      targetKey: vehCand.targetKey,
      serialNo: vehCand.serialNo,
      expectedRecordVersion: vehCand.recordVersion!,
      expectedSnapshotVersion: rep3.snapshotVersion!,
      expectedBranchId: vehCand.expectedBranchId!,
      confirmedByAdmin: true,
      individualDeleteAuthorized: true,
      adminUserId: 'admin',
      reason: 'Confirmed unnecessary orphan vehicle serial VEH-UNNEC-1',
    });

    const mfgAfter = await getAllManufacturingLogs();
    assert.equal(mfgAfter.mfg_orphan_test, undefined, 'Orphan mfg log for deleted unnecessary vehicle must be cleaned');

    const finalRep = await generateReconciliationReport({ categories: ['charger', 'vehicle'] });
    assert.equal(
      finalRep.discrepancies.length,
      0,
      `After permanent deletion of unnecessary serials, remaining discrepancies must be 0; got ${JSON.stringify(finalRep.discrepancies)}`
    );
  } finally {
    env.cleanup();
  }
});
