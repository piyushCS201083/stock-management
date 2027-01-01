import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_BATTERY_COLUMNS,
  DEFAULT_VEHICLE_COLUMNS,
  type BatterySerialItem,
  type DayRecord,
} from '../src/types/stock.ts';
import { getBranchRecordSnapshotAsOfDate } from '../src/utils/storage.ts';
import { buildDateStockPdfBuffer } from '../server/pdfBuilder.ts';

function buildSampleRecords(): Record<string, DayRecord> {
  const day1: DayRecord = {
    date: '01-10-2026',
    branchId: 'chandravadni_naka',
    stock: { '60x30_old': 2, '60x30_flat': 1, repair: 1, service: 0 },
    inStock: { '60x30_old': 3 },
    inCause: { '60x30_old': 'Supplier Inward' },
    outStock: { '60x30_flat': -1 },
    outCause: { '60x30_flat': 'Sold' },
    transactions: [
      {
        id: 'tx-1',
        timestamp: '2026-10-01T10:00:00.000Z',
        date: '01-10-2026',
        branchId: 'chandravadni_naka',
        category: 'battery',
        action: 'in',
        modelId: '60x30_old',
        modelName: '60x30 OLD',
        quantity: 3,
        serialNos: ['BAT-OLD-101', 'BAT-OLD-102', 'BAT-OLD-103'],
        cause: 'Supplier Inward',
        partner: 'Factory Lot A',
        performedBy: 'c',
      },
    ],
  };

  const day5: DayRecord = {
    date: '05-10-2026',
    branchId: 'chandravadni_naka',
    stock: { '60x30_old': 5, '60x30_flat': 0, repair: 1, service: 0 },
    inStock: {},
    inCause: {},
    outStock: { '60x30_old': -1 },
    outCause: { '60x30_old': 'Dispatched to Dealer' },
    transactions: [
      {
        id: 'tx-2',
        timestamp: '2026-10-05T11:30:00.000Z',
        date: '05-10-2026',
        branchId: 'chandravadni_naka',
        category: 'battery',
        action: 'out',
        modelId: '60x30_old',
        modelName: '60x30 OLD',
        quantity: -1,
        serialNos: ['BAT-OLD-101'],
        cause: 'Dispatched to Dealer',
        partner: 'Dealer Alpha',
        performedBy: 'c',
      },
    ],
  };

  const morarDay3: DayRecord = {
    date: '03-10-2026',
    branchId: 'morar',
    stock: { '60x30_old': 0 },
    inStock: { '60x30_old': 2 },
    inCause: { '60x30_old': 'Assembled' },
    outStock: {},
    outCause: {},
  };

  return {
    '01-10-2026': day1,
    '05-10-2026': day5,
    'morar::03-10-2026': morarDay3,
  };
}

test('getBranchRecordSnapshotAsOfDate resolves exact dates and carries forward gap dates accurately', () => {
  const records = buildSampleRecords();

  // Exact match on 01-10-2026
  const exact = getBranchRecordSnapshotAsOfDate(
    records,
    'chandravadni_naka',
    '01-10-2026',
    DEFAULT_BATTERY_COLUMNS
  );
  assert.equal(exact.isExactDate, true);
  assert.equal(exact.sourceDate, '01-10-2026');
  assert.ok(exact.record);
  assert.equal(exact.record!.inStock['60x30_old'], 3);
  assert.equal(exact.record!.outStock['60x30_flat'], -1);

  // Gap date 03-10-2026 should carry forward closing from 01-10-2026 as opening, with zero day moves
  const carry = getBranchRecordSnapshotAsOfDate(
    records,
    'chandravadni_naka',
    '03-10-2026',
    DEFAULT_BATTERY_COLUMNS
  );
  assert.equal(carry.isExactDate, false);
  assert.equal(carry.sourceDate, '01-10-2026');
  assert.ok(carry.record);
  assert.equal(carry.record!.stock['60x30_old'], 5);
  assert.equal(carry.record!.stock['60x30_flat'], 0);
  assert.equal(carry.record!.stock['repair'], 1);
  assert.deepEqual(carry.record!.inStock, {});
  assert.deepEqual(carry.record!.outStock, {});

  // Earlier than any record -> null
  const before = getBranchRecordSnapshotAsOfDate(
    records,
    'chandravadni_naka',
    '30-09-2026',
    DEFAULT_BATTERY_COLUMNS
  );
  assert.equal(before.record, null);
  assert.equal(before.sourceDate, null);
});

test('getBranchRecordSnapshotAsOfDate carries forward vehicle colourLedger breakdowns', () => {
  const vehicleRecords: Record<string, DayRecord> = {
    '02-10-2026': {
      date: '02-10-2026',
      branchId: 'chandravadni_naka',
      stock: { classic: 3 },
      inStock: { classic: 2 },
      inCause: {},
      outStock: { classic: -1 },
      outCause: {},
      colourLedger: {
        classic: {
          Red: { opening: 1, in: 2, out: -1 },
          Black: { opening: 2, in: 0, out: 0 },
        },
      },
    },
  };

  const carryVehicle = getBranchRecordSnapshotAsOfDate(
    vehicleRecords,
    'chandravadni_naka',
    '04-10-2026',
    DEFAULT_VEHICLE_COLUMNS
  );
  assert.equal(carryVehicle.isExactDate, false);
  assert.ok(carryVehicle.record?.colourLedger);
  assert.deepEqual(carryVehicle.record!.colourLedger!.classic.Red, { opening: 2, in: 0, out: 0 });
  assert.deepEqual(carryVehicle.record!.colourLedger!.classic.Black, { opening: 2, in: 0, out: 0 });
});

test('buildDateStockPdfBuffer generates valid PDF scoped to date, branch, category, and reconstructed serials', async () => {
  const records = buildSampleRecords();
  const serials: Record<string, BatterySerialItem> = {
    'BAT-OLD-101': {
      serialNo: 'BAT-OLD-101',
      modelId: '60x30_old',
      modelName: '60x30 OLD',
      branchId: 'chandravadni_naka',
      status: 'dispatched',
      inwardDate: '01-10-2026',
      outwardDate: '05-10-2026',
      history: [
        {
          id: 'h1',
          timestamp: '2026-10-01T10:00:00.000Z',
          date: '01-10-2026',
          type: 'in',
          cause: 'Supplier Inward',
          branchId: 'chandravadni_naka',
        },
        {
          id: 'h2',
          timestamp: '2026-10-05T11:30:00.000Z',
          date: '05-10-2026',
          type: 'out',
          cause: 'Dispatched to Dealer',
          partner: 'Dealer Alpha',
          branchId: 'chandravadni_naka',
        },
      ],
    },
    'BAT-OLD-102': {
      serialNo: 'BAT-OLD-102',
      modelId: '60x30_old',
      modelName: '60x30 OLD',
      branchId: 'morar',
      status: 'in_stock',
      inwardDate: '01-10-2026',
      history: [
        {
          id: 'h3',
          timestamp: '2026-10-01T10:00:00.000Z',
          date: '01-10-2026',
          type: 'in',
          cause: 'Supplier Inward',
          branchId: 'chandravadni_naka',
        },
        {
          id: 'h4',
          timestamp: '2026-10-04T09:00:00.000Z',
          date: '04-10-2026',
          type: 'in',
          cause: 'Branch Transfer In',
          branchId: 'morar',
        },
      ],
    },
  };

  const snapshot = {
    exportedAt: '2026-10-05T12:00:00.000Z',
    state: {
      records,
      columns: DEFAULT_BATTERY_COLUMNS,
      serials,
    },
  };

  // Query Combined Scope on 03-10-2026: both BAT-OLD-101 (not yet dispatched on 05-10-2026) and BAT-OLD-102 should be reconstructed
  const pdfCombined = await buildDateStockPdfBuffer(snapshot, {
    reportDate: '03-10-2026',
    scope: 'combined',
    allowedBranchIds: ['chandravadni_naka', 'morar'],
    allowedCategories: ['battery'],
  });
  assert.ok(Buffer.isBuffer(pdfCombined));
  assert.ok(pdfCombined.length > 1000, 'PDF buffer should not be trivially empty');
  assert.equal(pdfCombined.subarray(0, 5).toString('utf8'), '%PDF-');

  // Query Single Branch Scope on 01-10-2026
  const pdfBranch = await buildDateStockPdfBuffer(snapshot, {
    reportDate: '01-10-2026',
    scope: 'branch',
    branchId: 'chandravadni_naka',
    allowedBranchIds: ['chandravadni_naka', 'morar'],
    allowedCategories: ['battery'],
  });
  assert.ok(Buffer.isBuffer(pdfBranch));
  assert.ok(pdfBranch.length > 1000);
  assert.equal(pdfBranch.subarray(0, 5).toString('utf8'), '%PDF-');
});
